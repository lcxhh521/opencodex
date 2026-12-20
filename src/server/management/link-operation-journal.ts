/**
 * Enrollment and revoke journals for one link operation.
 *
 * Replay and recovery stay in link-operation.ts, which re-exports these writers.
 */
import { randomUUID } from "node:crypto";
import type { ExplicitRoute } from "../../link/explicit-route";
import {
  assertRoomForNewOperation,
  findOperation,
  hasEffect,
  markRevokeLive,
  operationDigest,
  readOperationsJournal,
  type EnrollEffect,
  type LinkOperation,
  type OperationState,
  type RevokeEffect,
} from "../../link/operations-journal";
import { residualRecovery } from "../../link/residual-recovery";
import { newLinkId, type LinkRecord } from "../../link/store";
import type { ManagementContext } from "./context";
import {
  iso,
  journalPathFor,
  nowOf,
  outcomeBody,
  residualKind,
  residualLinkId,
  settle,
  updateJournalPinned,
  type OperationRequest,
} from "./link-operation";

const UNKNOWN_CODES = new Set(["compensation_failed", "key_cleanup_failed", "link_cleanup_uncertain", "key_issue_uncertain"]);

export interface EnrollJournal {
  readonly reservedLinkId?: string;
  readonly reservedKeyId?: string;
  intent(effect: EnrollEffect): void;
  done(effect: EnrollEffect): void;
  port(tunnelPort: number): void;
  /** Record the outcome of the live response and add operationId and outcome to it. */
  finish(response: Response): Promise<Response>;
}

export const NO_ENROLL_JOURNAL: EnrollJournal = {
  intent() {}, done() {}, port() {}, finish: async response => response,
};

/** A plain apply has no intent journal. Save only the observed outcome for a full Child that may still be linked. */
export function recordFullChildResidual(ctx: ManagementContext, link: LinkRecord, digest: string, error: { code: string; status: number }, state: "unknown" | "residual"): string | null {
  try {
    const now = nowOf(ctx), finishedAt = new Date(now).toISOString();
    return updateJournalPinned(journalPathFor(ctx), now, journal => {
      assertRoomForNewOperation(journal, now);
      const operationId = randomUUID();
      if (findOperation(journal, operationId)) throw new Error("Operation id already recorded");
      journal.operations.push({
        operationId, kind: "enroll", alias: link.alias, digest, createdAt: link.createdAt, updatedAt: finishedAt, finishedAt,
        state, childResidual: true, effects: [], error,
        reserved: { linkId: link.id, apiKeyId: link.apiKeyId, tunnelPort: link.tunnelPort },
      });
      return operationId;
    });
  } catch {
    // Compensation already ran. The live error and its exact Child recovery must survive a failed receipt write.
    return null;
  }
}

/** Write the open entry with its reserved identities; any write failure throws before an effect runs. */
export function openEnrollJournal(ctx: ManagementContext, request: OperationRequest, alias: string, route: { explicitRoute?: ExplicitRoute; exclusive?: true }): EnrollJournal {
  const path = journalPathFor(ctx), reservedLinkId = newLinkId(), reservedKeyId = randomUUID();
  updateJournalPinned(path, nowOf(ctx), journal => {
    assertRoomForNewOperation(journal, nowOf(ctx));
    journal.operations.push({
      operationId: request.id, kind: "enroll", alias, digest: request.digest, createdAt: iso(ctx), updatedAt: iso(ctx), state: "open",
      reserved: { linkId: reservedLinkId, apiKeyId: reservedKeyId, tunnelPort: null, ...route }, effects: [],
    });
  });
  const change = (edit: (op: LinkOperation) => void) => updateJournalPinned(path, nowOf(ctx), journal => {
    const op = findOperation(journal, request.id)!;
    edit(op);
    op.updatedAt = iso(ctx);
  });
  return {
    reservedLinkId, reservedKeyId,
    intent: effect => change(op => { op.effects.push({ effect, phase: "intent", at: iso(ctx) }); }),
    done: effect => change(op => { op.effects.push({ effect, phase: "done", at: iso(ctx) }); }),
    port: tunnelPort => change(op => { op.reserved!.tunnelPort = tunnelPort; }),
    async finish(response) {
      let body: Record<string, unknown> = {};
      try { body = await response.clone().json() as Record<string, unknown>; } catch { /* a body that is not JSON keeps its status */ }
      const errorCode = typeof (body.error as { code?: unknown } | undefined)?.code === "string" ? (body.error as { code: string }).code : "apply_failed";
      // A plant that did not report completion may have installed the binary anyway (a timeout, a lost connection, an
      // exit after the install). Only the script's own refusal before installing (hash_tool_unavailable) proves none.
      let plantUnsettled = false;
      try { const op = findOperation(readOperationsJournal(path), request.id); plantUnsettled = !!op && hasEffect(op, "plant", "intent") && !hasEffect(op, "plant", "done"); } catch { plantUnsettled = true; }
      const hint = (body.error as { hint?: unknown } | undefined)?.hint;
      const outcome: OperationState = response.status === 202 ? "committed"
        : UNKNOWN_CODES.has(errorCode) ? "unknown"
          : body.residual === true || (plantUnsettled && hint !== "hash_tool_unavailable") ? "residual" : "failed_clean";
      let op: LinkOperation;
      // The Child's side is kept apart from the outcome: an unknown key and a plant whose rollback failed are both true.
      const childResidual = outcome !== "committed" && (body.residual === true || plantUnsettled && hint !== "hash_tool_unavailable");
      try { op = settle(ctx, request.id, outcome, { code: /^[a-z][a-z0-9_]{0,63}$/.test(errorCode) ? errorCode : "apply_failed", status: response.status }, childResidual); } catch {
        // The live outcome stands; the open entry is recovered by the next repeat.
        return response;
      }
      const kind = residualKind(op);
      const planted = op.state === "committed" && hasEffect(op, "plant", "done");
      // A residual this answer settles on (a plant that did not report, which returns before the live residual is built) gets
      // the same step a replay gives: bound to the reserved link id. A live line is kept only when it was built for this kind.
      const residualFields = (): Record<string, unknown> => {
        const linkId = residualLinkId(op);
        const platform = body.remotePlatform === "posix" || body.remotePlatform === "windows" ? body.remotePlatform : undefined;
        const install = body.residualInstall === "ephemeral" || body.residualInstall === "full" ? body.residualInstall : "enrollment";
        const keep = body.residualKind === kind && typeof body.recovery === "string" && body.linkId === linkId;
        return { residual: true, residualKind: kind, ...(linkId ? { linkId } : {}),
          recovery: keep ? body.recovery : residualRecovery(kind === "plant" ? "plant" : install, linkId, platform) };
      };
      return Response.json({ ...body, ...outcomeBody(op), ...(kind ? residualFields() : {}), ...(planted ? { planted: true } : {}) },
        { status: response.status, headers: response.headers });
    },
  };
}

export function revokeOperationDigest(params: { linkId: string; purge: boolean; force: boolean }): string {
  return operationDigest({ kind: "revoke", linkId: params.linkId, purge: params.purge, force: params.force });
}

export interface RevokeJournal {
  /** The journalled revoke this removal runs under; its retirement receipt names it. */
  readonly operationId?: string;
  /** Strict: a failed write throws before its effect runs. */
  intent(effect: RevokeEffect): void;
  /**
   * Best effort without a receipt: the effect has already happened and recovery reads an intent without its completion
   * as "may have happened". With a receipt (the Child's purged:true for this link id) it is strict and throws, because
   * the link must not be removed on evidence that a crash would lose.
   */
  done(effect: RevokeEffect, receipt?: { purged: true; linkId: string }): void;
  /** Runs after the post-commit cleanup and before the retirement receipt is cleared; a throw keeps the receipt. */
  beforeReceiptCleared?(): void;
  /**
   * A resumed retirement (#8416): an earlier cleanup attempt may already have reached the Child, so a failed cleanup never
   * restarts the tunnel, even one that provably did not run this time; the owner settles unknown and stays suspended.
   */
  readonly keepsTunnelDown?: boolean;
  /** The Child's cleanup failed before it ran (removeReserved): the outcome can be failed_clean despite its intent. */
  cleanupNotRun(): void;
  /** Drop this revoke's live registration; finish does too, this covers a revoke that threw before it. */
  release(): void;
  finish(response: Response): Promise<Response>;
}

export const NO_REVOKE_JOURNAL: RevokeJournal = { intent() {}, done() {}, cleanupNotRun() {}, release() {}, finish: async response => response };

/** Write the open revoke entry; a write failure throws before the revoke changes anything. */
export function openRevokeJournal(ctx: ManagementContext, request: OperationRequest, alias: string, linkId: string): RevokeJournal {
  const path = journalPathFor(ctx);
  updateJournalPinned(path, nowOf(ctx), journal => {
    assertRoomForNewOperation(journal, nowOf(ctx));
    journal.operations.push({ operationId: request.id, kind: "revoke", alias, linkId, digest: request.digest, createdAt: iso(ctx), updatedAt: iso(ctx), state: "open", effects: [] });
  });
  // Until finish, this entry is the running revoke's: the supervisor does not suspend its link for it (revokeSuspendsLink).
  markRevokeLive(path, request.id, true);
  let cleanupRan = true;
  const change = (edit: (op: LinkOperation) => void) => updateJournalPinned(path, nowOf(ctx), journal => {
    const op = findOperation(journal, request.id)!;
    edit(op);
    op.updatedAt = iso(ctx);
  });
  return {
    operationId: request.id,
    intent: effect => { ctx.deps.linkOperationMarkHook?.(effect, "intent"); change(op => { op.effects.push({ effect, phase: "intent", at: iso(ctx) }); }); },
    done: (effect, receipt) => {
      try {
        ctx.deps.linkOperationMarkHook?.(effect, "done");
        change(op => { op.effects.push({ effect, phase: "done", at: iso(ctx) }); if (receipt) op.receipt = receipt; });
      } catch (error) {
        if (receipt) throw error;
        console.warn("[link] revoke journal mark not written operation=" + request.id + " mark=" + effect + ":done");
      }
    },
    cleanupNotRun: () => { cleanupRan = false; },
    release: () => { markRevokeLive(path, request.id, false); },
    async finish(response) {
      try { return await settleRevoke(response); } finally { markRevokeLive(path, request.id, false); }
    },
  };
  async function settleRevoke(response: Response): Promise<Response> {
    let body: Record<string, unknown> = {};
    try { body = await response.clone().json() as Record<string, unknown>; } catch { /* keeps its status */ }
    const errorCode = typeof (body.error as { code?: unknown } | undefined)?.code === "string" ? (body.error as { code: string }).code : "revoke_failed";
    let current: LinkOperation | undefined;
    try { current = findOperation(readOperationsJournal(path), request.id); } catch { current = undefined; }
    // Clean only when nothing was touched: a cleanup on the Child, a key revoke or a record removal that started
    // (finished or not) may have changed something the failed response does not describe.
    const touched = !current || (cleanupRan && hasEffect(current, "remote_cleanup", "intent")) || hasEffect(current, "key_revoked", "intent") || hasEffect(current, "record_removed", "intent");
    const outcome: OperationState = response.status === 200 ? "committed" : touched ? "unknown" : "failed_clean";
    let op: LinkOperation;
    try { op = settle(ctx, request.id, outcome, { code: /^[a-z][a-z0-9_]{0,63}$/.test(errorCode) ? errorCode : "revoke_failed", status: response.status }); } catch { return response; }
    return Response.json({ ...body, ...outcomeBody(op), ...(op.state === "committed" && op.receipt ? { purged: true } : {}) }, { status: response.status, headers: response.headers });
  }
}

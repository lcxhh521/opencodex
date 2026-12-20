/**
 * DELETE /api/link/:id. The other link routes stay in link-routes.ts.
 */
import { LINK_ID } from "./link-routes";
import { foreignRetirement, readRemovalTarget, removeReserved, resumeRetirementBeforeReplay } from "./link-remove-reserved";
import { apply, serialized } from "./link-enrollment";
import { fail, isRecord, type LinkRouteState } from "./link-route-state";
import { tombstoneNamesAlias } from "../../link/tombstones";
import { disownLinkRetirement, readLinkRetirement, reownLinkRetirement, type LinkRetirement } from "../../link/retirement";
import { ManagementContext } from "./context";
import { readOptionalManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";
import { journalInUse, journalOpenFailure, journalPathFor, journalUnreadable, NO_REVOKE_JOURNAL, openRevokeConflict, openRevokeJournal, replayOperation, retirementOwner, revokeOperationDigest, fenceRetirementOwnerForForce, underAliasLock, type ForceTakeover, type RevokeJournal } from "./link-operation";
import { findOperation, isOperationId, readOperationsJournal } from "../../link/operations-journal";

function validRemoveBody(payload: unknown): payload is Record<string, unknown> {
  return isRecord(payload)
    && !Object.keys(payload).some(key => key !== "force" && key !== "purge" && key !== "operationId")
    && (payload.force === undefined || typeof payload.force === "boolean")
    && (payload.purge === undefined || typeof payload.purge === "boolean")
    && !(payload.force === true && payload.purge === true)
    && (payload.operationId === undefined || isOperationId(payload.operationId));
}

export async function removeLink(ctx: ManagementContext, state: LinkRouteState, id: string): Promise<Response> {
  if (!LINK_ID.test(id)) return fail("invalid_link_id", "The link id is invalid.", 400);
  let payload: unknown;
  try { payload = await readOptionalManagementJsonBody(ctx.req); }
  catch (error) {
    rethrowManagementBodyTooLarge(error);
    return fail("invalid_body", "force and purge must be booleans and cannot both be true.", 400);
  }
  if (payload === null || payload === undefined) payload = {};
  const valid = validRemoveBody(payload);
  const body = (valid ? payload : {}) as Record<string, unknown>;
  const force = valid && body.force === true, purge = valid && body.purge === true;
  // ocx link revoke --operation-id (structure/remote-link.md, "Operation journal"): a recorded revoke replays even
  // after its link is gone, under the lock of the alias it recorded.
  const operation = valid && typeof body.operationId === "string" ? { id: body.operationId, digest: revokeOperationDigest({ linkId: id, purge, force }) } : null;
  if (operation) {
    let recordedAlias: string | undefined;
    try { recordedAlias = findOperation(readOperationsJournal(journalPathFor(ctx)), operation.id)?.alias; } catch {
      return journalUnreadable();
    }
    if (recordedAlias !== undefined) {
      // Another write may prune the entry between that read and the replay: then this is a first revoke after all,
      // run below once the replay has released the alias lock.
      const notRecorded = new Response(null, { status: 204 });
      const replayed = await underAliasLock(ctx, recordedAlias, true, async () =>
        (await resumeRetirementBeforeReplay(ctx, state, id, operation, force, purge, true)) ?? (await replayOperation(ctx, state, operation, "revoke")) ?? notRecorded);
      if (replayed !== notRecorded) return replayed;
    }
  }
  // An interrupted removal resumes from its retirement receipt even after the record is gone.
  const target = readRemovalTarget(ctx, id);
  if ("response" in target) return target.response;
  // A queued or running job would keep opening SSH sessions to a Child this removal disconnects, so removal takes the
  // link's job admission lock before its first teardown await and holds it to the end: a job submitted meanwhile gets
  // 409 (single link) or a busy item, and a link a job already holds is refused here, before anything is stopped.
  const { childOpsEngineFor } = await import("./link-child-ops-routes");
  const releaseLink = childOpsEngineFor(state).reserve(id);
  if (!releaseLink) return fail("link_operation_in_progress", "A Child operation is running on this link; wait for it to finish, then remove the link.", 409);
  // The body is judged after the reservation, as it was before revokes were journalled (404, then 409, then 400).
  if (!valid) { releaseLink(); return fail("invalid_body", "force and purge must be booleans and cannot both be true.", 400); }
  // An ephemeral lease (link.ephemeral/1) has no machine this Home reaches, so nothing could be purged: refuse before any change.
  if (purge && target.record.lease) { releaseLink(); return fail("purge_unsupported", "An ephemeral lease link has no machine this Home can clean; revoke it without --purge.", 409); }
  try {
    // Enrollment and revoke of one alias are serialized: a force revoke cannot run between a purge and its receipt.
    // Also whenever a tombstone names this alias: recover may run against that machine under the alias lock.
    const admitted = operation !== null || journalInUse(ctx) || tombstoneNamesAlias(target.record.alias);
    // A journalled revoke, and every revoke once this Home journals, also takes the per-alias operation set that apply
    // holds for its whole run, so an apply and a revoke of one alias never overlap in this runtime.
    const exclusive = (action: () => Promise<Response>) => admitted ? serialized(state, target.record.alias, action) : action();
    return await underAliasLock(ctx, target.record.alias, admitted, () => exclusive(async () => {
      if (operation) {
        const resumed = await resumeRetirementBeforeReplay(ctx, state, id, operation, force, purge, false);
        if (resumed) return resumed;
        const replay = await replayOperation(ctx, state, operation, "revoke");
        if (replay) return replay;
      }
      // A plain --force may finish any receipt (foreignRetirement). Its refusals run first, before anything changes. Then its
      // owner, if open or unknown, is fenced for the whole takeover (fenceRetirementOwnerForForce) and the receipt is disowned,
      // so the owner is never credited with this removal and a link the force could not remove stays suspended; a takeover
      // that stops before its removal begins restores the owner as it was. A damaged journal does not stop a plain force
      // (as on dev): its owner cannot be fenced, but the receipt is still disowned. A readable journal whose owner cannot
      // be fenced refuses before the receipt changes hands.
      const plainForce = !operation && force;
      let forceReceipt: ReturnType<typeof readLinkRetirement> = null;
      let ownerId: string | undefined;
      let journalReadable = true;
      if (plainForce) {
        try { forceReceipt = readLinkRetirement(id); } catch { return fail("link_remove_failed", "The link retirement could not be read.", 503); }
        if (forceReceipt) {
          try { ownerId = retirementOwner(readOperationsJournal(journalPathFor(ctx)), forceReceipt, true)?.operationId; } catch { journalReadable = false; }
        }
      }
      const open = openRevokeConflict(ctx, id, operation?.id ?? ownerId, plainForce);
      if (open) return open;
      let fresh = readRemovalTarget(ctx, id);
      if ("response" in fresh) return fresh.response;
      const owned = foreignRetirement(ctx, fresh.receipt, operation?.id, force);
      if (owned) return owned;
      let takeover: ForceTakeover | null = null;
      let disownedReceipt: LinkRetirement | null = null;
      try {
        if (plainForce && forceReceipt) {
          if (journalReadable) {
            try { takeover = fenceRetirementOwnerForForce(ctx, forceReceipt); } catch {
              return fail("operation_journal_failed", "The unfinished revoke that owns this link's removal could not be settled; nothing was changed. Retry the request.", 500);
            }
          }
          let disowned: boolean;
          try {
            if (forceReceipt.operationId === undefined) disowned = true;
            else { disownedReceipt = disownLinkRetirement(forceReceipt); disowned = disownedReceipt !== null; }
          } catch { disowned = false; }
          if (!disowned) return fail("link_changed", "The link changed during removal.", 409);
          fresh = readRemovalTarget(ctx, id);
          if ("response" in fresh) return fresh.response;
        }
        let journal: RevokeJournal = takeover?.journal ?? NO_REVOKE_JOURNAL;
        if (operation) {
          try { journal = openRevokeJournal(ctx, operation, fresh.record.alias, id); } catch (error) {
            return journalOpenFailure(error);
          }
        }
        try { return await journal.finish(await removeReserved(ctx, state, id, fresh.record, fresh.receipt, force, purge, journal)); } finally { journal.release(); }
      } finally {
        if (takeover) {
          if (takeover.began) {
            try { takeover.settle(); } catch { /* the owner stays open: suspended, and replayed on repeat */ }
          } else {
            // The removal never reached the tunnel: the receipt goes back to its owner and the owner is restored as it was.
            try { if (disownedReceipt && forceReceipt?.operationId) reownLinkRetirement(disownedReceipt, forceReceipt.operationId); } catch { /* a plain force can still finish it */ }
            try { takeover.abandon(); } catch { /* the owner stays open: suspended, and replayed on repeat */ }
          }
        }
      }
    }));
  } finally { releaseLink(); }
}


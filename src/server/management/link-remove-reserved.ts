/**
 * Reserved-link removal and retirement replay.
 */
import { randomBytes } from "node:crypto";
import { reconcileHomeRouteDevices } from "../../routing/home-route-intent";
import { fail, runnerFor, readStoreFor, writeStoreFor, knownHostsFile, revokeKeyIdempotent, reconcileLinkListener, type LinkRouteState } from "./link-route-state";
import { requireRemotePlatform } from "../../link/remote-platform";
import { CHILD_USAGE_EXIT, classifyBoundRefusal, purgeDisconnectRemote } from "../../link/remote-plant";
import { buildExecArgv, remoteOcxArgv } from "../../link/ssh-argv";
import { clearCompensationFailed, compensationPath } from "../../link/compensation";
import { LinkTombstoneLimitError, readTombstones, recordTombstone, removeOwnTombstone, tombstonesPath, type LinkTombstone } from "../../link/tombstones";
import { effectiveLinkRoutes, type LinkStore } from "../../link/store";
import { claimLinkRetirement, clearLinkRetirement, readLinkRetirement, reownLinkRetirement, type LinkRetirement, type LinkRetirementMode } from "../../link/retirement";
import { sshFailureHint, sshRunnerErrorHint } from "../../link/ssh-runner";
import { withConfigMutationLockSync } from "../../config/mutation-lock";
import type { ManagementContext } from "./context";
import { cleanupRecorded, journalPathFor, journalUnreadable, resumedRevokeJournal, retirementOwner, settleResumedRevoke, type RevokeJournal } from "./link-operation";
import { findOperation, readOperationsJournal } from "../../link/operations-journal";

const removalMode = (force: boolean, purge: boolean): LinkRetirementMode => force ? "force" : purge ? "purge" : "disconnect";

/**
 * A fresh removal that meets an interrupted removal's receipt continues it only under the same identity (#8416).
 * While the owning entry is journalled, only that operation continues it (its replay resumes the receipt and settles
 * the entry from its own evidence); anything else would be credited with a removal, or a Child purge, it never ran
 * and would clear the receipt the owner settles from. A receipt with no owner, or whose owning entry the journal has
 * pruned, has no evidence any new journal entry could truthfully settle from, not even one reusing the old id: only a
 * plain revoke, which writes no journal and claims no outcome, may finish it.
 * A plain --force may finish any receipt: it removes the link and its key locally, claims no Child cleanup, writes no
 * journal and leaves an owning entry with the outcome it recorded. It is the way out when the recorded cleanup cannot
 * be repeated (a purge already removed the Child's executable).
 */
export function foreignRetirement(ctx: ManagementContext, receipt: ReturnType<typeof readLinkRetirement>, operationId: string | undefined, force: boolean): Response | null {
  if (!receipt || (operationId === undefined && force)) return null;
  let ownerJournalled = false;
  if (receipt.operationId !== undefined) {
    try { ownerJournalled = retirementOwner(readOperationsJournal(journalPathFor(ctx)), receipt) !== undefined; } catch {
      return journalUnreadable();
    }
  }
  if (ownerJournalled) {
    return receipt.operationId === operationId ? null
      : fail("link_retirement_owned", `This link's removal was interrupted under operation ${receipt.operationId}; repeat it with --operation-id ${receipt.operationId} to finish it, or remove it locally with --force and no --operation-id.`, 409);
  }
  return operationId === undefined ? null
    : fail("link_retirement_owned", "This link's removal was interrupted with no journalled operation left to settle it; repeat ocx link revoke without --operation-id (with --force if its Child cleanup cannot run again) to finish it.", 409);
}

/**
 * Before a recorded revoke replays its outcome, finish the retirement it left behind (#8416). A revoke interrupted
 * after its record removal, or one whose post-commit cleanup failed, would otherwise replay as committed (or unknown)
 * with the retired device's route intent, the listener reconciliation and the receipt still pending. The cleanup
 * resumes in the receipt's own mode; once it finishes, a revoke whose removal intent preceded the record's
 * disappearance is settled as committed. Returns the cleanup's failure, or null to replay.
 *
 * A resume takes the link's Child-job reservation first (unless the caller already holds it), as a fresh removal
 * does: a job admitted after the restart must not run while the resume revokes its key. While the record is still
 * listed (the process died after claiming the receipt), the resumed revoke and removal are marked on this entry.
 * Only this operation's own receipt, in the mode it asked for, is resumed: a receipt another removal claimed
 * (another operation, or none) leaves the recorded outcome to replay as it stands.
 */
export async function resumeRetirementBeforeReplay(
  ctx: ManagementContext, state: LinkRouteState, id: string, operation: { id: string; digest: string }, force: boolean, purge: boolean, reserve: boolean,
): Promise<Response | null> {
  let receipt: ReturnType<typeof readLinkRetirement>;
  let recordListed: boolean;
  try {
    const op = findOperation(readOperationsJournal(journalPathFor(ctx)), operation.id);
    if (!op || op.kind !== "revoke" || op.digest !== operation.digest || op.linkId !== id) return null;
    receipt = readLinkRetirement(id);
    recordListed = readStoreFor(ctx).links.some(link => link.id === id);
  } catch { return fail("link_remove_failed", "The link retirement could not be read.", 503); }
  // A plain --force took this operation's receipt over and stopped (or died) before committing anything: the record is still
  // listed and its key still present, so the force removed nothing and this operation takes its receipt back and finishes
  // from its own evidence. Once the force has revoked the key or removed the record, the receipt stays the force's.
  // A lease's key is its record (link.ephemeral/1): it is intact while that exact record is still listed.
  const keyIntact = (held: LinkRetirement): boolean => held.link.lease
    ? readStoreFor(ctx).links.some(link => JSON.stringify(link) === JSON.stringify(held.link))
    : (ctx.config.apiKeys ?? []).some(key => key.id === held.link.apiKeyId);
  if (receipt && receipt.operationId === undefined && receipt.formerOwner === operation.id && receipt.mode === removalMode(force, purge)
    && recordListed && keyIntact(receipt)) {
    try {
      if (reownLinkRetirement(receipt, operation.id)) receipt = readLinkRetirement(id);
    } catch { return fail("link_remove_failed", "The link retirement could not be updated.", 503); }
  }
  // Another identity's receipt is left alone; replay then cannot settle committed while it is outstanding (recoverRevoke).
  if (!receipt || receipt.operationId !== operation.id || receipt.mode !== removalMode(force, purge)) return null;
  let releaseLink: (() => void) | null = null;
  if (reserve) {
    const { childOpsEngineFor } = await import("./link-child-ops-routes");
    releaseLink = childOpsEngineFor(state).reserve(id);
    if (!releaseLink) return fail("link_operation_in_progress", "A Child operation is running on this link; wait for it to finish, then remove the link.", 409);
  }
  try {
    const resumed = await removeReserved(ctx, state, id, receipt.link, receipt, force, purge, resumedRevokeJournal(ctx, operation.id, recordListed));
    if (resumed.status === 200) return null;
    try { await settleResumedRevoke(ctx, operation.id, resumed); } catch { /* the entry stays open: suspended, and replayed on repeat */ }
    return resumed;
  } finally { releaseLink?.(); }
}

/** The link a removal acts on: its retirement receipt (an interrupted removal) or its stored record. */
export function readRemovalTarget(ctx: ManagementContext, id: string):
  | { record: LinkStore["links"][number]; receipt: ReturnType<typeof readLinkRetirement> }
  | { response: Response } {
  let receipt: ReturnType<typeof readLinkRetirement>;
  let found: LinkStore["links"][number] | undefined;
  try {
    receipt = readLinkRetirement(id);
    found = readStoreFor(ctx).links.find(link => link.id === id);
  } catch { return { response: fail("link_remove_failed", "The link retirement could not be read.", 503) }; }
  if (!found && !receipt) return { response: fail("link_not_found", "The link was not found.", 404) };
  if (receipt && found && JSON.stringify(found) !== JSON.stringify(receipt.link)) return { response: fail("link_changed", "The link changed during removal.", 409) };
  return { record: receipt?.link ?? { ...found! }, receipt };
}


// What each link-bound refusal means and what to do; fixed text, never the Child's own output.
const BOUND_REFUSAL_MESSAGES: Record<string, string> = Object.assign(Object.create(null) as Record<string, string>, {
  child_link_mismatch: "The Child refused because of who it belongs to or what state it is in, so nothing was disconnected and the link was kept. Do not disconnect it there. Check it with ocx connect status --json (on a lightweight Child, connect status --json of its planted ocx-child, ~/.cache/opencodex/bin/ocx-child, or in Command Prompt on Windows %LOCALAPPDATA%\\opencodex\\bin\\ocx-child.exe, or %USERPROFILE%\\.cache\\opencodex\\bin\\ocx-child.exe where LOCALAPPDATA is not set): if it shows another link, a hub or another Home, or no connection, revoke this link with --force once any enrollment of this link has finished. If it shows this link's id, a connect or key rotation of it may be in progress: let it finish on the Child, then revoke again; if the same answer comes back, revoke this link with --force once any enrollment of this link has finished. If its state cannot be read, repair it on the Child, then revoke again; if you cannot, or the machine cannot be reached, revoke this link with --force once any enrollment of this link has finished.",
  child_residual: "The lightweight Child keeps records it cannot restore, so nothing was disconnected and the link was kept. Do not run a plain ocx-child detach on it: an interrupted attach of another link can be what is left, and a plain detach would remove that link too. Revoke this link with --force.",
  child_disconnect_pending: "The Child has an unfinished disconnect it could not tie to this link and may be partly cleaned; the link was kept. Check it with ocx connect status --json, which cannot say whose disconnect it is: only if it shows no connection, finish it there with ocx disconnect, then revoke again. If it shows any link, a hub or another Home, if its state cannot be read, or if the machine cannot be reached, leave it and revoke this link with --force. If ocx disconnect refuses the receipt as unsafe, revoke with --force too.",
  expect_link_unsupported: "The Child runs an ocx or ocx-child older than --expect-link and another Home-initiated link of this Home may reach the same machine, so it was not disconnected without the link check; the link was kept. Update OpenCodex on a full install, then revoke again (an older planted ocx-child cannot be updated from this Home). Otherwise revoke this link with --force. Revoking the other link instead is no way out unless you mean to end it: no status check can show it is stale (an attach of it still in progress can show no link or an earlier one, and state that cannot be read shows none), under the same pinned host key its revoke is refused the same way, and through a shared route it disconnects the machine if the machine runs that link.",
});

// A forced revoke of an ephemeral Child refused for its tombstone. Either answer comes before this attempt revoked a key or
// removed a record, and a forced revoke never contacts the Child; an earlier attempt of a resumed revoke may have done more.
// At the commit-time check this attempt has already stopped the tunnel, so it names only the key, the record and the Child.
const tombstoneLimit = (): Response => fail("tombstone_limit", "Too many forced revokes are waiting for cleanup; this attempt revoked no key, removed no record and did not contact the Child. Recover them (ocx link recover --link-id <id>; ocx link recover --list shows them), or have a person on this Home run ocx link recover --forget --link-id <id> --yes for a machine that is gone or whose cleanup cannot be proven.", 409);
const tombstoneWriteFailed = (): Response => fail("tombstone_write_failed", "The tombstone a forced revoke of an ephemeral Child needs could not be written, so this attempt revoked no key and removed no record.", 503);

export async function removeReserved(
  ctx: ManagementContext,
  state: LinkRouteState,
  id: string,
  record: LinkStore["links"][number],
  initialReceipt: ReturnType<typeof readLinkRetirement>,
  force: boolean,
  purge: boolean,
  journal: RevokeJournal,
): Promise<Response> {
  let receipt = initialReceipt;
  // A receipt is never evidence that the Child was cleaned up (#8416): while the record is listed the cleanup runs
  // again unless the owning journal entry recorded it (cleanupRecorded), as a removal on dev always runs it. Once the
  // record is gone the commit already followed a cleanup, and the receipt only drives the local post-commit work.
  let listed: boolean;
  try { listed = readStoreFor(ctx).links.some(link => link.id === id); } catch { return fail("link_remove_failed", "The link store could not be read.", 503); }
  const cleanupDone = receipt !== null && (!listed || cleanupRecorded(ctx, receipt));
  // A retry asking for another cleanup than the one the receipt stands for, where that cleanup will not run again, would
  // report success without it, so it is refused before anything is stopped. --force asks for no cleanup and is allowed.
  if (receipt && cleanupDone && !force && record.direction === "hub-initiated" && (receipt.mode ?? "force") !== removalMode(force, purge)) {
    return fail("link_retirement_mode_mismatch", `This link's removal was interrupted after its ${receipt.mode ?? "force"} cleanup; repeat it with the same options, or with --force, to finish it.`, 409);
  }
  // An intent that cannot be written stops the revoke before its effect, answered with the operation id.
  const journalFailed = (): Response => Response.json({
    error: { code: "operation_journal_failed", message: "The link operation journal could not be written; the step after it did not run." },
    ...(journal.operationId ? { operationId: journal.operationId } : {}),
  }, { status: 500, headers: { "cache-control": "no-store" } });
  const intend = (effect: "remote_cleanup" | "key_revoked" | "record_removed"): boolean => {
    try { journal.intent(effect); return true; } catch { return false; }
  };
  const cleanup = !cleanupDone && !force && record.direction === "hub-initiated";
  // A forced revoke leaves an ephemeral Child uncleaned. Its tombstone is durable before the first intent (key_revoked
  // for a force revoke) and before the tunnel stops, so ocx link recover can still reach and clean that machine;
  // without it, refuse with nothing touched.
  // Only a forced revoke that will remove a still-listed record writes one: a resumed retirement whose record is already
  // gone relies on the tombstone the original force wrote (#8416), and must not recreate one recover may have settled.
  const tombstoned = force && listed && record.direction === "hub-initiated" && record.childKind === "ephemeral" && Boolean(record.hostKeyFingerprint);
  // A revoke that does not commit keeps the link, so the tombstone it wrote must go too: beside a live link it would
  // only count toward the cap (recover refuses it as link_present). Only that exact tombstone, and only while the link
  // still exists: another process may have committed its own forced revoke. The finally below drops it on every way
  // out before the commit, a throw included.
  let written: LinkTombstone | null = null;
  let committed = false;
  const dropOwnTombstone = (): void => {
    if (!written) return;
    const own = written;
    try { withConfigMutationLockSync(() => { removeOwnTombstone(own, readStoreFor(ctx).links.some(link => link.id === id), tombstonesPath()); }); } catch { /* the link remains; recover refuses link_present */ }
  };
  // The tombstone this forced revoke needs when its record goes; the commit step makes sure one is there.
  let needed: LinkTombstone | null = null;
  if (tombstoned && record.hostKeyFingerprint) {
    const tombstone: LinkTombstone = {
      linkId: id, alias: record.alias, hostKeyFingerprint: record.hostKeyFingerprint,
      ...(record.remotePlatform ? { remotePlatform: record.remotePlatform } : {}),
      ...(record.routes ? { routes: [...record.routes] } : {}),
      ...(record.explicitRoute ? { explicitRoute: { ...record.explicitRoute } } : {}),
      ...(record.exclusive ? { exclusive: true as const } : {}),
      revokedAt: new Date((ctx.deps.now ?? Date.now)()).toISOString(),
      attempt: randomBytes(8).toString("hex"),
    };
    needed = tombstone;
    // A tombstone already there for this link (a forced revoke in flight in another runtime, or one that died) is kept,
    // and this attempt owns none: it then has nothing to drop if it does not commit.
    try { if (withConfigMutationLockSync(() => recordTombstone(tombstone, tombstonesPath())) === "recorded") written = tombstone; } catch (error) {
      if (error instanceof LinkTombstoneLimitError) {
        // No state claim: an earlier, interrupted attempt of a resumed revoke may already have revoked the key and stopped the tunnel,
        // and this one may have taken its receipt back (reownLinkRetirement), so it names only what this attempt left alone.
        return fail("tombstone_limit", "Too many forced revokes are waiting for cleanup; this attempt did not touch the link, its key or the Child. Recover them (ocx link recover --link-id <id>; ocx link recover --list shows them), or have a person on this Home run ocx link recover --forget --link-id <id> --yes for machines that are gone.", 409);
      }
      // The file may already be written (a chmod or the lock's COMMIT failed after it); the link stays, so this
      // attempt's tombstone, if any, goes too. Its random attempt token makes that removal touch nothing else.
      written = tombstone;
      dropOwnTombstone();
      return tombstoneWriteFailed();
    }
  }
  // The first intent (cleanup, or the key for a force revoke) is written before stopLink: a failed write leaves the
  // tunnel as it was and nothing has been touched.
  if (!intend(cleanup ? "remote_cleanup" : "key_revoked")) { dropOwnTombstone(); return journalFailed(); }
  // Taken inside the try, so a hold that throws is covered by the finally (the tombstone drop) like any later step.
  let release: (() => void) | undefined;
  // Set when this revoke restarts the tunnel itself after a cleanup that never ran; every other way out leaves it down.
  let restarted = false;
  try {
    release = state.supervisor.holdLink?.(id);
    if (listed) await state.supervisor.stopLink(id);
    const restartTunnel = async (): Promise<void> => {
      restarted = true;
      release?.();
      try {
        await state.supervisor.ensureStarted();
        await state.supervisor.reload();
      } catch (error) {
        console.warn(`[link] tunnel restart failed linkId=${id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    };
    // A cleanup that failed before the Child's disconnect ran changed nothing there: the tunnel restarts (a journalled
    // revoke settles failed_clean). Any other failure (a timeout, a nonzero exit, no purge report) may have disconnected
    // or purged the Child, so a journalled revoke leaves the tunnel down, unknown, and the supervisor keeps it down until
    // the operation is resolved (revokeSuspendsLink). A plain revoke restarts the tunnel either way, as before.
    const cleanupFailed = async (failure: Response, attempted: boolean): Promise<Response> => {
      // A resumed retirement keeps the tunnel down even when this attempt never ran: an earlier one may have (keepsTunnelDown).
      if ((attempted || journal.keepsTunnelDown) && journal.operationId !== undefined) return failure;
      if (!attempted) journal.cleanupNotRun();
      await restartTunnel();
      return failure;
    };
    const disconnectFailed = (hint: string | undefined) => fail("remote_disconnect_failed", BOUND_REFUSAL_MESSAGES[hint ?? ""] ?? "The remote client could not be disconnected.", 502, hint);
    // True once the Child confirmed this link before cleaning (--expect-link). A revoke never settles a tombstone, bound or
    // not: beside a listed link one belongs to a forced revoke still in flight in another process (or one that died), and
    // removing it here could lose the only recovery evidence for a Child that revoke leaves attached. ocx link recover
    // settles it once the link is gone, under the alias lock and bound to the link.
    let linkBound = false;
    const unboundStillSafe = (): boolean => {
      const links = readStoreFor(ctx).links;
      const wanted = record.alias.toLowerCase();
      // Enrollment refuses a second link with this primary alias, so the machine another link may own now is found by
      // its pinned key (the same machine enrolled under another alias or address) or by a route naming this alias.
      return links.some(link => link.id === id)
        && !links.some(link => link.id !== id && link.direction === "hub-initiated" && (
          (Boolean(record.hostKeyFingerprint) && link.hostKeyFingerprint === record.hostKeyFingerprint)
          || [link.alias, ...effectiveLinkRoutes(link)].some(route => route.toLowerCase() === wanted)));
    };
    if (cleanup) {
      const runner = runnerFor(ctx);
      let platform: Awaited<ReturnType<typeof requireRemotePlatform>>;
      try { platform = record.remotePlatform ?? await requireRemotePlatform(runner, record.alias, record.explicitRoute ?? null, knownHostsFile(ctx)); } catch (error) {
        return cleanupFailed(disconnectFailed(sshRunnerErrorHint(error)), false);
      }
      if (purge) {
        let purged: Awaited<ReturnType<typeof purgeDisconnectRemote>>;
        try { purged = await purgeDisconnectRemote(runner, record.alias, record.explicitRoute ?? null, knownHostsFile(ctx), platform, record.childKind, id, unboundStillSafe); } catch (error) {
          return cleanupFailed(disconnectFailed(sshRunnerErrorHint(error)), true);
        }
        if (!purged.ok) return cleanupFailed(fail(purged.code, (purged.hint !== undefined ? BOUND_REFUSAL_MESSAGES[purged.hint] : undefined) ?? purged.message, purged.status, purged.hint), purged.notAttempted !== true);
        // purgeDisconnectRemote is ok only when the managed ocx-child reported purged:true over this link's route. The
        // receipt must be durable before the link goes; if it cannot be written, stop here (unknown) and leave the
        // tunnel down, since the Child it would reach is purged.
        try { journal.done("remote_cleanup", { purged: true, linkId: id }); } catch { return journalFailed(); }
      } else {
        const disconnectArgv = (bound: boolean) => buildExecArgv({ alias: record.alias, argv: remoteOcxArgv(bound ? ["disconnect", "--expect-link", id] : ["disconnect"], platform), knownHostsFile: knownHostsFile(ctx), route: record.explicitRoute ?? null });
        let result: Awaited<ReturnType<typeof runner.run>>;
        linkBound = true;
        try { result = await runner.run(disconnectArgv(true), { timeoutMs: 30_000 }); } catch (error) {
          return cleanupFailed(disconnectFailed(sshRunnerErrorHint(error)), true);
        }
        // An ocx or ocx-child older than --expect-link rejects it as a usage error (exit 2) before acting on the link.
        // The unbound retry is the old behaviour, so it runs only while no other Home-initiated link of this Home may
        // reach the same machine (same pinned key, or this alias among its routes; re-read now). The machine enrolled
        // with another Home, or under a new host key, stays outside what this Home can see.
        if (result.code === CHILD_USAGE_EXIT) {
          if (!unboundStillSafe()) return cleanupFailed(disconnectFailed("expect_link_unsupported"), false);
          linkBound = false;
          try { result = await runner.run(disconnectArgv(false), { timeoutMs: 30_000 }); } catch (error) {
            return cleanupFailed(disconnectFailed(sshRunnerErrorHint(error)), true);
          }
        }
        // A link-bound refusal recognised as one changed nothing on the Child: another link (or a hub, or no connection)
        // owns it now (5), or an ocx-child keeps state it cannot restore (6). The tunnel restarts and the link stays. An
        // unfinished disconnect the Child could not prove is this link's may have been partly cleaned by an earlier
        // attempt: a cleanup attempted, never failed_clean. Any other exit 5 or 6 falls through as attempted.
        const refusal = linkBound ? classifyBoundRefusal(result.code, result.stderr, id) : null;
        if (refusal === "pending") return cleanupFailed(disconnectFailed("child_disconnect_pending"), true);
        if (refusal === "mismatch" || refusal === "residual") return cleanupFailed(disconnectFailed(refusal === "mismatch" ? "child_link_mismatch" : "child_residual"), false);
        if (result.code !== 0) return cleanupFailed(disconnectFailed(sshFailureHint(result.stderr)), true);
        journal.done("remote_cleanup");
      }
    }
    if (cleanup && !intend("key_revoked")) return journalFailed();
    try {
      if (!receipt) {
        try { receipt = claimLinkRetirement(record, undefined, () => readStoreFor(ctx), removalMode(force, purge), journal.operationId); }
        catch {
          const latest = readStoreFor(ctx).links.find(link => link.id === id);
          if (!latest || JSON.stringify(latest) !== JSON.stringify(record)) {
            // A journalled revoke whose Child cleanup ran (or a resumed one) leaves the tunnel down: the Child may already be
            // disconnected or purged, and the revoke settles unknown, which keeps the link suspended. A plain revoke, or one
            // that ran no cleanup, restarts it as before.
            if (!((cleanup || journal.keepsTunnelDown) && journal.operationId !== undefined)) await restartTunnel();
            dropOwnTombstone();
            return fail("link_changed", "The link changed during removal.", 409);
          }
          dropOwnTombstone();
          return fail("link_remove_failed", "The link retirement could not be claimed.", 503);
        }
      }
      const owner = receipt;
      // The key revoke and the record removal commit in one locked step; the operation journal (its own writes take the
      // same, reentrant lock) records each intent before its effect and each completion after it.
      const result = withConfigMutationLockSync(() => {
        const currentReceipt = readLinkRetirement(id);
        if (!currentReceipt || currentReceipt.nonce !== owner.nonce || JSON.stringify(currentReceipt.link) !== JSON.stringify(owner.link)) return "changed" as const;
        const latest = readStoreFor(ctx);
        const active = latest.links.find(link => link.id === id);
        if (active && JSON.stringify(active) !== JSON.stringify(record)) return "changed" as const;
        // A tombstone this attempt kept may have been dropped since by its owner, a forced revoke that failed in another
        // runtime. Under the lock that removes the record, before the key goes, one must be there: else this attempt
        // writes its own (and owns it), or stops with the link and key intact; the tunnel is already stopped and this
        // attempt's retirement receipt stays claimed, so a repeat of this revoke resumes it.
        if (active && needed) {
          const own = needed;
          let present: boolean;
          try { present = readTombstones(tombstonesPath()).tombstones.some(t => t.linkId === id); } catch { return "tombstone_failed" as const; }
          if (!present) {
            // A write that throws after the file landed (its chmod) still leaves this attempt's tombstone: own it, so the
            // non-ok path drops it by its token.
            try { if (recordTombstone(own, tombstonesPath()) === "recorded") written = own; } catch (error) {
              if (error instanceof LinkTombstoneLimitError) return "tombstone_limit" as const;
              written = own;
              return "tombstone_failed" as const;
            }
          }
        }
        if (active && (ctx.config.apiKeys ?? []).some(key => key.id === record.apiKeyId) && !revokeKeyIdempotent(ctx, record.apiKeyId)) return "revoke_failed" as const;
        // An ephemeral lease's key is its record (link.ephemeral/1): it is revoked only once the record is gone.
        const keyGoesWithRecord = Boolean(active && record.lease);
        if (!keyGoesWithRecord) journal.done("key_revoked");
        if (!intend("record_removed")) return "journal_failed" as const;
        if (active) writeStoreFor(ctx, { ...latest, links: latest.links.filter(link => link.id !== id) });
        if (keyGoesWithRecord) journal.done("key_revoked");
        journal.done("record_removed");
        reconcileHomeRouteDevices(readStoreFor(ctx).links.map(link => link.id));
        return "ok" as const;
      });
      // A revoke that does not commit keeps the link, so the tombstone it wrote goes too (only while the link still exists).
      if (result !== "ok") dropOwnTombstone();
      if (result === "journal_failed") return journalFailed();
      if (result === "changed") return fail("link_changed", "The link changed during removal.", 409);
      if (result === "tombstone_failed") return tombstoneWriteFailed();
      if (result === "tombstone_limit") return tombstoneLimit();
      if (result === "revoke_failed") return fail("key_revoke_failed", "The link key could not be revoked.", 502);
      committed = true;
      // Same task as the commit: an open link WebSocket must not outlive its link (design T4 2.4).
      state.listener.closeLinkSockets?.(id);
      clearCompensationFailed(id, compensationPath());
      state.compensationFailures?.delete(id);
      // Removing a lease needs no tunnel change; a stopped supervisor is not started by it (link.ephemeral/1).
      if (!record.lease || state.supervisor.running?.() !== false) await state.supervisor.reload();
      await reconcileLinkListener(ctx, state.listener);
      try { journal.beforeReceiptCleared?.(); } catch {
        return fail("operation_journal_failed", "The link removal finished, but its operation journal could not be updated; repeat the request.", 500);
      }
      if (!clearLinkRetirement(owner, undefined, () => !readStoreFor(ctx).links.some(link => link.id === id))) return fail("link_remove_failed", "The link retirement changed during removal.", 503);
    } catch {
      dropOwnTombstone();
      // The record can already be gone when a later step (route-intent reconciliation, the
      // listener) fails. Its sockets close then too, in this task, rather than at the next sweep.
      try { if (!readStoreFor(ctx).links.some(link => link.id === id)) state.listener.closeLinkSockets?.(id); }
      catch { /* the store is unreadable; the per-message reauthorization still refuses its frames */ }
      return fail("link_remove_failed", "The link record could not be removed.", 503);
    }
    return Response.json({ linkId: id });
  } finally {
    if (!committed) dropOwnTombstone();
    // The hold goes before finish writes the outcome. A revoke that leaves the tunnel down drops its live mark first, so a
    // reload in between already finds its open entry suspended (revokeSuspendsLink); this is synchronous, nothing interleaves.
    if (!restarted) journal.release();
    release?.();
  }
}


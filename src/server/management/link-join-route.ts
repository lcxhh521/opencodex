/**
 * Join this computer as a Child, and restart a Home-initiated tunnel.
 * Route matching stays in link-routes.ts.
 */
import { assertSshAlias } from "../../link/ssh-argv";
import { joinHome, type ClientLinkJoinDeps } from "../../client/link-join";
import { acceptSystemRestart } from "./system-restart";
import { journalPathFor } from "./link-operation";
import { revokeSuspendingLink } from "../../link/operations-journal";
import { readManagementJsonBodyOr } from "./body";
import { fail, exactBody, runnerFor, readStoreFor, knownHostsFile, type LinkRouteState } from "./link-route-state";
import type { ManagementContext } from "./context";
import { LINK_ID } from "./link-routes";

// One process runs at most one join: a join ends by restarting this process as a client.
let joinInProgress = false;

type LinkJoinRouteOverrides = {
  joinHome?: typeof joinHome;
};

function joinRouteOverrides(ctx: ManagementContext): LinkJoinRouteOverrides {
  return ctx.deps as ManagementApiDepsWithJoinOverrides;
}

type ManagementApiDepsWithJoinOverrides = ManagementContext["deps"] & LinkJoinRouteOverrides;

function joinFailure(error: unknown): Response {
  const code = error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : "";
  const hint = error && typeof error === "object" && "hint" in error && typeof error.hint === "string" ? error.hint : undefined;
  switch (code) {
    case "host_not_confirmed": return fail("host_not_confirmed", "Confirm the SSH host before joining the link.", 409);
    case "host_confirmation_expired": return fail("host_confirmation_expired", "The SSH host confirmation has expired.", 409);
    case "join_port_failed": return fail("join_port_failed", "No local port is available for the link tunnel.", 503);
    case "join_issue_failed": return fail("join_issue_failed", "The home could not issue a link.", 502, hint);
    case "remote_ocx_missing": return fail("remote_ocx_missing", "ocx was not found on the home.", 502, hint);
    case "join_tunnel_failed": return fail("join_tunnel_failed", "The SSH tunnel to the home did not become ready.", 502);
    case "admission_failed": return fail("admission_failed", "The home refused the issued link key.", 502);
    case "join_rollback_failed": {
      const linkId = error && typeof error === "object" && "linkId" in error && typeof error.linkId === "string" ? error.linkId : "unknown";
      return fail("join_rollback_failed", `The join failed and the home link could not be revoked; run ocx link revoke --link-id ${linkId} on the home.`, 502);
    }
    case "join_restart_failed": return fail("join_restart_failed", "The link is ready; restart OpenCodex to finish connecting as a Child.", 500);
    default: return fail("join_connect_failed", "The client link join could not be completed.", 502);
  }
}

export async function handleJoin(ctx: ManagementContext, state: LinkRouteState): Promise<Response> {
  const body = exactBody(await readManagementJsonBodyOr(ctx.req, null), ["alias"]);
  if (!body || typeof body.alias !== "string") return fail("invalid_body", "alias is required.", 400);
  try { assertSshAlias(body.alias); } catch { return fail("invalid_alias", "alias must be a valid SSH host alias.", 400); }
  if (joinInProgress) return fail("join_in_progress", "A link join is already in progress.", 409);
  joinInProgress = true;
  try {
    const confirmed = state.confirmedHosts?.get(body.alias);
    const overrides = joinRouteOverrides(ctx);
    const deps: ClientLinkJoinDeps = {
      runner: runnerFor(ctx),
      knownHostsFile: knownHostsFile(ctx),
      scheduleRestart: () => { acceptSystemRestart(); },
      ...(confirmed && confirmed.runtimeKind !== "missing" && confirmed.ocxVersion !== null ? { confirmedHost: confirmed } : {}),
    };
    const result = await (overrides.joinHome ?? joinHome)(deps, { alias: body.alias });
    return Response.json({ linkId: result.linkId, alias: body.alias, restarting: true }, { status: 202 });
  } catch (error) {
    return joinFailure(error);
  } finally {
    joinInProgress = false;
  }
}

/**
 * Restart a Home-initiated link's tunnel now: the dashboard's Retry and `ocx link reconnect`.
 * The supervisor stops the current ssh child, if any, forgets its backoff or failed state and
 * spawns a fresh attempt; status then reports it like any other attempt.
 */
export async function reconnect(ctx: ManagementContext, state: LinkRouteState, id: string): Promise<Response> {
  if (!LINK_ID.test(id)) return fail("invalid_link_id", "The link id is invalid.", 400);
  const record = readStoreFor(ctx).links.find(link => link.id === id);
  if (!record) return fail("link_not_found", "The link was not found.", 404);
  if (record.direction !== "hub-initiated") {
    return fail("link_not_home_initiated", "Only a Home-initiated link has a tunnel this computer can restart.", 409);
  }
  try {
    // A reverse forward may only target a port the link listener owns, as when a link is applied.
    await state.listener.ensureStarted();
    if (state.listener.status().state !== "listening") return fail("listener_unavailable", "The link listener is unavailable.", 503);
    await state.supervisor.ensureStarted();
    const restarted = await state.supervisor.reconnect(id);
    if (restarted === "suspended") return suspendedRefusal(ctx, id);
    if (!restarted) return fail("link_unavailable", "The link tunnel could not be restarted.", 503);
  } catch {
    return fail("link_unavailable", "The link tunnel could not be restarted.", 503);
  }
  return Response.json({ linkId: id });
}

/** 409 link_suspended: an unsettled revoke keeps the tunnel down (revokeSuspendsLink); the answer names it and the way out. */
function suspendedRefusal(ctx: ManagementContext, id: string): Response {
  const suspension = revokeSuspendingLink(journalPathFor(ctx), id);
  const headers = { "cache-control": "no-store" };
  if (!suspension) {
    return Response.json({ error: { code: "link_suspended", message: "An unsettled revoke keeps this link's tunnel down; see ocx link operations." } }, { status: 409, headers });
  }
  const op = suspension.operationId;
  const resolve = "ocx link operations resolve --operation-id " + op + " --yes";
  const message = suspension.state === "unknown"
    ? "Revoke operation " + op + " ended unknown and may have disconnected or purged the Child, so this link's tunnel stays down. Check the Child, then run: " + resolve
    : "Revoke operation " + op + " did not record its outcome (the Home stopped or the revoke failed before writing it), so this link's tunnel stays down. Repeat it with the flags of the first attempt: ocx link revoke --link-id " + id + " --operation-id " + op + ", with --purge only if the first attempt had it (the journal keeps only a digest of the flags, so a different --purge answers operation_mismatch); if it then ends unknown, run: " + resolve;
  return Response.json({ error: { code: "link_suspended", message }, operationId: op, operationState: suspension.state }, { status: 409, headers });
}

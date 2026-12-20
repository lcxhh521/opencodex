import { isRouteClientId, ROUTE_CLIENT_IDS } from "../../link/route-intent";
import { probe, confirmHost, apply } from "./link-enrollment";
import { fail, pairedSession, auth, port, isRecord, exactBody, runnerFor, readStoreFor, writeStoreFor, knownHostsFile, issueKey, revokeKeyIdempotent, compensateNewLink, type LinkRouteState } from "./link-route-state";
export type { LinkRouteState, PendingLinkHost, ConfirmedLinkHost, LinkRouteListener } from "./link-route-state";
import { readCompensation } from "../../link/compensation";
import { loadHostCandidates } from "../../link/ssh-config";
import { newLinkId } from "../../link/store";
import { attachLinkCodexRouting, attachLinkLeases, attachLinkPeers, attachLinkRelayHealth, attachLinkRoutes, attachLinkTransport, attachLinkTunnelDiagnostics, projectLinkStatus, type LinkStatusDto } from "../../link/status-projection";
import { homeLinkChildParity } from "../../link/child-parity";
import { codexSettingsDigest, projectHomeCodexSettings } from "../../link/codex-settings";
import { localLinkPeer } from "../../link/compatibility";
import { packageVersion } from "../../lib/package-version";
import { buildPeerFeatures } from "../../remote/features";
import { isLinkPort } from "../../link/ports";
import { clientLinkStatusIdentity } from "../../client/link-status";
import { clientLinkTunnelStatus } from "../../client/link-tunnel";
import { withConfigMutationLockSync } from "../../config/mutation-lock";
import { ManagementContext } from "./context";
import { readManagementJsonBodyOr } from "./body";
import { handleLinkStatusRoute } from "./link-status-route";
import { handleLinkIssueRoute } from "./link-issue-route";
import { handleJoin, reconnect } from "./link-join-route";
import { linkDiagnosticsResponse } from "./link-diagnostics-route";
import { type IssuedApiKey } from "./oauth-account-routes";
import { resolveListenPort } from "./system-restart";

export const LINK_ID = /^lnk_[0-9a-f]{16}$/;
const isLinkPath = (path: string): boolean => path === "/api/link" || path.startsWith("/api/link/");

const states = new WeakMap<object, LinkRouteState>();

/**
 * The client runtime a join restarts into binds exactly the configured port, with no fallback.
 * A standalone that runs elsewhere (`ocx start --port`, or a port fallback) would restart into a
 * proxy that cannot bind where Codex is routed, so it may not join.
 */
function joinPortMatches(ctx: ManagementContext): boolean {
  const live = (ctx.deps.liveListenPort ?? resolveListenPort)();
  return live !== undefined && live === ctx.config.port;
}

export type LinkJoinDenied = "pairing_required" | "standalone_required" | "join_port_mismatch";

/** Read-only explanation of the join gates, in the same order as `POST /api/link/join`. */
export function joinDenied(ctx: ManagementContext): LinkJoinDenied | null {
  if (!pairedSession(ctx)) return "pairing_required";
  if ((ctx.config.runtimeRole ?? "standalone") !== "standalone") return "standalone_required";
  if (!joinPortMatches(ctx)) return "join_port_mismatch";
  return null;
}

export function stateFor(ctx: ManagementContext): LinkRouteState | null {
  const supervisor = ctx.deps.linkSupervisor?.();
  const listener = ctx.deps.linkListener?.();
  if (!supervisor || !listener) return null;
  const key = ctx.config as object;
  const existing = states.get(key);
  if (existing) return existing;
  const state: LinkRouteState = {
    pendingHosts: new Map(),
    confirmedHosts: new Map(),
    compensationFailures: new Map(),
    supervisor,
    listener,
  };
  states.set(key, state);
  return state;
}

async function candidates(ctx: ManagementContext): Promise<Response> {
  const values = ctx.deps.loadLinkCandidates?.() ?? loadHostCandidates();
  return Response.json({ candidates: values.map(value => ({ alias: value.alias, source: value.source })) });
}

import { removeLink } from "./link-remove-route";

export async function handleLinkRoutes(ctx: ManagementContext, suppliedState?: LinkRouteState): Promise<Response | null> {
  const { url, req } = ctx;
  const path = url.pathname;
  if (!isLinkPath(path)) return null;
  if (ctx.guiSessionIssuance === "tailscale-identity") return fail("tailscale_session_refused", "Tailscale identity sessions cannot use link routes.", 403);
  if (url.pathname === "/api/link/join" && req.method === "POST") {
    // Joining durably redirects local client traffic, so a credentiallessly bootstrapped loopback
    // session is insufficient. Every refusal below runs before link state and before any SSH.
    const denied = auth(ctx, "paired");
    if (denied) return denied;
    if ((ctx.config.runtimeRole ?? "standalone") !== "standalone") return fail("standalone_required", "Client initiated links require standalone runtime mode.", 409);
    if (!joinPortMatches(ctx)) return fail("join_port_mismatch", "OpenCodex is not running on its configured port, so it cannot restart as a Child.", 409);
    const state = suppliedState ?? stateFor(ctx);
    if (!state) return fail("link_unavailable", "The link lifecycle is unavailable.", 503);
    return handleJoin(ctx, state);
  }
  // A file read that needs no link lifecycle, so a runtime whose link supervisor is unavailable
  // still shows what its tunnels recorded. Same authority as GET /api/link/status. A connected
  // Child serves the same read from src/client/machine-listener.ts.
  if (url.pathname === "/api/link/diagnostics" && req.method === "GET") {
    const denied = auth(ctx, "either");
    if (denied) return denied;
    return linkDiagnosticsResponse(url);
  }
  const state = suppliedState ?? stateFor(ctx);
  if (!state) return fail("link_unavailable", "The link lifecycle is unavailable.", 503);
  if (url.pathname === "/api/link/status" && req.method === "GET") {
    return handleLinkStatusRoute(ctx, state);
  }
  if (url.pathname === "/api/link/candidates" && req.method === "GET") {
    const denied = auth(ctx, "dashboard");
    if (denied) return denied;
    return candidates(ctx);
  }
  if (url.pathname === "/api/link/probe" && req.method === "POST") {
    const denied = auth(ctx, "either");
    if (denied) return denied;
    return probe(ctx, state);
  }
  if (url.pathname === "/api/link/confirm-host" && req.method === "POST") {
    const denied = auth(ctx, "either");
    if (denied) return denied;
    return confirmHost(ctx, state);
  }
  if (url.pathname === "/api/link/apply" && req.method === "POST") {
    const denied = auth(ctx, "either");
    if (denied) return denied;
    return apply(ctx, state);
  }
  if (url.pathname === "/api/link/issue" && req.method === "POST") {
    const denied = auth(ctx, "admin");
    if (denied) return denied;
    return handleLinkIssueRoute(ctx);
  }
  // link.ephemeral/1: SSH-free leased links for instances that come and go (link-ephemeral-routes.ts).
  if (url.pathname === "/api/link/ephemeral" && req.method === "POST") {
    const denied = auth(ctx, "admin");
    if (denied) return denied;
    const { issueEphemeralLink } = await import("./link-ephemeral-routes");
    return issueEphemeralLink(ctx, state);
  }
  if (url.pathname === "/api/link/ephemeral/renew" && req.method === "POST") {
    const denied = auth(ctx, "admin");
    if (denied) return denied;
    const { renewEphemeralLease } = await import("./link-ephemeral-routes");
    return renewEphemeralLease(ctx, state);
  }
  // Before the DELETE matcher, which would read "operations" as a link id.
  if (path === "/api/link/operations" || path.startsWith("/api/link/operations/")) {
    const denied = auth(ctx, "either");
    if (denied) return denied;
    const { handleLinkOperationRoutes } = await import("./link-operation");
    return handleLinkOperationRoutes(ctx);
  }
  if (url.pathname === "/api/link/recover" && req.method === "POST") {
    const denied = auth(ctx, "either");
    if (denied) return denied;
    const { handleLinkRecover } = await import("./link-recover-route");
    return handleLinkRecover(ctx, state);
  }
  if (url.pathname === "/api/link/recover" && req.method === "GET") {
    const denied = auth(ctx, "either");
    if (denied) return denied;
    const { handleLinkRecoverList } = await import("./link-recover-route");
    return handleLinkRecoverList();
  }
  // Before the reconnect and DELETE matchers, which would read "children" as a link id.
  if (path.startsWith("/api/link/children/")) {
    const { handleLinkChildOpsRoutes } = await import("./link-child-ops-routes");
    return handleLinkChildOpsRoutes(ctx, state);
  }
  const reconnectPath = req.method === "POST" ? /^\/api\/link\/([^/]+)\/reconnect$/.exec(path) : null;
  // Before the DELETE matcher, which would read "<id>/overrides" as a link id.
  const overridesPath = req.method === "PUT" ? /^\/api\/link\/([^/]+)\/overrides$/.exec(path) : null;
  if (overridesPath) {
    const denied = auth(ctx, "either");
    if (denied) return denied;
    let id: string;
    try { id = decodeURIComponent(overridesPath[1]!); } catch { return fail("invalid_link_id", "The link id is invalid.", 400); }
    const { handleLinkOverrides } = await import("./link-override-routes");
    return handleLinkOverrides(ctx, state, id);
  }
  // Before the DELETE matcher, which would read "<id>/routes" as a link id.
  const routesPath = req.method === "GET" || req.method === "POST" ? /^\/api\/link\/([^/]+)\/routes$/.exec(path) : null;
  if (routesPath) {
    const denied = auth(ctx, "either");
    if (denied) return denied;
    let id: string;
    try { id = decodeURIComponent(routesPath[1]!); } catch { return fail("invalid_link_id", "The link id is invalid.", 400); }
    const { handleLinkRouteEdit } = await import("./link-route-edit");
    return handleLinkRouteEdit(ctx, state, id);
  }
  if (reconnectPath) {
    const denied = auth(ctx, "either");
    if (denied) return denied;
    let id: string;
    try { id = decodeURIComponent(reconnectPath[1]!); } catch { return fail("invalid_link_id", "The link id is invalid.", 400); }
    return reconnect(ctx, state, id);
  }
  if (req.method === "DELETE" && path.startsWith("/api/link/")) {
    const denied = auth(ctx, "either");
    if (denied) return denied;
    let id: string;
    try { id = decodeURIComponent(path.slice("/api/link/".length)); } catch { return fail("invalid_link_id", "The link id is invalid.", 400); }
    return removeLink(ctx, state, id);
  }
  return null;
}

/**
 * GET /api/link/status. The link route handler decides when to call this.
 */
import { readCompensation } from "../../link/compensation";
import { attachLinkCodexRouting, attachLinkLeases, attachLinkPeers, attachLinkRelayHealth, attachLinkRoutes, attachLinkTransport, attachLinkTunnelDiagnostics, projectLinkStatus, type LinkStatusDto } from "../../link/status-projection";
import { homeLinkChildParity } from "../../link/child-parity";
import { codexSettingsDigest, projectHomeCodexSettings } from "../../link/codex-settings";
import { localLinkPeer } from "../../link/compatibility";
import { packageVersion } from "../../lib/package-version";
import { buildPeerFeatures } from "../../remote/features";
import { clientLinkStatusIdentity } from "../../client/link-status";
import { clientLinkTunnelStatus } from "../../client/link-tunnel";
import { auth, readStoreFor, type LinkRouteState } from "./link-route-state";
import type { ManagementContext } from "./context";
import { joinDenied, type LinkJoinDenied } from "./link-routes";

export async function handleLinkStatusRoute(ctx: ManagementContext, state: LinkRouteState): Promise<Response> {
  const { url } = ctx;
    const denied = auth(ctx, "either");
    if (denied) return denied;
    const store = readStoreFor(ctx);
    const listenerStatus = state.listener.status();
    const supervisorStates = state.supervisor.status();
    const dto: LinkStatusDto = projectLinkStatus(
      store, supervisorStates, listenerStatus, ctx.config, readCompensation(),
      ctx.config.runtimeRole === "client" ? clientLinkTunnelStatus() : null,
      ctx.config.runtimeRole === "client" && ctx.config.client?.link ? clientLinkStatusIdentity(ctx.config.client.link.linkId) : null,
      linkId => homeLinkChildParity.get(linkId),
    );
    for (const link of dto.links) {
      const failure = state.compensationFailures?.get(link.id);
      if (failure) Object.assign(link, { state: "failed" as const, since: failure.since, reason: failure.reason });
    }
    if (dto.child && store.links[0]) {
      const failure = state.compensationFailures?.get(store.links[0].id);
      if (failure) Object.assign(dto.child, { state: "failed" as const, since: failure.since, reason: failure.reason });
    }
    // Opt-in: an older `ocx link status` validates the document key by key and would reject the
    // added fields, so only a caller that asks for compatibility gets `local` and `peer`.
    if (url.searchParams.get("compatibility") === "1") {
      attachLinkPeers(dto, localLinkPeer(packageVersion("0.0.0"), buildPeerFeatures()),
        linkId => state.listener.peerObservation?.(linkId) ?? { observed: null, refused: null });
    }
    // The same opt-in for the body bytes each link carried (#3023).
    if (url.searchParams.get("traffic") === "1") {
      const { attachLinkTrafficForState } = await import("./link-traffic-status");
      attachLinkTrafficForState(dto, state);
    }
    // The same opt-in for each Home-initiated tunnel's retry progress and last failure cause.
    if (url.searchParams.get("diagnostics") === "1") attachLinkTunnelDiagnostics(dto, supervisorStates);
    if (url.searchParams.get("relayHealth") === "1") {
      const now = (ctx.deps.now ?? Date.now)();
      attachLinkRelayHealth(dto, id => state.supervisor.connectionGeneration?.(id), id => state.listener.linkActivity?.(id, now));
    }
    // The same opt-in for the route each multi-route link uses and why the others rest.
    if (url.searchParams.get("routes") === "1") attachLinkRoutes(dto, supervisorStates);
    // The same opt-in for each ephemeral row's lease (link.ephemeral/1).
    if (url.searchParams.get("lease") === "1") attachLinkLeases(dto, store);
    // The same opt-in for each ocx-child row's Codex routing (expected and applied digests).
    if (url.searchParams.get("routing") === "1") attachLinkCodexRouting(dto, store, linkId => homeLinkChildParity.appliedRouting(linkId));
    // The same opt-in for each row's live link WebSocket counters and hold count (design 9.3).
    if (url.searchParams.get("transport") === "1") {
      attachLinkTransport(dto, linkId => state.listener.linkTransport?.(linkId) ?? null, linkId => {
        const held = state.listener.linkHolds?.(linkId) ?? null;
        return held ? held.holds.length + (held.unknown ? 1 : 0) : 0;
      });
    }
    // The same opt-in for each Home row's Child versions, catalog freshness, activity and operations.
    if (url.searchParams.get("children") === "1" && dto.role === "home") {
      const { attachLinkChildOpsForState } = await import("./link-child-ops-routes");
      attachLinkChildOpsForState(dto, state, store, (ctx.deps.now ?? Date.now)());
    }
    // A dashboard session also learns why it cannot join as a Child. The admin-token answer stays
    // the exact K16 document that `ocx link status` validates key by key.
    const denial = ctx.principal === "gui-session" ? joinDenied(ctx) : null;
    const body: LinkStatusDto & { joinAvailable?: boolean; joinDenied?: LinkJoinDenied | null; homeCodexSettingsDigest?: string } = ctx.principal === "gui-session"
      ? { ...dto, joinAvailable: denial === null, joinDenied: denial, homeCodexSettingsDigest: codexSettingsDigest(projectHomeCodexSettings(ctx.config, packageVersion("0.0.0")).settings) } : dto;
    return Response.json(body, { headers: { "cache-control": "no-store" } });
}

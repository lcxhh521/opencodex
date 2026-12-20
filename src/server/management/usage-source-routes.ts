/**
 * Usage source facets and device inventory.
 * The usage summary stays in usage-summary-route.ts.
 */
import { parseUsageSource } from "../../usage/source-filter";
import { jsonResponse } from "../auth-cors";
import type { ManagementContext } from "./context";
import { configuredUsageKeyIds, expiredUsageSession } from "./logs-usage-routes";

export async function handleUsageSourceRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config } = ctx;
  if (url.pathname === "/api/usage/source-facets" && req.method === "GET") {
    const { auth, readStoreFor } = await import("./link-route-state");
    const denied = auth(ctx, "dashboard");
    if (denied) return denied;
    if (config.runtimeRole === "client") return jsonResponse({ error: "source facets unavailable on a child" }, 403);
    const parsed = parseUsageSource(url.searchParams);
    if (parsed.kind !== "filtered" || [...url.searchParams.keys()].some(key => !["client", "device", "apiKeyId"].includes(key))) {
      return Response.json({ error: "invalid usage source filter" }, { status: 400, headers: { "cache-control": "no-store" } });
    }
    try {
      const ids = configuredUsageKeyIds(config);
      if (parsed.filter.device.kind === "key" && !ids.includes(parsed.filter.device.id)) {
        return Response.json({ error: "unknown key" }, { status: 400, headers: { "cache-control": "no-store" } });
      }
      const links = JSON.stringify(readStoreFor(ctx).links.map(({ apiKeyId, alias }) => [apiKeyId, alias]).sort());
      const { getUsageSourceFacets } = await import("./usage-source-facets");
      const facets = await getUsageSourceFacets(parsed.filter, ids);
      const revoked = auth(ctx, "dashboard");
      if (revoked) return expiredUsageSession();
      const currentIds = configuredUsageKeyIds(config);
      const currentLinks = JSON.stringify(readStoreFor(ctx).links.map(({ apiKeyId, alias }) => [apiKeyId, alias]).sort());
      if (JSON.stringify(ids) !== JSON.stringify(currentIds) || links !== currentLinks) throw new Error("inventory changed");
      return Response.json(facets, { headers: { "cache-control": "no-store" } });
    } catch {
      if (auth(ctx, "dashboard")) return expiredUsageSession();
      return Response.json({ error: "usage_facets_unavailable" }, { status: 503, headers: { "cache-control": "no-store", "retry-after": "1" } });
    }
  }

  if (url.pathname === "/api/usage/devices" && req.method === "GET") {
    const { auth, readStoreFor } = await import("./link-route-state");
    const denied = auth(ctx, "dashboard");
    if (denied) return denied;
    if (ctx.config.runtimeRole === "client") return jsonResponse({ error: "device inventory unavailable on a child" }, 403);
    try {
      // One entry per configured key: exactly the IDs the facets route can select, bounded like
      // them, so the picker can list them before (or without) counts. `configured` tells the
      // picker this server sends that roster; older servers listed only link keys. Remote Link
      // records only supply labels, so a link whose key was removed adds nothing. A key without a
      // link (a hub's direct clients) is labelled by the name the operator gave it in the API tab,
      // with `linked: false` so the picker does not call it a Remote Link. An ambiguous link alias
      // or an unnamed key stays unlabelled.
      const links = new Map<string, string | null>();
      for (const link of readStoreFor(ctx).links) {
        links.set(link.apiKeyId, links.has(link.apiKeyId) ? null : link.alias);
      }
      const devices = configuredUsageKeyIds(config).map(id => {
        if (links.has(id)) return { apiKeyId: id, alias: links.get(id)!, linked: true, configured: true };
        const name = config.apiKeys?.find(key => key.id === id)?.name.trim() ?? "";
        return { apiKeyId: id, alias: name && name.length <= 255 ? name : null, linked: false, configured: true };
      });
      return Response.json({ devices }, { headers: { "cache-control": "no-store" } });
    } catch {
      return jsonResponse({ error: "link_store_unavailable" }, 503);
    }
  }

  return null;
}

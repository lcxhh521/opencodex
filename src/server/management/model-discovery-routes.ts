/**
 * Model discovery policy, acknowledgement, and refresh.
 */
import { getProviderLiveModelCount, getStaleCached } from "../../codex/model-cache";
import { hasOwnProvider, saveConfigPreservingClaudeCode } from "../../config";
import { jsonResponse } from "../auth-cors";
import { fetchAllModels } from "./shared";
import type { ManagementContext } from "./context";
import { refreshProviderDiscovery } from "./model-rows";
import { readManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";
import { arrivalState } from "./model-routes";

export async function handleModelDiscoveryRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  const persistConfig = deps.saveConfigPreservingClaudeCode ?? saveConfigPreservingClaudeCode;
  if (url.pathname === "/api/model-discovery" && req.method === "GET") {
    const providers = Object.fromEntries(Object.entries(config.providers).map(([name, provider]) => [
      name, provider.newModelPolicy ?? "inherit",
    ]));
    const recentArrivals = Object.fromEntries(Object.entries(config.modelDiscovery?.recentArrivals ?? {}).map(([name, rows]) => {
      const cached = getStaleCached(name) ?? [];
      return [name, rows.map(row => ({ ...row, state: arrivalState(config, name, row, cached) }))];
    }));
    const baselineCounts = Object.fromEntries(Object.entries(config.modelDiscovery?.knownModels ?? {}).map(([name, baseline]) => [
      name, baseline.ids.length,
    ]));
    return jsonResponse({
      policy: config.modelDiscovery?.newModelPolicy ?? "on", providers, recentArrivals, baselineCounts,
    });
  }

  if (url.pathname === "/api/model-discovery" && req.method === "PUT") {
    let body: { policy?: unknown; provider?: unknown };
    try { body = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    if (body.policy !== "on" && body.policy !== "off" && body.policy !== "admit") {
      return jsonResponse({ error: "policy must be on, off or admit" }, 400);
    }
    const provider = typeof body.provider === "string" && body.provider.trim() ? body.provider.trim() : null;
    let baselineBootstrapped = false;
    if (provider) {
      if (!hasOwnProvider(config.providers, provider)) return jsonResponse({ error: "unknown provider" }, 404);
      config.providers[provider].newModelPolicy = body.policy;
    } else {
      const wasAbsent = config.modelDiscovery?.newModelPolicy === undefined;
      config.modelDiscovery ??= {};
      config.modelDiscovery.newModelPolicy = body.policy;
      if (body.policy === "off" && wasAbsent) {
        const models = await fetchAllModels(config);
        const known = config.modelDiscovery.knownModels ??= {};
        const at = new Date().toISOString();
        for (const name of Object.keys(config.providers)) {
          known[name] ??= { ids: [...new Set(models.filter(m => m.provider === name).map(m => m.id))].sort(), removed: [], updatedAt: at };
        }
        baselineBootstrapped = true;
      }
    }
    persistConfig(config);
    const catalogRefresh = await convergeCodexCatalog();
    return jsonResponse({ ok: true, policy: body.policy, provider, ...(baselineBootstrapped ? { baselineBootstrapped } : {}), catalogRefresh });
  }

  if (url.pathname === "/api/model-discovery/acknowledge" && req.method === "POST") {
    let body: { provider?: unknown; ids?: unknown };
    try { body = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    const provider = typeof body.provider === "string" ? body.provider.trim() : "";
    if (!provider || !Array.isArray(body.ids) || body.ids.some(id => typeof id !== "string")) {
      return jsonResponse({ error: "provider and string ids are required" }, 400);
    }
    const acknowledged = new Set(body.ids as string[]);
    const recent = config.modelDiscovery?.recentArrivals;
    if (recent?.[provider]) recent[provider] = recent[provider].filter(row => !acknowledged.has(row.id));
    persistConfig(config);
    const catalogRefresh = await convergeCodexCatalog();
    return jsonResponse({ ok: true, provider, acknowledged: [...acknowledged], catalogRefresh });
  }

  if (url.pathname === "/api/model-discovery/refresh" && req.method === "POST") {
    let body: { provider?: unknown };
    try { body = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    const provider = typeof body?.provider === "string" ? body.provider.trim() : "";
    if (!provider || !hasOwnProvider(config.providers, provider)) return jsonResponse({ error: "unknown provider" }, 404);
    if (config.providers[provider]!.liveModels === false) {
      return jsonResponse({ ok: false, provider, applicable: false, reason: "static_catalog" });
    }
    const arrivalKey = (row: { id: string; at: string }) => `${row.id}\0${row.at}`;
    const before = new Set((config.modelDiscovery?.recentArrivals?.[provider] ?? []).map(arrivalKey));
    const discovery = await refreshProviderDiscovery(config, provider);
    if (discovery === "in-progress") {
      return jsonResponse({ error: "Model discovery is already in progress. Try again shortly.", code: "discovery_in_progress" }, 409);
    }
    if (!discovery) return jsonResponse({ error: "live model discovery did not produce an observation" }, 503);
    const cached = getStaleCached(provider) ?? [];
    const recentArrivals = (config.modelDiscovery?.recentArrivals?.[provider] ?? []).map(row => ({
      ...row, state: arrivalState(config, provider, row, cached),
    }));
    return jsonResponse({
      ok: true, provider,
      discovery,
      liveModelCount: getProviderLiveModelCount(provider) ?? null,
      newArrivals: recentArrivals.filter(row => !before.has(arrivalKey(row))),
      recentArrivals,
      catalogRefresh: config.providers[provider]?.adapter === "agy-acp" && discovery.status === "ok"
        ? await convergeCodexCatalog()
        : { status: "skipped", reason: "not-requested", retryable: false },
    });
  }
  return null;
}

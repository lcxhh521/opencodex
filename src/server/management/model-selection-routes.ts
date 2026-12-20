/**
 * Selected models and model presets.
 */
import { getProviderLiveModelCount } from "../../codex/model-cache";
import { hasOwnProvider, saveConfigPreservingClaudeCode } from "../../config";
import { jsonResponse } from "../auth-cors";
import { fetchAllModels } from "./shared";
import { managementInferencePort } from "./context";
import type { ManagementContext } from "./context";
import { loadExportModels } from "./model-rows";
import { initialModelSelectionPending } from "../../providers/initial-model-selection";
import { readManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";
import { hasModelPreset, markModelPresetDiverged, materializeModelPreset, modelPresetFor } from "../../providers/model-presets";

export async function handleModelSelectionRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  const persistConfig = deps.saveConfigPreservingClaudeCode ?? saveConfigPreservingClaudeCode;
  const convergeVisibleCatalogs = async () => {
    const catalogRefresh = await convergeCodexCatalog();
    const refresh = deps.refreshOwnedCatalogIntegrations
      ?? (await import("../../integrations/catalog-refresh")).refreshOwnedCatalogIntegrations;
    const clientIntegrations = await refresh({
      config,
      port: managementInferencePort(ctx),
      models: () => loadExportModels(config),
    });
    return { catalogRefresh, clientIntegrations };
  };

  if (url.pathname === "/api/selected-models" && req.method === "GET") {
    const models = await fetchAllModels(config);
    const available: Record<string, string[]> = {};
    for (const m of models) (available[m.provider] ??= []).push(m.id);
    const selected: Record<string, string[]> = {};
    // Live-catalog provenance. The GUI cannot infer this by subtracting known custom ids: an id
    // that is both custom and discovered would make a real live catalog look custom-only.
    const liveModelCounts: Record<string, number> = {};
    for (const [name, prov] of Object.entries(config.providers)) {
      if (Array.isArray(prov.selectedModels) && prov.selectedModels.length > 0) selected[name] = [...prov.selectedModels];
      const liveCount = getProviderLiveModelCount(name);
      if (liveCount !== undefined) liveModelCounts[name] = liveCount;
    }
    return jsonResponse({ selected, available, liveModelCounts });
  }

  if (url.pathname === "/api/model-presets" && req.method === "GET") {
    // Preview without applying: rules evaluated against the CURRENT catalog, so the count the
    // user sees is the count they would get.
    const models = await fetchAllModels(config);
    const byProvider = new Map<string, string[]>();
    for (const m of models) {
      const ids = byProvider.get(m.provider) ?? [];
      ids.push(m.id);
      byProvider.set(m.provider, ids);
    }
    const providers: Record<string, unknown> = {};
    for (const [name, prov] of Object.entries(config.providers)) {
      const preset = modelPresetFor(name);
      if (!preset) continue;
      const catalogIds = byProvider.get(name) ?? [];
      const presetIds = materializeModelPreset(name, catalogIds);
      providers[name] = {
        mode: prov.modelPreset?.mode ?? "all",
        ...(prov.modelPreset?.appliedVersion !== undefined
          ? { appliedVersion: prov.modelPreset.appliedVersion }
          : {}),
        availableVersion: preset.version,
        presetIds,
        presetCount: presetIds.length,
        totalCount: catalogIds.length,
        ...(prov.modelPreset?.fallback ? { fallback: prov.modelPreset.fallback } : {}),
      };
    }
    return jsonResponse({ providers });
  }

  if (url.pathname === "/api/model-presets" && req.method === "PUT") {
    let body: { provider?: unknown; mode?: unknown };
    try { body = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    const provider = typeof body.provider === "string" ? body.provider : "";
    if (!provider || !hasOwnProvider(config.providers, provider)) {
      return jsonResponse({ error: "unknown provider" }, provider ? 404 : 400);
    }
    const mode = body.mode;
    if (mode !== "preset" && mode !== "all" && mode !== "custom") {
      return jsonResponse({ error: "mode must be preset, all, or custom" }, 400);
    }
    if (mode === "preset" && !hasModelPreset(provider)) {
      return jsonResponse({ error: `no model preset is shipped for provider '${provider}'` }, 400);
    }
    const target = config.providers[provider];
    if (initialModelSelectionPending(target)) {
      return jsonResponse({ error: "Initial model discovery is pending. Refresh the model list and retry.", code: "initial_model_selection_pending" }, 409);
    }
    if (mode === "all") {
      // Same effect as today's empty-list PUT: no allowlist, no marker to reconcile.
      delete target.selectedModels;
      delete target.modelPreset;
      persistConfig(config);
      return jsonResponse({ ok: true, provider, mode, selected: [], ...await convergeVisibleCatalogs() });
    }
    if (mode === "custom") {
      // Keep whatever is selected; only the marker changes, so a user can pin their edits
      // without the proxy re-materializing over them.
      target.modelPreset = { ...(target.modelPreset ?? {}), mode: "custom" };
      persistConfig(config);
      return jsonResponse({ ok: true, provider, mode, selected: [...(target.selectedModels ?? [])] });
    }
    const models = await fetchAllModels(config);
    const catalogIds = models.filter(m => m.provider === provider).map(m => m.id);
    const presetIds = materializeModelPreset(provider, catalogIds);
    const preset = modelPresetFor(provider)!;
    if (presetIds.length === 0) {
      // NEVER write an empty allowlist from a preset: empty means ALL, so it would silently
      // un-curate instead of curating. Keep the previous selection and record the fallback so
      // the next convergence can retry.
      target.modelPreset = {
        mode: "all",
        appliedVersion: preset.version,
        appliedAt: new Date().toISOString(),
        fallback: "preset-empty",
      };
      persistConfig(config);
      return jsonResponse({
        ok: true,
        provider,
        mode: "all",
        fallback: "preset-empty",
        selected: [...(target.selectedModels ?? [])],
      });
    }
    target.selectedModels = presetIds;
    target.modelPreset = {
      mode: "preset",
      appliedVersion: preset.version,
      appliedAt: new Date().toISOString(),
    };
    persistConfig(config);
    return jsonResponse({
      ok: true,
      provider,
      mode: "preset",
      appliedVersion: preset.version,
      selected: presetIds,
      ...await convergeVisibleCatalogs(),
    });
  }

  if (url.pathname === "/api/selected-models" && req.method === "PUT") {
    let body: { provider?: unknown; models?: unknown };
    try { body = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    const provider = typeof body.provider === "string" ? body.provider : "";
    if (!provider || !hasOwnProvider(config.providers, provider)) {
      return jsonResponse({ error: "unknown provider" }, provider ? 404 : 400);
    }
    if (initialModelSelectionPending(config.providers[provider])) {
      return jsonResponse({ error: "Initial model discovery is pending. Refresh the model list and retry.", code: "initial_model_selection_pending" }, 409);
    }
    const models = Array.isArray(body.models)
      ? [...new Set(body.models.filter((m): m is string => typeof m === "string"))]
      : [];
    // Empty list clears the allowlist (provider reverts to exposing all models).
    if (models.length > 0) config.providers[provider].selectedModels = models;
    else delete config.providers[provider].selectedModels;
    // Divergence is detected at the WRITE path, not by diffing (#2465): a user edit while the
    // provider is in preset mode makes the selection theirs, and the proxy must never
    // re-materialize over it afterwards.
    markModelPresetDiverged(config.providers[provider]);
    persistConfig(config);
    return jsonResponse({ ok: true, provider, selected: models, ...await convergeVisibleCatalogs() });
  }
  return null;
}

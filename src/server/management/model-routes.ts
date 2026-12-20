
/**
 * Codex parses a catalog entry's `input_modalities` as a closed enum, and one out-of-enum
 * value makes it reject the ENTIRE catalog file — plugins, apps and MCP servers all stop
 * loading over one model's metadata (#759).
 *
 * The catalog writer normalizes on the way out, but a rejected value stored here would still
 * be handed back to the GUI and CLI as if it were real, and the offline `ocx models add` path
 * already refuses it. Validate at ingress so all three paths agree.
 */
/**
 * The modalities a declaration may carry. `video` is missing on purpose: the wire carries text
 * and image parts, so advertising it would be a promise no request path can keep.
 */
import { handleModelSettingsRoute } from "./model-settings-route";
import { handleCustomModelRoutes } from "./custom-model-routes";
import { handleClientConfigRoute } from "./client-config-route";
import { handleModelDiscoveryRoutes } from "./model-discovery-routes";
import { handleModelAliasRoutes } from "./model-alias-routes";
import { handleModelPricingRoutes } from "./model-pricing-routes";
import { handleModelDisplayNameRoutes } from "./model-display-name-routes";
import { handleModelVisibilityRoutes } from "./model-visibility-routes";
import { handleModelSelectionRoutes } from "./model-selection-routes";
import type { CatalogModel } from "../../codex/catalog";
import { configuredProviderRoster } from "../../codex/catalog/provider-models";
import { isPassiveRead } from "../../lib/passive-read";
import { antigravityFamilyDisabled, projectAntigravitySelectedModels } from "../../providers/antigravity-effort-families";

import {
  saveConfigPreservingClaudeCode,
} from "../../config";
import { routedSlug, slugEquals, slugEquivalenceKey } from "../../providers/slug-codec";
import { triggerPriceCatalogRefresh } from "../../usage/price-catalog";
import type { OcxConfig } from "../../types";
import { jsonResponse, corsHeaders } from "../auth-cors";

import { managementInferencePort, type ManagementContext } from "./context";
import { listManagementModelRows, loadExportModels } from "./model-rows";
import { readManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";


/**
 * What a recent arrival looks like in the picker (#8236), by the same rules the catalog applies:
 * a disabled slug hides it, and a non-empty provider selection shows only what it names.
 * `auto-disabled` means the `off` policy disabled it (or a row from before that was recorded),
 * `disabled` that someone else did; `not-selected` that the selection leaves it out.
 * `rows` is the provider's cached discovery, read passively: an Antigravity base inherits the
 * disable of its known tiers and is selected through any of them, exactly as
 * `filterCatalogVisibleModels` decides. Without cached rows those family rules have nothing to read.
 */
export function arrivalState(
  config: OcxConfig,
  provider: string,
  row: { id: string; disabledByPolicy?: boolean },
  rows: readonly CatalogModel[],
): "enabled" | "auto-disabled" | "disabled" | "not-selected" {
  if ((config.disabledModels ?? []).some(slug => slugEquals(slug, provider, row.id))) {
    return row.disabledByPolicy === false ? "disabled" : "auto-disabled";
  }
  const candidate = rows.find(model => model.provider === provider && model.id === row.id) ?? { provider, id: row.id };
  if (antigravityFamilyDisabled(config, candidate, rows)) return "disabled";
  const selected = config.providers[provider]?.selectedModels ?? [];
  if (selected.length === 0) return "enabled";
  const keys = new Set(projectAntigravitySelectedModels(provider, selected, rows)
    .map(id => slugEquivalenceKey(routedSlug(provider, id))));
  return keys.has(slugEquivalenceKey(routedSlug(provider, row.id))) ? "enabled" : "not-selected";
}

export async function handleModelRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  // A handler persists the exact config object passed in. Production defaults to
  // the real store; tests that pass an in-memory fixture inject a no-op/spy. Do not
  // bypass this seam with a dynamic config import — doing so replaced a user's
  // ~/.opencodex/config.json with the `existing-uuid` test fixture.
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

  if (url.pathname === "/api/model-discovery" || url.pathname === "/api/model-discovery/acknowledge" || url.pathname === "/api/model-discovery/refresh") {
    return handleModelDiscoveryRoutes(ctx);
  }



  // Refresh only this provider and record arrivals through the shared new-model policy.

  if (url.pathname === "/api/aliases" || url.pathname === "/api/default-aliases"
    || /^\/api\/providers\/[^/]+\/(?:alias|alias-template|model-aliases)$/.test(url.pathname)) {
    return handleModelAliasRoutes(ctx);
  }


  // #7705: the opt-in template is stored as text and derived at resolution time; this route only
  // validates, saves and previews it. The preview is the same plan routing uses, bounded.



  if (url.pathname === "/api/catalog" && req.method === "GET") {
    // Shared with GET|HEAD /v1/catalog (#809) so both planes emit identical bytes.
    const { serializePersistedCatalog, persistedCodexVersion } = await import("../catalog-download");
    const serialized = await serializePersistedCatalog(config);
    // No size ceiling here on purpose: this route's behavior predates the shared serializer
    // and a 2,000-model catalog (~92 MB, within the supported bound) must keep working.
    if (serialized.body === null) return jsonResponse({ error: "catalog not found" }, 404, req, config);
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...corsHeaders(req, config),
    };
    if (serialized.etag) headers.ETag = serialized.etag;
    const version = await persistedCodexVersion();
    if (version) headers["x-opencodex-codex-version"] = version;
    return new Response(serialized.body, { status: 200, headers });
  }

  if (url.pathname === "/api/models" && req.method === "GET") {
    triggerPriceCatalogRefresh();
    // A passive read (a Remote Link Child, #9865) projects the configured roster without discovery.
    const roster = isPassiveRead() ? { models: configuredProviderRoster(config) } : {};
    return jsonResponse(await listManagementModelRows(config, { allowSuperseded: true, ...roster }));
  }

  if (url.pathname === "/api/pricing/refresh"
    || /^\/api\/providers\/[^/]+\/(?:model-costs|price-multiplier)$/.test(url.pathname)) {
    return handleModelPricingRoutes(ctx);
  }



  if (/^\/api\/providers\/[^/]+\/model-display-names$/.test(url.pathname)) {
    return handleModelDisplayNameRoutes(ctx);
  }

  
  if (url.pathname === "/api/client-config" && req.method === "GET") {
    return handleClientConfigRoute(ctx);
  }

  // Enable/disable models: which routed models Codex sees. PUT hides them from the catalog +
  // /v1/models and invalidates Codex's 5-min models cache so it applies on the next turn.
  if (url.pathname === "/api/disabled-models" && req.method === "PUT") {
    let body: { models?: unknown };
    try { body = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    const disabled = Array.isArray(body.models) ? body.models.filter((m): m is string => typeof m === "string") : [];
    config.disabledModels = disabled;
    persistConfig(config);
    return jsonResponse({ ok: true, disabled, ...await convergeVisibleCatalogs() });
  }

  if (url.pathname === "/api/model-visibility" && req.method === "PUT") {
    return handleModelVisibilityRoutes(ctx);
  }

  if (url.pathname === "/api/custom-models" || url.pathname.startsWith("/api/custom-models/")) {
    return handleCustomModelRoutes(ctx);
  }


  if (url.pathname === "/api/model-settings" && req.method === "PUT") {
    return handleModelSettingsRoute(ctx);
  }







  // Per-provider catalog allowlist (issue #52): when a provider has a non-empty selectedModels list,
  // only those ids ship to Codex's catalog / /v1/models. GET returns the CURRENT selection plus the
  // FULL available set per provider (unfiltered — the picker needs everything to choose from).
  if (url.pathname === "/api/selected-models" || url.pathname === "/api/model-presets") {
    return handleModelSelectionRoutes(ctx);
  }
  return null;
}

/**
 * Provider model costs, price multipliers, and pricing refresh.
 */
import { hasOwnProvider, providerModelCostsConfigError, sanitizeModelCostsForDisplay, saveConfigPreservingClaudeCode } from "../../config";
import { redactSecretString } from "../../lib/redact";
import { withModelCostRowReplacement, withPriceMultiplierReplacement } from "../../config/live-reconcile";
import { isValidModelDiscoveryModelId } from "../../providers/model-discovery-limits";
import { ConfigWritePublishedError } from "../../config/persist-unlocked";
import { priceMultiplierConfigError } from "../../config/schema/leaf-validators";
import { refreshPriceCatalogs } from "../../usage/price-catalog";
import type { ProviderCostOverlay } from "../../types";
import { jsonResponse } from "../auth-cors";
import { isPlainRecord } from "./shared";
import type { ManagementContext } from "./context";
import { readManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";

export async function handleModelPricingRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  const persistConfig = deps.saveConfigPreservingClaudeCode ?? saveConfigPreservingClaudeCode;
  const modelCostsMatch = url.pathname.match(/^\/api\/providers\/([^/]+)\/model-costs$/);
  if (modelCostsMatch && (req.method === "GET" || req.method === "PUT")) {
    let name: string;
    try { name = decodeURIComponent(modelCostsMatch[1]!); } catch { return jsonResponse({ error: "invalid provider encoding" }, 400); }
    if (!hasOwnProvider(config.providers, name)) {
      return jsonResponse({ error: "provider not found" }, 404, req, config);
    }
    if (req.method === "GET") {
      const provider = config.providers[name]!;
      return jsonResponse({
        provider: name,
        modelCosts: sanitizeModelCostsForDisplay(provider.modelCosts) ?? {},
        ...(provider.priceMultiplier !== undefined ? { priceMultiplier: provider.priceMultiplier } : {}),
      }, 200, req, config);
    }
    let body: unknown;
    try { body = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    if (!isPlainRecord(body) || !isValidModelDiscoveryModelId(body.modelId)
      || !Object.hasOwn(body, "cost")
      || Object.keys(body).some(key => key !== "modelId" && key !== "cost")) {
      return jsonResponse({ error: "only a valid modelId and cost object or null are allowed" }, 400, req, config);
    }
    const modelId = body.modelId;
    if (redactSecretString(modelId) !== modelId) {
      return jsonResponse({ error: "modelId cannot be displayed safely" }, 400, req, config);
    }
    const submitted = { [modelId]: body.cost };
    const validationError = body.cost === null ? null : providerModelCostsConfigError(submitted);
    if (validationError) return jsonResponse({ error: validationError }, 400, req, config);
    // Copy validated rates and policy; never echo a secret-shaped model key that the
    // shared display boundary suppresses. Model IDs remain exact, including slashes.
    const cost = body.cost === null ? null : sanitizeModelCostsForDisplay(submitted)?.[modelId];
    if (cost === undefined) return jsonResponse({ error: "modelId cannot be displayed safely" }, 400, req, config);

    // Body parsing yields: a concurrent provider PATCH can replace the row or remove it.
    // Resolve ownership again and keep the merge/save synchronous on the current row.
    if (!hasOwnProvider(config.providers, name)) {
      return jsonResponse({ error: "provider not found" }, 404, req, config);
    }
    const provider = config.providers[name]!;
    const hadModelCosts = Object.hasOwn(provider, "modelCosts");
    const previousModelCosts = provider.modelCosts;
    const nextModelCosts = Object.assign(
      Object.create(null) as Record<string, ProviderCostOverlay>,
      structuredClone(previousModelCosts ?? {}),
    );
    if (cost === null) delete nextModelCosts[modelId];
    else nextModelCosts[modelId] = structuredClone(cost);
    const mergedError = providerModelCostsConfigError(nextModelCosts);
    if (mergedError) return jsonResponse({ error: mergedError }, 400, req, config);
    // Keep even an empty map until persistence reconciles individual model keys.
    // Deleting the property would also delete prices another writer added on disk.
    provider.modelCosts = nextModelCosts;
    try {
      // The persistence owner refreshes usage overlays after its atomic write.
      // Price-only edits do not change routing or require catalog convergence.
      withModelCostRowReplacement(config, name, modelId, cost, () => persistConfig(config));
    } catch (error) {
      // A published write is durable even if bookkeeping failed: recovery GET
      // must not serve old prices or let a later save undo the committed policy.
      if (!(error instanceof ConfigWritePublishedError)) {
        if (hadModelCosts) provider.modelCosts = previousModelCosts;
        else delete provider.modelCosts;
      }
      throw error;
    }
    return jsonResponse({ ok: true, provider: name, modelId, cost }, 200, req, config);
  }

  const priceMultiplierMatch = url.pathname.match(/^\/api\/providers\/([^/]+)\/price-multiplier$/);
  if (priceMultiplierMatch && req.method === "PUT") {
    let name: string;
    try { name = decodeURIComponent(priceMultiplierMatch[1]!); } catch { return jsonResponse({ error: "invalid provider encoding" }, 400); }
    if (!hasOwnProvider(config.providers, name)) return jsonResponse({ error: "provider not found" }, 404, req, config);
    let body: unknown;
    try { body = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    if (!isPlainRecord(body) || !Object.hasOwn(body, "multiplier") || Object.keys(body).some(key => key !== "multiplier")) {
      return jsonResponse({ error: "only multiplier (number or null) is allowed" }, 400, req, config);
    }
    const multiplier = body.multiplier;
    const validationError = multiplier === null ? null : priceMultiplierConfigError(multiplier ?? "invalid", "multiplier");
    if (validationError) return jsonResponse({ error: validationError }, 400, req, config);
    if (!hasOwnProvider(config.providers, name)) return jsonResponse({ error: "provider not found" }, 404, req, config);
    const provider = config.providers[name]!;
    const hadMultiplier = Object.hasOwn(provider, "priceMultiplier");
    const previous = provider.priceMultiplier;
    // Sparse: null deletes the key, so an unset multiplier never appears in config.json.
    if (multiplier === null) delete provider.priceMultiplier;
    else provider.priceMultiplier = multiplier as number;
    try {
      // Applied again after reconciliation, so a disk edit of the same field cannot override it.
      withPriceMultiplierReplacement(config, name, multiplier as number | null, () => persistConfig(config));
    } catch (error) {
      if (!(error instanceof ConfigWritePublishedError)) {
        if (hadMultiplier) provider.priceMultiplier = previous;
        else delete provider.priceMultiplier;
      }
      throw error;
    }
    return jsonResponse({ ok: true, provider: name, multiplier: multiplier as number | null }, 200, req, config);
  }

  if (url.pathname === "/api/pricing/refresh" && req.method === "POST") {
    // Forced full refresh of both public price lists; clears miss cooldowns. Per-source status
    // carries a short error code and never a response body.
    return jsonResponse({ ok: true, sources: await refreshPriceCatalogs({ force: true }) }, 200, req, config);
  }
  return null;
}

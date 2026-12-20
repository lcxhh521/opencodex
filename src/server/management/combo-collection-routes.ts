/**
 * GET and DELETE /api/combos. PUT stays in combo-put-route.ts.
 */
import { ConfigWritePublishedError } from "../../config/persist-unlocked";
import { deleteConfigTopLevelKey, saveConfigPreservingClaudeCode } from "../../config";
import { notifyLiveConfigObservers, reconcileLiveStateStores } from "../../lib/state-store-registrations";
import { jsonResponse } from "../auth-cors";
import type { ManagementContext } from "./context";
import { comboRevision, sparseComboConfig } from "./combo-routes";
import { normalizeDecisionModelSelector } from "./decision-model-validation";
import { resolveComboId } from "../../combos/types";

export async function handleComboGetRoute(ctx: ManagementContext): Promise<Response> {
  const { req, url, config } = ctx;
    const selectors = url.searchParams.getAll("fallbackTarget");
    if (selectors.length) {
      if (selectors.length > 64 || selectors.some(selector => selector.length > 512)) {
        return jsonResponse({ error: "Too many or oversized fallback targets" }, 400);
      }
      const { routeConcreteModel } = await import("../../router");
      const { comboTargetRequiresConsent } = await import("../responses/combo-admission-snapshot");
      const routes = Object.fromEntries([...new Set(selectors)].map(selector => {
        const slash = selector.indexOf("/");
        const provider = selector.slice(0, slash);
        const model = selector.slice(slash + 1);
        if (slash < 1 || !model || !Object.hasOwn(config.providers, provider) || config.providers[provider]?.disabled) return [selector, null];
        try {
          const route = routeConcreteModel(config, selector);
          return [selector, {
            provider: route.providerName, model: route.modelId,
            requiresConsent: comboTargetRequiresConsent(config, { provider, model }, true, route),
          }];
        } catch {
          return [selector, null];
        }
      }));
      return jsonResponse({ routes });
    }
    const { comboPublicModelId, getCombo, listComboIds } = await import("../../combos");
    const { configuredComboProviderBilling } = await import("../../combos/billing");
    return jsonResponse({
      combos: listComboIds(config).map(id => {
        const combo = getCombo(config, id)!;
        return {
          id,
          model: comboPublicModelId(id, combo),
          ...sparseComboConfig(combo),
          revision: comboRevision(config.combos![id]!),
        };
      }),
      // The dashboard labels targets with the billing class the quota-only dispatcher applies.
      providerBilling: Object.fromEntries(Object.entries(config.providers)
        .map(([name, provider]) => [name, configuredComboProviderBilling({ ...provider, name })])),
    });
}

export async function handleComboDeleteRoute(ctx: ManagementContext): Promise<Response> {
  const { config, url, convergeCodexCatalog } = ctx;
    const id = url.searchParams.get("id")?.trim();
    if (!id) return jsonResponse({ error: "id query param is required" }, 400);
    if (!Object.hasOwn(config.combos ?? {}, id)) {
      return jsonResponse({ error: "unknown combo" }, 404);
    }
    const dependents = Object.entries(config.combos ?? {}).filter(([otherId, combo]) =>
      otherId !== id && typeof combo.decisionModel === "string"
      && resolveComboId(config, normalizeDecisionModelSelector(config, combo.decisionModel.trim())) === id,
    ).map(([otherId]) => otherId);
    if (dependents.length) {
      return jsonResponse({ error: `combo "${id}" is referenced by decisionModel in combos: ${dependents.join(", ")}`,
        code: "combo_has_dependent_combos", combos: dependents }, 409);
    }
    const { clearComboSelectionState, clearComboTargetCooldowns } = await import("../../combos");
    delete config.combos![id];
    if (Object.keys(config.combos!).length === 0) deleteConfigTopLevelKey(config, "combos");
    try {
      saveConfigPreservingClaudeCode(config);
    } catch (error) {
      if (error instanceof ConfigWritePublishedError) notifyLiveConfigObservers(config);
      throw error;
    }
    reconcileLiveStateStores();
    clearComboSelectionState(id);
    clearComboTargetCooldowns(id);
    const catalogRefresh = await convergeCodexCatalog();
    return jsonResponse({ success: true, id, catalogRefresh });
}

/**
 * Atomic model visibility writes.
 */
import { accountBoundNativeOpenAiSlugsBySelector, configuredNativeAliasSlugs, disabledNativeSlugs, nativeModelRows, shouldIncludeAccountBoundNativeOpenAi } from "../../codex/catalog";
import { NATIVE_OPENAI_MODELS } from "../../codex/catalog/native-models";
import { hasOwnProvider, isValidProviderName, saveConfigPreservingClaudeCode } from "../../config";
import { routedSlug, slugEquals } from "../../providers/slug-codec";
import { COMBO_NAMESPACE, comboDisabledModelSelectors, comboModelId, preservesPhysicalComboProvider } from "../../combos";
import { jsonResponse } from "../auth-cors";
import { isPlainRecord } from "./shared";
import { managementInferencePort } from "./context";
import type { ManagementContext } from "./context";
import { loadExportModels } from "./model-rows";
import { initialModelSelectionPending } from "../../providers/initial-model-selection";
import { readManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";

export async function handleModelVisibilityRoutes(ctx: ManagementContext): Promise<Response | null> {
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

    // One user-facing visibility switch spans two persisted filters: a provider allowlist and the
    // shared blocklist. Keep the update atomic so an interrupted request cannot expose a half-applied
    // state. Native rows only use the blocklist; routed/custom rows also join a non-empty allowlist.
    if (url.pathname === "/api/model-visibility" && req.method === "PUT") {
      let parsedBody: unknown;
      try { parsedBody = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
      if (!isPlainRecord(parsedBody)) return jsonResponse({ error: "invalid model visibility request" }, 400);
      const body = parsedBody;
      const scope = body.scope === "models" || body.scope === "provider" ? body.scope : null;
      const provider = typeof body.provider === "string" ? body.provider.trim() : "";
      if (!scope || !provider || !isValidProviderName(provider) || typeof body.enabled !== "boolean" || !Array.isArray(body.targets)) {
        return jsonResponse({ error: "invalid model visibility request" }, 400);
      }

      const providerConfig = hasOwnProvider(config.providers, provider) ? config.providers[provider] : undefined;
      if (initialModelSelectionPending(providerConfig)) {
        return jsonResponse({ error: "Initial model discovery is pending. Refresh the model list and retry.", code: "initial_model_selection_pending" }, 409);
      }
      const isVirtualComboNamespace = provider === COMBO_NAMESPACE && !preservesPhysicalComboProvider(config);
      if (!providerConfig && provider !== "openai" && !isVirtualComboNamespace) {
        return jsonResponse({ error: "unknown model visibility provider" }, 400);
      }
      const accountNativeQualified = shouldIncludeAccountBoundNativeOpenAi(config)
        ? [...accountBoundNativeOpenAiSlugsBySelector(config).entries()].flatMap(([selector, slugs]) =>
          slugs.filter(slug => !nativeModelRows(config).some(row => row.slug === slug)).map(slug => `${selector}/${slug}`))
        : [];
      const supportedNative = new Set([
        ...nativeModelRows(config).map(row => row.slug),
        ...accountNativeQualified,
        // A model suppressed by an unconfirmed entitlement roster is absent from
        // nativeModelRows, so validating against those rows alone rejected a model this build
        // knows perfectly well and left the operator with no way to clear its disable key
        // (#2886). Accepting the target says "this build knows this model", not "this account
        // may use it" — visibility only writes disabledModels and routing stays gated.
        ...NATIVE_OPENAI_MODELS,
      ]);
      const targets: Array<{ id: string; native: boolean }> = [];
      const seen = new Set<string>();
      for (const value of body.targets) {
        if (!isPlainRecord(value) || typeof value.id !== "string" || (value.native !== undefined && typeof value.native !== "boolean")) {
          return jsonResponse({ error: "invalid model visibility target" }, 400);
        }
        const id = value.id.trim();
        const native = value.native === true;
        const configuredOpenAiCustom = provider === "openai" && !native && providerConfig
          && (config.customModels ?? []).some(model => model.provider === provider && model.modelId === id);
        if (!id || (native && (provider !== "openai" || !supportedNative.has(id)))
          || (provider === "openai" && !native && !configuredOpenAiCustom)) {
          return jsonResponse({ error: "invalid model visibility target" }, 400);
        }
        const key = `${native ? "native" : "routed"}:${id}`;
        if (!seen.has(key)) {
          seen.add(key);
          targets.push({ id, native });
        }
      }
      if (targets.length === 0) return jsonResponse({ error: "model visibility targets required" }, 400);

      const knownComboSelectors = new Set(
        Object.entries(config.combos ?? {}).flatMap(([id, combo]) => (
          comboDisabledModelSelectors(id, combo)
        )),
      );
      const targetComboSelectors = new Map<string, Set<string>>();
      if (isVirtualComboNamespace) {
        for (const target of targets) {
          const combo = config.combos && Object.hasOwn(config.combos, target.id) ? config.combos[target.id] : undefined;
          if (!combo) return jsonResponse({ error: "invalid model visibility target" }, 400);
          targetComboSelectors.set(target.id, new Set(comboDisabledModelSelectors(target.id, combo)));
        }
      }
      const matchesTarget = (stored: string, target: { id: string; native: boolean }) => target.native
        ? stored === target.id
        : isVirtualComboNamespace
          ? targetComboSelectors.get(target.id)!.has(stored)
          : slugEquals(stored, provider, target.id);

      let disabled = [...new Set(config.disabledModels ?? [])];
      if (body.enabled) {
        if (scope === "provider") {
          if (providerConfig && !isVirtualComboNamespace) delete providerConfig.selectedModels;
          if (isVirtualComboNamespace) {
            disabled = disabled.filter(stored => !knownComboSelectors.has(stored));
          } else {
            const nativeIds = provider === "openai"
              ? disabledNativeSlugs({ disabledModels: disabled })
              : new Set<string>();
            const accountNativeIds = provider === "openai" ? new Set(accountNativeQualified) : new Set<string>();
            const nativeAliasSlugs = provider === "openai"
              ? configuredNativeAliasSlugs(config)
              : new Set<string>();
            disabled = disabled.filter(stored => (
              knownComboSelectors.has(stored)
              || nativeAliasSlugs.has(stored)
              || (!stored.startsWith(`${provider}/`) && !nativeIds.has(stored) && !accountNativeIds.has(stored))
            ));
          }
        } else {
          if (!isVirtualComboNamespace && providerConfig?.selectedModels && providerConfig.selectedModels.length > 0) {
            const additions = targets.filter(target => !target.native).map(target => target.id);
            providerConfig.selectedModels = [...new Set([...providerConfig.selectedModels, ...additions])];
          }
          disabled = disabled.filter(stored => !targets.some(target => matchesTarget(stored, target)));
          const arrivals = config.modelDiscovery?.recentArrivals?.[provider];
          if (arrivals) config.modelDiscovery!.recentArrivals![provider] = arrivals.filter(row => (
            !targets.some(target => !target.native && target.id === row.id)
          ));
        }
      } else {
        for (const target of targets) {
          const canonical = target.native
            ? target.id
            : isVirtualComboNamespace
              ? comboModelId(target.id)
              : routedSlug(provider, target.id);
          const alreadyDisabled = disabled.some(stored => matchesTarget(stored, target));
          if (!alreadyDisabled) disabled.push(canonical);
        }
      }

      config.disabledModels = disabled;
      persistConfig(config);
      return jsonResponse({ ok: true, scope, provider, enabled: body.enabled, disabled, ...await convergeVisibleCatalogs() });
    }
  return null;
}

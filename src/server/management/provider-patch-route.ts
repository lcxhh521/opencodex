/**
 * PATCH /api/providers. Provider routes keep the list, replace, and delete.
 */
import { providerHasStoredApiKey } from "../../providers/api-keys";
import { isDeepStrictEqual } from "node:util";
import { hasOwnProvider, isValidProviderName, saveConfigPreservingClaudeCode, validateConfigCandidate, withConfigMutationLockSync } from "../../config";
import { commitProviderPatch } from "./provider-patch-transaction";
import { applyProviderPatchFields } from "./provider-patch-fields";
import { providerDestinationResolvedError } from "../../lib/destination-policy";
import { reconcileLiveStateStores } from "../../lib/state-store-registrations";
import { shadowInterceptProviderDependency } from "./shadow-call-validation";
import { providerConfigSeed } from "../../providers/derive";
import { clearProviderQuotaCache } from "../../providers/quota";
import { clearPassiveKeyLimits, passiveProviderOwnership } from "../../providers/passive-key-observation";
import { CODEX_FORWARD_BASE_URL, isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import { clearThreadAccountMap } from "../../codex/routing";
import { primeCodexPoolQuotas } from "../../codex/auth-api";
import { getProviderRegistryEntry } from "../../providers/registry";
import type { OcxConfig, OcxProviderConfig } from "../../types";
import { jsonResponse, providerManagementConfigError } from "../auth-cors";
import { providerCatalogCapabilityConfigError } from "./provider-capability-config";
import { providerEmptyToolOutputConfigError } from "../../config/provider-validation";
import { xaiResponsesOptInState } from "../../providers/xai-responses-opt-in";
import { isPlainRecord, stripRegistryOnlyStaticHeaders } from "./shared";
import { readManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";
import { PROVIDER_ALIAS_OVERLAY_FIELDS, providerTransportValidationCandidate } from "./provider-alias-overlays";
import type { ManagementContext } from "./context";

/** Validate the canonical OpenAI soft-budget overlay against a fresh registry seed. */
function canonicalOpenAiBudgetPatchError(
  provider: OcxProviderConfig,
  rawBody: Record<string, unknown>,
  keys: string[],
  config: OcxConfig,
): string | null {
  if (!isCanonicalOpenAiForwardProvider(provider)) {
    return "provider openai must be the canonical built-in provider";
  }
  const entry = getProviderRegistryEntry("openai");
  if (!entry) return "provider openai registry seed is unavailable";
  const seed = providerConfigSeed(entry);
  if (provider.codexAccountMode !== undefined) seed.codexAccountMode = provider.codexAccountMode;
  if (provider.modelAutoCompactTokenLimits !== undefined) {
    seed.modelAutoCompactTokenLimits = { ...provider.modelAutoCompactTokenLimits };
  }
  const applied = applyProviderPatchFields("openai", seed, rawBody, keys, config);
  if ("error" in applied) return applied.error;
  return providerManagementConfigError("openai", applied.next)
    ?? providerEmptyToolOutputConfigError("openai", applied.next);
}

export async function handleProviderPatchRoute(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  if (url.pathname === "/api/providers" && req.method === "PATCH") {
    const name = url.searchParams.get("name")?.trim();
    if (!name || !isValidProviderName(name) || !hasOwnProvider(config.providers, name)) return jsonResponse({ error: "unknown provider" }, 404);
    let rawBody: unknown;
    try { rawBody = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    if (!isPlainRecord(rawBody)) return jsonResponse({ error: "provider patch body must be a plain object" }, 400);
    const keys = Object.keys(rawBody);
    const aliasField = PROVIDER_ALIAS_OVERLAY_FIELDS.find(field => Object.hasOwn(rawBody, field));
    if (aliasField) return jsonResponse({ error: `${aliasField} is managed by the dedicated alias API` }, 400);
    const hasMode = Object.hasOwn(rawBody, "codexAccountMode");
    const hasSetDefault = Object.hasOwn(rawBody, "setDefault");
    const canonicalBudgetOnly = name === "openai"
      && keys.length === 1
      && keys[0] === "modelAutoCompactTokenLimits";

    // codexAccountMode keeps its dedicated side-effect path (quota cache clear, thread map
    // clear, pool prime) and is mutually exclusive with every other patch field.
    if (hasMode) {
      if (keys.length !== 1) {
        return jsonResponse({ error: "codexAccountMode cannot be combined with other patch fields" }, 400);
      }
      if (name !== "openai") return jsonResponse({ error: "codexAccountMode is valid only for provider openai" }, 400);
      const mode = rawBody.codexAccountMode;
      if (mode !== "pool" && mode !== "direct") {
        return jsonResponse({ error: "codexAccountMode must be pool or direct" }, 400);
      }
      const provider = config.providers.openai;
      if (!provider || !isCanonicalOpenAiForwardProvider(provider)) {
        return jsonResponse({ error: "provider openai must be the canonical built-in provider" }, 400);
      }
      commitProviderPatch(config, () => {
        config.providers.openai = { ...provider, codexAccountMode: mode };
      }, deps.saveConfigPreservingClaudeCode ?? saveConfigPreservingClaudeCode);
      reconcileLiveStateStores();
      (deps.clearProviderQuotaCache ?? clearProviderQuotaCache)();
      (deps.clearThreadAccountMap ?? clearThreadAccountMap)();
      if (mode === "pool") {
        try {
          const prime = deps.primeCodexPoolQuotas ?? primeCodexPoolQuotas;
          void Promise.resolve(prime(config, "mode-change")).catch(() => undefined);
        } catch {
          // Quota priming is best-effort; the persisted live mode is already authoritative.
        }
      }
      return jsonResponse({ success: true, name: "openai", codexAccountMode: mode });
    }

    // Default-provider changes must be a deliberate, standalone action. This keeps
    // routing changes out of ordinary provider edits and lets the dashboard expose a
    // simple "Set as default" control without round-tripping the full config.
    if (hasSetDefault) {
      if (keys.length !== 1 || rawBody.setDefault !== true) {
        return jsonResponse({ error: "setDefault must be true and cannot be combined with other patch fields" }, 400);
      }
      if (config.providers[name]!.disabled) {
        return jsonResponse({ error: "cannot set a disabled provider as default", code: "default_provider_disabled" }, 400);
      }
      commitProviderPatch(config, () => {
        config.defaultProvider = name;
      }, deps.saveConfigPreservingClaudeCode ?? saveConfigPreservingClaudeCode);
      reconcileLiveStateStores();
      return jsonResponse({ success: true, name, defaultProvider: name });
    }

    // Field-mask editor: apply recognized fields onto a copy, then validate the MERGED
    // provider (canonical-seed guard covers openai; local-guard covers registry key providers).
    // API keys are never writable here — the api-keys endpoints own pool-integrated key writes.
    if (Object.hasOwn(rawBody, "apiKey")) {
      return jsonResponse({ error: "apiKey cannot be patched here; use the provider API-key endpoints" }, 400);
    }
    // The canonical OpenAI row rejects these fields outright on create. A PATCH that only clears
    // or restates them would otherwise slip past the merged-row guard and answer 200, which reads
    // as acceptance for a field the provider does not support.
    if (name === "openai" && (Object.hasOwn(rawBody, "autoReviewModel") || Object.hasOwn(rawBody, "autoReviewModelOverrides"))) {
      return jsonResponse({ error: "provider openai must not include autoReviewModel or autoReviewModelOverrides" }, 400);
    }
    const applied = applyProviderPatchFields(name, config.providers[name]!, rawBody, keys, config);
    if ("error" in applied) return jsonResponse({ error: applied.error }, 400);
    const next = applied.next;

    const pacingOnly = keys.every(key => key === "requestPacing");
    // A combo naming this row as its decisionProvider is only as valid as the row: an adapter
    // or baseUrl edit could fail the combo's load-time checks and get it salvaged away on the
    // next reload. Disabling the row stays allowed (not editorTouched; runtime fails open).
    const decisionDependent = () => Object.values(config.combos ?? {})
      .some(combo => (typeof combo.decisionProvider === "string" && combo.decisionProvider.trim() === name)
        || (typeof combo.decisionModel === "string" && combo.decisionModel.trim().startsWith(`${name}/`)));
    const { decisionModelProviderPatchError } = await import("./decision-model-validation");
    const decisionModelError = applied.editorTouched ? decisionModelProviderPatchError(config, name, next) : null;
    if (decisionModelError) return jsonResponse({ error: decisionModelError }, 400);
    if (applied.editorTouched && !pacingOnly) {
      const providerError = canonicalBudgetOnly
        ? canonicalOpenAiBudgetPatchError(next, rawBody, keys, config)
        : providerManagementConfigError(
            name,
            providerTransportValidationCandidate(next as unknown as Record<string, unknown>),
            // PATCH merges the mask onto the persisted row, which legitimately carries
            // stored operator overlays (selectedModels, disabled, …); only the canonical
            // transport/auth keys need to match the seed.
            { allowOperatorOverlays: true },
          )
          ?? providerEmptyToolOutputConfigError(name, next);
      if (providerError) return jsonResponse({ error: providerError }, 400);
      if (!canonicalBudgetOnly) {
        const catalogCapabilityError = providerCatalogCapabilityConfigError(name, next);
        if (catalogCapabilityError) return jsonResponse({ error: catalogCapabilityError }, 400);
        // Same DNS gate as POST and re-enable: the canonical built-in OpenAI forward
        // provider may resolve through Clash/Mihomo fake-IP DNS (198.18.0.0/15), so the
        // ordinary PATCH must not reject the very same destination the provider was
        // created with. Loopback, RFC1918, metadata, and mixed dangerous answers still
        // fail closed; nothing else gains the exception.
        const allowBenchmarkAddresses = name === "openai" && isCanonicalOpenAiForwardProvider(next);
        const resolvedError = await providerDestinationResolvedError(name, next, { allowBenchmarkAddresses });
        if (resolvedError) return jsonResponse({ error: resolvedError }, 400);
      }
      if (decisionDependent()) {
        const validation = validateConfigCandidate({ ...config, providers: { ...config.providers, [name]: next } });
        if (!validation.ok) return jsonResponse({ error: validation.error }, 400);
      }
    } else if (applied.enablingOpenAi) {
      // Same DNS gate as POST: Clash fake-IP only. Never honor a persisted
      // allowPrivateNetwork on this path — it must not bypass the built-in guard.
      const resolvedError = await providerDestinationResolvedError(
        "openai",
        { baseUrl: CODEX_FORWARD_BASE_URL },
        { allowBenchmarkAddresses: true },
      );
      if (resolvedError) return jsonResponse({ error: resolvedError }, 400);
    }

    // The live config is shared and the destination probe above is awaited. Re-apply the
    // mask onto the newest provider under the mutation lock right before saving, so two
    // concurrent PATCHes updating different fields/headers both survive instead of the
    // later save clobbering the earlier snapshot.
    // Read before the save: once the provider is disabled the target no longer resolves (#5618).
    const shadowDependency = rawBody.disabled === true && config.providers[name]!.disabled !== true
      ? shadowInterceptProviderDependency(config, name)
      : null;
    let replayError: string | undefined;
    withConfigMutationLockSync(() => {
      const replay = applyProviderPatchFields(name, config.providers[name]!, rawBody, keys, config);
      if ("error" in replay) {
        replayError = replay.error;
        return;
      }
      if (replay.editorTouched && !pacingOnly) {
        const syncError = canonicalBudgetOnly
          ? canonicalOpenAiBudgetPatchError(replay.next, rawBody, keys, config)
          : providerManagementConfigError(
              name,
              providerTransportValidationCandidate(replay.next as unknown as Record<string, unknown>),
              { allowOperatorOverlays: true },
            )
            ?? providerEmptyToolOutputConfigError(name, replay.next);
        if (syncError) {
          replayError = syncError;
          return;
        }
        if (!canonicalBudgetOnly) {
          const catalogCapabilityError = providerCatalogCapabilityConfigError(name, replay.next);
          if (catalogCapabilityError) {
            replayError = catalogCapabilityError;
            return;
          }
        }
      } else if (replay.enablingOpenAi && !isCanonicalOpenAiForwardProvider(replay.next)) {
        replayError = "provider openai must be the canonical built-in provider";
        return;
      }
      // A PATCH that managed headers owns the resulting block: the clear path restores
      // registry static headers, so exact-match stripping must not erase them again.
      const candidate = replay.headersTouched ? replay.next : stripRegistryOnlyStaticHeaders(name, replay.next);
      const decisionModelError = replay.editorTouched ? decisionModelProviderPatchError(config, name, candidate) : null;
      if (decisionModelError) { replayError = decisionModelError; return; }
      const pinsTouched = Object.hasOwn(rawBody, "pinnedReasoningEffort") || Object.hasOwn(rawBody, "modelPinnedReasoningEfforts");
      if (pinsTouched || (replay.editorTouched && !pacingOnly && decisionDependent())) {
        const validation = validateConfigCandidate({ ...config, providers: { ...config.providers, [name]: candidate } });
        if (!validation.ok) { replayError = validation.error; return; }
      }
      const previousOwnership = passiveProviderOwnership(config.providers[name]);
      try {
        commitProviderPatch(config, () => {
          config.providers[name] = candidate;
        }, deps.saveConfigPreservingClaudeCode ?? saveConfigPreservingClaudeCode);
      } finally {
        // Persistence may rebase the row or publish before throwing. Compare the resulting
        // live owner under the lock, after rollback when the save did not publish.
        if (!isDeepStrictEqual(previousOwnership, passiveProviderOwnership(config.providers[name]))) {
          clearPassiveKeyLimits(name);
        }
      }
    });
    if (replayError !== undefined) return jsonResponse({ error: replayError }, 409);
    reconcileLiveStateStores();
    if (applied.editorTouched && !pacingOnly) {
      const { clearModelCache } = await import("../../codex/model-cache");
      clearModelCache(name);
    }
    const catalogRefresh = pacingOnly ? null : await convergeCodexCatalog();
    return jsonResponse({
      success: true,
      name,
      disabled: config.providers[name]!.disabled === true,
      hasApiKey: providerHasStoredApiKey(config.providers[name]!),
      ...(shadowDependency ? { dependentShadowIntercept: shadowDependency } : {}),
      ...(name === "xai"
        ? { xaiResponsesOptInState: xaiResponsesOptInState(config.providers[name]!) }
        : {}),
      catalogRefresh,
    });
  }
  return null;
}

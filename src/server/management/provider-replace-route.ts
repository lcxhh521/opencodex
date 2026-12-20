/**
 * Batch provider replacement, PUT /api/providers.
 */
import { cleanupRemovedGcpCredentials, providerGcpCredentialMarkers } from "../../providers/gcp-credential-cleanup";
import { isDeepStrictEqual } from "node:util";
import { clearGatherRoutedModelsInflight } from "../../codex/catalog/provider-fetch";
import { isValidProviderName, mutatePersistedConfig, readConfigAdmissionSnapshot, validateConfigCandidate } from "../../config";
import { providerDestinationResolvedError } from "../../lib/destination-policy";
import { reconcileLiveStateStores } from "../../lib/state-store-registrations";
import { dropStaleEditorProbeProvenance } from "./provider-overwrite-carry";
import { initializeProviderModelSelection } from "../../providers/initial-model-selection";
import { clearAccountQuotaCache, clearProviderQuotaCache } from "../../providers/quota";
import { clearPassiveKeyLimits } from "../../providers/passive-key-observation";
import { comboDependsOnProviderRoute } from "./decision-model-validation";
import { clearKeyCooldowns, forgetApiKeyRotationCursor } from "../../providers/key-failover";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import { codexAccountNamespaceProviderCollisionError } from "../../codex/account-namespace-match";
import { clearThreadAccountMap } from "../../codex/routing";
import { clearModelCache } from "../../codex/model-cache";
import { providerContextCaps, forgetProviderContextCap } from "../../providers/context-cap";
import type { OcxConfig, OcxProviderConfig } from "../../types";
import { jsonResponse, parseProviderEditorConfigDTO, providerEditorConfigDTO, providerManagementConfigError, type ProviderEditorConfigDTO } from "../auth-cors";
import { providerCatalogCapabilityConfigError } from "./provider-capability-config";
import { providerEmptyToolOutputConfigError } from "../../config/provider-validation";
import { refreshConfigDerivedRegistries } from "../../config/derived-registries";
import { redactSecretString } from "../../lib/redact";
import { dropProviderCustomModels } from "../../providers/provider-id-rewrite";
import { isPlainRecord } from "./shared";
import type { ManagementContext } from "./context";
import { readManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";
import { anthropicInstancePublicationError, mergeProviderEditorRow } from "./provider-instance-ownership";
import { providerTransportValidationCandidate } from "./provider-alias-overlays";

type ProviderEditorCandidateResult =
  | { ok: true; config: OcxConfig; removedProviders: string[] }
  | { ok: false; status: 400 | 409; error: string; code: string };

type ProviderEditorMutationValue = ProviderEditorCandidateResult;

/** Build and validate a complete candidate without mutating the caller's snapshot. */
function providerEditorCandidate(
  persisted: OcxConfig,
  baseline: ProviderEditorConfigDTO,
  next: ProviderEditorConfigDTO,
): ProviderEditorCandidateResult {
  const candidate = structuredClone(persisted);
  const removedProviders = Object.keys(persisted.providers)
    .filter(name => !Object.hasOwn(next.providers, name));

  for (const name of removedProviders) {
    const dependentCombos = Object.entries(persisted.combos ?? {})
      .filter(([, combo]) => comboDependsOnProviderRoute(persisted, combo, name))
      .map(([id]) => id)
      .sort((a, b) => a.localeCompare(b));
    if (dependentCombos.length > 0) {
      return {
        ok: false,
        status: 409,
        error: `cannot delete provider ${JSON.stringify(redactSecretString(name))} while combos depend on it`,
        code: "provider_has_dependent_combos",
      };
    }
  }

  const providers: Record<string, OcxProviderConfig> = Object.create(null);
  for (const [name, publicProvider] of Object.entries(next.providers)) {
    if (!isValidProviderName(name)) {
      return {
        ok: false,
        status: 400,
        error: "provider name must use letters, numbers, dot, underscore, or hyphen and cannot be a reserved object key",
        code: "invalid_provider_name",
      };
    }
    const namespaceCollision = codexAccountNamespaceProviderCollisionError(candidate.codexAccountNamespaces, name);
    if (namespaceCollision) return { ok: false, status: 409, error: namespaceCollision, code: "provider_namespace_conflict" };
    const merged = mergeProviderEditorRow(persisted.providers[name], baseline.providers[name], publicProvider);
    dropStaleEditorProbeProvenance(merged, persisted.providers[name]);
    const markerCollision = anthropicInstancePublicationError(name, merged, persisted.providers[name]);
    if (markerCollision) return { ok: false, status: 409, error: markerCollision, code: "anthropic_instance_collision" };
    const transportCandidate = providerTransportValidationCandidate(merged as unknown as Record<string, unknown>);
    // The editor merges onto the persisted row, so stored operator overlays (selectedModels,
    // disabled, …) ride along in the candidate. They are owned by their own write boundaries;
    // the seed check must only pin the canonical transport/auth keys.
    const providerError = providerManagementConfigError(name, transportCandidate, { allowOperatorOverlays: true })
      ?? providerEmptyToolOutputConfigError(name, transportCandidate)
      ?? providerCatalogCapabilityConfigError(name, transportCandidate);
    if (providerError) return { ok: false, status: 400, error: providerError, code: "invalid_provider" };
    providers[name] = merged;
  }

  const defaultProvider = next.defaultProvider.trim();
  const selectedDefault = providers[defaultProvider];
  if (!selectedDefault) {
    return { ok: false, status: 400, error: "defaultProvider must name a configured provider", code: "invalid_default_provider" };
  }
  if (selectedDefault.disabled === true) {
    return { ok: false, status: 400, error: "defaultProvider cannot be disabled", code: "default_provider_disabled" };
  }

  candidate.defaultProvider = defaultProvider;
  candidate.providers = providers;
  for (const name of removedProviders) {
    dropProviderCustomModels(candidate, name);
    forgetProviderContextCap(candidate, name);
  }
  const validated = validateConfigCandidate(candidate);
  if (!validated.ok) {
    return { ok: false, status: 400, error: validated.error, code: "invalid_provider_editor_config" };
  }
  for (const [name, provider] of Object.entries(candidate.providers)) {
    if (provider.modelPinnedReasoningEfforts !== undefined) {
      provider.modelPinnedReasoningEfforts = validated.config.providers[name]!.modelPinnedReasoningEfforts;
    }
    const normalized = validated.config.providers[name]!;
    if (normalized.autoReviewModel === undefined) delete provider.autoReviewModel;
    else provider.autoReviewModel = normalized.autoReviewModel;
    if (normalized.autoReviewModelOverrides === undefined) delete provider.autoReviewModelOverrides;
    else provider.autoReviewModelOverrides = normalized.autoReviewModelOverrides;
    if (normalized.modelCapabilities === undefined) delete provider.modelCapabilities;
    else provider.modelCapabilities = normalized.modelCapabilities;
  }
  return { ok: true, config: candidate, removedProviders };
}

function adoptProviderEditorCandidate(live: OcxConfig, persisted: OcxConfig): void {
  live.defaultProvider = persisted.defaultProvider;
  for (const name of Object.keys(live.providers)) {
    if (!Object.hasOwn(persisted.providers, name)) delete live.providers[name];
  }
  for (const [name, provider] of Object.entries(persisted.providers)) {
    live.providers[name] = structuredClone(provider);
  }
  if (persisted.customModels === undefined) delete live.customModels;
  else live.customModels = structuredClone(persisted.customModels);
  if (persisted.providerContextCaps === undefined) delete live.providerContextCaps;
  else live.providerContextCaps = structuredClone(persisted.providerContextCaps);
  if (persisted.providerContextCapValues === undefined) delete live.providerContextCapValues;
  else live.providerContextCapValues = structuredClone(persisted.providerContextCapValues);
  if (persisted.disabledModels === undefined) delete live.disabledModels;
  else live.disabledModels = [...persisted.disabledModels];
  if (persisted.modelDiscovery === undefined) delete live.modelDiscovery;
  else live.modelDiscovery = structuredClone(persisted.modelDiscovery);
}

export async function handleProviderReplaceRoute(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog } = ctx;
  if (url.pathname === "/api/providers" && req.method === "PUT") {
    let rawBody: unknown;
    try {
      rawBody = await readManagementJsonBody(req);
    } catch (error) {
      rethrowManagementBodyTooLarge(error);
      return jsonResponse({ error: "invalid JSON body" }, 400);
    }
    if (!isPlainRecord(rawBody)) {
      return jsonResponse({ error: "provider batch body must be a plain object", code: "invalid_provider_editor_body" }, 400);
    }
    const bodyKeys = Object.keys(rawBody);
    if (bodyKeys.length !== 2 || !Object.hasOwn(rawBody, "baseline") || !Object.hasOwn(rawBody, "next")) {
      return jsonResponse({ error: "provider batch body must contain only baseline and next", code: "invalid_provider_editor_body" }, 400);
    }
    const baselineResult = parseProviderEditorConfigDTO(rawBody.baseline);
    if (!baselineResult.ok) return jsonResponse({ error: baselineResult.error, code: baselineResult.code }, 400);
    const nextResult = parseProviderEditorConfigDTO(rawBody.next);
    if (!nextResult.ok) return jsonResponse({ error: nextResult.error, code: nextResult.code }, 400);

    const observed = readConfigAdmissionSnapshot();
    if (observed.kind !== "read" || observed.diagnostics.source !== "file" || observed.diagnostics.error !== null) {
      return jsonResponse({ error: "provider config is unavailable", code: "provider_config_unavailable" }, 409);
    }
    if (!isDeepStrictEqual(providerEditorConfigDTO(observed.diagnostics.config), baselineResult.value)) {
      return jsonResponse({ error: "provider editor baseline is stale", code: "stale_provider_editor_baseline" }, 409);
    }
    const preview = providerEditorCandidate(observed.diagnostics.config, baselineResult.value, nextResult.value);
    if (!preview.ok) return jsonResponse({ error: preview.error, code: preview.code }, preview.status);

    // DNS/SSRF validation happens before the persistence callback. The callback repeats every
    // synchronous check against a fresh snapshot and rejects a changed baseline, so this awaited
    // phase can never authorize a stale provider set.
    for (const [name, provider] of Object.entries(preview.config.providers)) {
      const allowBenchmarkAddresses = name === "openai" && isCanonicalOpenAiForwardProvider(provider);
      const resolvedError = await providerDestinationResolvedError(name, provider, { allowBenchmarkAddresses });
      if (resolvedError) return jsonResponse({ error: resolvedError, code: "invalid_provider_destination" }, 400);
    }

    let removedCredentials: string[] = [];
    const outcome = mutatePersistedConfig<ProviderEditorMutationValue>(persisted => {
      if (!isDeepStrictEqual(providerEditorConfigDTO(persisted), baselineResult.value)) {
        return {
          changed: false,
          value: {
            ok: false,
            status: 409,
            error: "provider editor baseline is stale",
            code: "stale_provider_editor_baseline",
          },
        };
      }
      const candidate = providerEditorCandidate(persisted, baselineResult.value, nextResult.value);
      if (!candidate.ok) return { changed: false, value: candidate };
      const changed = !isDeepStrictEqual(providerEditorConfigDTO(persisted), nextResult.value);
      if (!changed) return { changed: false, value: candidate };

      for (const [name, provider] of Object.entries(candidate.config.providers)) {
        if (!Object.hasOwn(persisted.providers, name)) {
          initializeProviderModelSelection(name, provider, undefined, candidate.config);
        }
      }
      removedCredentials = Object.values(persisted.providers).flatMap(providerGcpCredentialMarkers);
      persisted.defaultProvider = candidate.config.defaultProvider;
      persisted.providers = structuredClone(candidate.config.providers);
      persisted.disabledModels = candidate.config.disabledModels;
      persisted.modelDiscovery = candidate.config.modelDiscovery;
      for (const name of candidate.removedProviders) {
        dropProviderCustomModels(persisted, name);
        forgetProviderContextCap(persisted, name);
      }
      return {
        changed: true,
        value: {
          ok: true,
          config: structuredClone(persisted),
          removedProviders: candidate.removedProviders,
        },
      };
    });
    if (outcome.status === "unavailable") {
      const code = outcome.reason === "conflict" ? "provider_config_conflict" : "provider_config_unavailable";
      return jsonResponse({ error: "provider config changed before it could be saved", code }, 409);
    }
    if (!outcome.value.ok) {
      return jsonResponse({ error: outcome.value.error, code: outcome.value.code }, outcome.value.status);
    }

    cleanupRemovedGcpCredentials(removedCredentials);
    adoptProviderEditorCandidate(config, outcome.value.config);
    clearPassiveKeyLimits();
    reconcileLiveStateStores();
    refreshConfigDerivedRegistries(outcome.value.config);
    clearGatherRoutedModelsInflight();
    (deps.clearProviderQuotaCache ?? clearProviderQuotaCache)();
    clearAccountQuotaCache();
    clearKeyCooldowns();
    // Cursors too, for the same reason the cooldown clear above takes no name: this PUT
    // replaces the whole roster, and a cursor that outlives it still names a real id, so
    // round-robin would resume after the pre-edit position instead of the new roster head.
    forgetApiKeyRotationCursor();
    clearModelCache();
    (deps.clearThreadAccountMap ?? clearThreadAccountMap)();
    const catalogRefresh = await convergeCodexCatalog();
    return jsonResponse({ success: true, catalogRefresh });
  }
  return null;
}

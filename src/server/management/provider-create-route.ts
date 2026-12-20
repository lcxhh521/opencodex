/**
 * POST /api/providers. The provider route module keeps list, patch and delete.
 */
import type { ManagementContext } from "./context";
import {
  PROVIDER_ALIAS_OVERLAY_FIELDS,
  providerAliasOverlayOwnershipError,
  providerTransportValidationCandidate,
  restorePersistedAliasOverlays,
} from "./provider-alias-overlays";
import {
  carryModelCapabilityProbes,
  mergeModelCapabilities,
} from "../../config/provider-validation";
import {
  preserveOmittedLiveProviderFields,
} from "./provider-omitted-fields";
import {
  cleanupRemovedGcpCredentials,
  snapshotProviderGcpCredentialMarkers,
} from "../../providers/gcp-credential-cleanup";
import {
  providerGcpCredentialInputResponse,
} from "./provider-gcp-credential-routes";
import {
  isValidProviderName,
  modelDisplayNamesConfigError,
  normalizeAutoReviewModelOverrides,
  saveConfigPreservingClaudeCode,
  validateConfigCandidate,
  withConfigMutationLockSync,
} from "../../config";
import {
  commitProviderPatch,
} from "./provider-patch-transaction";
import {
  applyProviderPinFields,
} from "./provider-pin-fields";
import {
  providerDestinationResolvedError,
} from "../../lib/destination-policy";
import {
  reconcileLiveStateStores,
} from "../../lib/state-store-registrations";
import {
  enrichProviderFromCatalog,
} from "../../oauth/key-providers";
import {
  carryProviderCompatFields,
  providerCompatFieldConfigError,
  providerOverwriteKeepsDestination,
  sampleProviderOverwrite,
} from "./provider-overwrite-carry";
import {
  initializeProviderModelSelection,
} from "../../providers/initial-model-selection";
import {
  clearPassiveKeyLimits,
} from "../../providers/passive-key-observation";
import {
  isCanonicalOpenAiForwardProvider,
} from "../../providers/openai-tiers";
import {
  codexAccountNamespaceProviderCollisionError,
} from "../../codex/account-namespace-match";
import {
  clearModelCache,
} from "../../codex/model-cache";
import {
  stripCodexRuntimeProviderFields,
} from "../../codex/auth-context";
import {
  OcxProviderConfig,
} from "../../types";
import {
  jsonResponse,
  providerManagementConfigError,
} from "../auth-cors";
import {
  providerCatalogCapabilityConfigError,
} from "./provider-capability-config";
import {
  providerEmptyToolOutputConfigError,
} from "../../config/provider-validation";
import {
  ZAI_PROVIDER_ID,
} from "../../providers/zai-responses-migration";
import {
  isPlainRecord,
  stripRegistryOnlyStaticHeaders,
} from "./shared";
import {
  readManagementJsonBody,
  rethrowManagementBodyTooLarge,
} from "./body";
import {
  anthropicInstancePublicationError,
  preserveAnthropicInstanceMarker,
} from "./provider-instance-ownership";

export async function handleProviderCreateRoute(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  // Provider POST merges directly; existing secrets never round-trip through masked DTOs.
  if (url.pathname === "/api/providers" && req.method === "POST") {
    let body: { name?: unknown; provider?: unknown; setDefault?: boolean };
    try { body = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!isPlainRecord(body.provider)) return jsonResponse({ error: "provider must be a plain object" }, 400);
    const credentialResponse = providerGcpCredentialInputResponse(body.provider);
    if (credentialResponse) return credentialResponse;
    // Reject canonical-row clears before normalization hides their ownership.
    if (name === "openai" && (Object.hasOwn(body.provider, "autoReviewModel") || Object.hasOwn(body.provider, "autoReviewModelOverrides"))) {
      return jsonResponse({ error: "provider openai must not include autoReviewModel or autoReviewModelOverrides" }, 400);
    }
    const existing = config.providers[name];
    const aliasOwnershipError = providerAliasOverlayOwnershipError(body.provider, existing);
    if (aliasOwnershipError) return jsonResponse({ error: aliasOwnershipError }, 400);
    const transportCandidate = providerTransportValidationCandidate(body.provider);
    preserveAnthropicInstanceMarker(name, transportCandidate as unknown as OcxProviderConfig, existing);
    const markerCollision = anthropicInstancePublicationError(name, transportCandidate as unknown as OcxProviderConfig, existing);
    if (markerCollision) return jsonResponse({ error: markerCollision }, 409);
    const pinError = applyProviderPinFields(transportCandidate as unknown as OcxProviderConfig, body.provider, existing);
    if (pinError) return jsonResponse({ error: pinError }, 400);
    const providerError = providerManagementConfigError(name, transportCandidate)
      ?? providerEmptyToolOutputConfigError(name, transportCandidate)
      ?? providerCompatFieldConfigError(body.provider as Record<string, unknown>);
    if (providerError) return jsonResponse({ error: providerError }, 400);
    const rawProvider = body.provider as Record<string, unknown>;
    if (rawProvider.upstreamWebsocket !== undefined && typeof rawProvider.upstreamWebsocket !== "boolean") {
      return jsonResponse({ error: "upstreamWebsocket must be a boolean" }, 400);
    }
    const catalogCapabilityError = providerCatalogCapabilityConfigError(name, transportCandidate);
    if (catalogCapabilityError) return jsonResponse({ error: catalogCapabilityError }, 400);
    const prov = stripCodexRuntimeProviderFields(transportCandidate as unknown as OcxProviderConfig);
    // PATCH already clears on null; POST persisted the body as submitted, so a `null` here
    // reached disk and the next loadConfig() refused it. Canonicalize to absent, which is what
    // "clear" means everywhere else.
    if (prov && prov.upstreamHttpVersion === null) delete prov.upstreamHttpVersion;
    if (!name || !prov?.adapter || !prov?.baseUrl) {
      return jsonResponse({ error: "name, provider.adapter and provider.baseUrl are required" }, 400);
    }
    const displayNamesError = modelDisplayNamesConfigError(prov.modelDisplayNames);
    if (displayNamesError) return jsonResponse({ error: displayNamesError }, 400);
    if (!isValidProviderName(name)) {
      return jsonResponse({ error: "provider name must use letters, numbers, dot, underscore, or hyphen and cannot be a reserved object key" }, 400);
    }
    const namespaceCollision = codexAccountNamespaceProviderCollisionError(config.codexAccountNamespaces, name);
    if (namespaceCollision) {
      return jsonResponse({ error: namespaceCollision }, 409);
    }
    // Hostname destinations additionally get a DNS-resolved SSRF check at write time —
    // the sync check above only classifies literal IPs (review finding, PR #96).
    // Canonical openai still runs the resolver: only Clash fake-IP (198.18.0.0/15)
    // answers are ignored; loopback/RFC1918/metadata/mixed sets still fail.
    const allowBenchmarkAddresses = name === "openai" && isCanonicalOpenAiForwardProvider(prov);
    const resolvedError = await providerDestinationResolvedError(name, prov, { allowBenchmarkAddresses });
    if (resolvedError) return jsonResponse({ error: resolvedError }, 400);
    if (body.setDefault !== undefined && typeof body.setDefault !== "boolean") {
      return jsonResponse({ error: "setDefault must be a boolean" }, 400);
    }
    if (body.setDefault === true && prov.disabled) {
      return jsonResponse({ error: "cannot set a disabled provider as default", code: "default_provider_disabled" }, 400);
    }
    // Catalog providers (e.g. ollama-cloud) carry a models + vision/reasoning classification the GUI
    // doesn't send — merge it in so the sidecars are gated correctly.
    // Sample request ownership BEFORE enrichment. Enrichment fills absent fields from the
    // registry seed, after which "the client omitted this" and "the registry supplied it" are
    // indistinguishable — so a carry-over guard written as `prov.x === undefined` after this
    // call can never fire.
    const submittedContextWindow = Object.hasOwn(prov, "contextWindow");
    const submittedModelContextWindows = Object.hasOwn(prov, "modelContextWindows");
    const submittedModelContextTiers = Object.hasOwn(prov, "modelContextTiers");
    const submittedModelAutoCompactTokenLimits = Object.hasOwn(prov, "modelAutoCompactTokenLimits");
    const submittedModelDisplayNames = Object.hasOwn(prov, "modelDisplayNames");
    const submittedRequestPacing = Object.hasOwn(prov, "requestPacing");
    const submittedUpstreamWebsocket = Object.hasOwn(prov, "upstreamWebsocket");
    const submittedFastEnabled = Object.hasOwn(prov, "fastEnabled");
    // Same trap, one more field: DeepSeek carries a registry default of `true` for
    // annotateEmptyToolOutputs, so enrichment cannot distinguish "the client omitted it"
    // from "the registry supplied it" either. Without this sample, an unrelated edit that
    // omits the key resurrects the registry default over an operator's explicit `false`.
    const submittedAnnotateEmptyToolOutputs = Object.hasOwn(prov, "annotateEmptyToolOutputs");
    // And for the compatibility settings, several of which enrichment fills from the registry
    // seed (#5563); the sample also records whether the request named an auth mode.
    const overwriteSample = sampleProviderOverwrite(prov);
    enrichProviderFromCatalog(name, prov);
    const { saveConfigPreservingClaudeCode: save } = await import("../../config");
    // Overwriting an existing provider must not drop its multi-key pool: carry it over, then
    // let the (possibly new) apiKey join the pool as the active entry. Only while the provider
    // keeps its destination: those keys were issued for the previous upstream.
    const existingPool = config.providers[name]?.apiKeyPool;
    if (existingPool && !prov.apiKeyPool
      && providerOverwriteKeepsDestination(prov, config.providers[name], overwriteSample)) prov.apiKeyPool = existingPool;
    // The same rule applies to user-configured price overlays: the dashboard's
    // add/edit form does not send modelCosts, so an overwrite must not silently
    // erase hand-edited per-model prices from Logs/Usage estimates.
    const existingCosts = config.providers[name]?.modelCosts;
    if (existingCosts && !prov.modelCosts) prov.modelCosts = existingCosts;
    if (prov.priceMultiplier === undefined && config.providers[name]?.priceMultiplier !== undefined) prov.priceMultiplier = config.providers[name]!.priceMultiplier;
    // The add/edit form also omits auto-review selectors. Preserve hand-configured
    // provider-wide and per-model targets across an unrelated overwrite; clearing is
    // explicit through PATCH with null.
    const submittedAutoReviewModel = Object.hasOwn(body.provider, "autoReviewModel");
    const submittedAutoReviewOverrides = Object.hasOwn(body.provider, "autoReviewModelOverrides");
    const existingAutoReviewModel = config.providers[name]?.autoReviewModel;
    if (!submittedAutoReviewModel && existingAutoReviewModel && !prov.autoReviewModel) prov.autoReviewModel = existingAutoReviewModel;
    const existingAutoReviewOverrides = config.providers[name]?.autoReviewModelOverrides;
    if (!submittedAutoReviewOverrides && existingAutoReviewOverrides && !prov.autoReviewModelOverrides) {
      prov.autoReviewModelOverrides = { ...existingAutoReviewOverrides };
    }
    if (prov.autoReviewModel !== undefined) {
      if (typeof prov.autoReviewModel === "string" && prov.autoReviewModel.trim()) {
        prov.autoReviewModel = prov.autoReviewModel.trim();
      } else {
        delete prov.autoReviewModel;
      }
    }
    if (prov.autoReviewModelOverrides !== undefined) {
      const normalizedOverrides = normalizeAutoReviewModelOverrides(prov.autoReviewModelOverrides);
      if (normalizedOverrides) prov.autoReviewModelOverrides = normalizedOverrides;
      else delete prov.autoReviewModelOverrides;
    }
    // And to the per-provider account-failover opt-out (#2568d). `ProviderPayload` has no
    // member for it either, so an add/edit save structurally cannot carry it — and dropping it
    // silently ENABLES rotation, because activation is presence-driven once the knob is gone.
    // An overwrite must not spend a second subscription account's quota as a side effect.
    const existingFailover = config.providers[name]?.oauthAccountFailover;
    if (existingFailover && !prov.oauthAccountFailover) prov.oauthAccountFailover = existingFailover;

    if (!Object.hasOwn(body.provider, "cacheAffinity") && config.providers[name]?.cacheAffinity !== undefined) {
      prov.cacheAffinity = config.providers[name]!.cacheAffinity;
    }
    // ...and to hand-edited context windows. `ProviderPayload` (gui/src/provider-payload.ts)
    // has no member for either field, so the add/edit form structurally cannot send them:
    // absence in the request means "not carried", never "the user deleted it". Deletion goes
    // through PATCH with an explicit null (#1409).
    if (!submittedModelDisplayNames && existing?.modelDisplayNames) {
      prov.modelDisplayNames = { ...existing.modelDisplayNames };
    }
    if (!submittedRequestPacing && existing?.requestPacing) {
      prov.requestPacing = structuredClone(existing.requestPacing);
    }
    if (!submittedContextWindow && existing?.contextWindow !== undefined) {
      prov.contextWindow = existing.contextWindow;
    }
    // `!== undefined` rather than a truthiness test: the whole point of this field is that
    // an explicit `false` must survive, and `false` is falsy.
    if (!submittedAnnotateEmptyToolOutputs && existing?.annotateEmptyToolOutputs !== undefined) {
      prov.annotateEmptyToolOutputs = existing.annotateEmptyToolOutputs;
    }
    // The provider add/edit form may omit this transport option. Preserve the stored value
    // during a full overwrite; PATCH remains the explicit mutation path, and `!== undefined`
    // keeps an operator's explicit false from being treated as absent.
    if (!submittedUpstreamWebsocket && existing?.upstreamWebsocket !== undefined) {
      prov.upstreamWebsocket = existing.upstreamWebsocket;
    }
    // The Models-page Fast switch is PATCH-owned and the provider form never sends it, so an
    // unrelated full save must not silently turn an opted-in Anthropic Fast lane back off.
    const liveFastEnabled = config.providers[name]?.fastEnabled;
    if (!submittedFastEnabled && liveFastEnabled !== undefined) prov.fastEnabled = liveFastEnabled;
    // The form sends none of the compatibility settings either (#5563). Read the live row rather
    // than `existing`, like the alias overlays below: a PATCH that saved one of them while DNS
    // validation awaited must not be undone. Only the hideRawReasoning display policy follows the
    // provider to a new destination; the upstream compatibility settings do not.
    carryProviderCompatFields(prov, config.providers[name], overwriteSample);
    if (existing?.modelContextWindows) {
      // When the client did send a map, its keys win and the user's other keys survive. When
      // it did not, the stored value is the user's map alone: merging the registry seed in
      // would persist seed keys into user config as a side effect of an unrelated save, and
      // router.ts already fills registry values beneath user entries at resolve time.
      prov.modelContextWindows = submittedModelContextWindows
        ? { ...existing.modelContextWindows, ...(prov.modelContextWindows ?? {}) }
        : { ...existing.modelContextWindows };
    }
    if (existing?.modelAutoCompactTokenLimits) {
      prov.modelAutoCompactTokenLimits = submittedModelAutoCompactTokenLimits
        ? { ...existing.modelAutoCompactTokenLimits, ...(prov.modelAutoCompactTokenLimits ?? {}) }
        : { ...existing.modelAutoCompactTokenLimits };
    }
    // DNS validation above awaits. Re-read the live row so a dedicated alias write that
    // completed during that wait remains authoritative instead of being overwritten by the
    // older ownership snapshot used to admit this POST.
    const lateMarkerCollision = anthropicInstancePublicationError(name, prov, config.providers[name]);
    if (lateMarkerCollision) return jsonResponse({ error: lateMarkerCollision }, 409);
    preserveAnthropicInstanceMarker(name, prov, config.providers[name]);
    restorePersistedAliasOverlays(prov, config.providers[name]);
    const capabilities = Object.hasOwn(body.provider, "modelCapabilities")
      ? mergeModelCapabilities(undefined, prov.modelCapabilities)
      : mergeModelCapabilities(config.providers[name]?.modelCapabilities, undefined);
    if (capabilities === undefined) delete prov.modelCapabilities;
    else prov.modelCapabilities = capabilities;
    carryModelCapabilityProbes(prov, rawProvider, config.providers[name], providerOverwriteKeepsDestination(prov, config.providers[name], overwriteSample));
    // The add/edit form omits wire choices. Read after DNS so a concurrent switch
    // remains authoritative, including the marker that protects it on the next boot.
    if (name === "xai") {
      const latest = config.providers[name];
      if (!Object.hasOwn(body.provider, "modelAdapters") && latest?.modelAdapters) {
        prov.modelAdapters = { ...latest.modelAdapters };
      }
      if (latest?.xaiResponsesDefaultVersion !== undefined) {
        prov.xaiResponsesDefaultVersion = latest.xaiResponsesDefaultVersion;
      }
    }
    // Same reason for the Z.AI marker: the provider form never carries it, and losing it on an
    // unrelated edit would let the one-time wire rewrite run a second time.
    if (name === ZAI_PROVIDER_ID) {
      const latest = config.providers[name];
      if (latest?.zaiResponsesDefaultVersion !== undefined) {
        prov.zaiResponsesDefaultVersion = latest.zaiResponsesDefaultVersion;
      }
    }
    // Reapply pins after DNS/import awaits; validate the complete draft before adoption.
    const latest = config.providers[name];
    const latestPinError = applyProviderPinFields(prov, body.provider, latest);
    if (latestPinError) return jsonResponse({ error: latestPinError }, 400);
    // Stage new-registration discovery state in a draft until validation passes.
    const registrationDraft = !latest ? {
      ...config,
      ...(config.modelDiscovery === undefined ? {} : { modelDiscovery: structuredClone(config.modelDiscovery) }),
    } : undefined;
    initializeProviderModelSelection(name, prov, latest, registrationDraft ?? config);
    const candidate = stripRegistryOnlyStaticHeaders(name, prov);
    let validationError: string | undefined, removedCredentials: string[] = [];
    withConfigMutationLockSync(() => {
      validationError = anthropicInstancePublicationError(name, candidate, config.providers[name]);
      if (validationError) return;
      const liveTiers = config.providers[name]?.modelContextTiers;
      if (submittedModelContextTiers && liveTiers) candidate.modelContextTiers = Object.assign(Object.create(null), liveTiers, candidate.modelContextTiers ?? {});
      else if (!submittedModelContextTiers && liveTiers) candidate.modelContextTiers = { ...liveTiers };
      else if (!submittedModelContextTiers) delete candidate.modelContextTiers;
      preserveOmittedLiveProviderFields(candidate, rawProvider, config.providers[name]);
      const draft = { ...(registrationDraft ?? config), providers: { ...config.providers, [name]: candidate }, ...(body.setDefault === true ? { defaultProvider: name } : {}) };
      const validation = validateConfigCandidate(draft); if (!validation.ok) { validationError = validation.error; return; }
      commitProviderPatch(config, () => {
        if (registrationDraft) {
          for (const key of ["modelDiscovery", "disabledModels"] as const) {
            if (Object.hasOwn(registrationDraft, key)) Object.defineProperty(config, key, {
              value: registrationDraft[key], writable: true, enumerable: true, configurable: true,
            });
          }
        }
        removedCredentials = snapshotProviderGcpCredentialMarkers(name, config.providers[name]);
        config.providers[name] = candidate;
        if (body.setDefault === true) config.defaultProvider = name;
      }, deps.saveConfigPreservingClaudeCode ?? save);
    });
    if (validationError !== undefined) return jsonResponse({ error: validationError }, 400);
    clearPassiveKeyLimits(name);
    cleanupRemovedGcpCredentials(removedCredentials);
    reconcileLiveStateStores();
    if (prov.apiKey && prov.apiKeyPool) {
      const { addProviderApiKey } = await import("../../providers/api-keys");
      addProviderApiKey(config, name, prov.apiKey);
    }
    const { clearModelCache } = await import("../../codex/model-cache");
    clearModelCache(name);
    const catalogRefresh = await convergeCodexCatalog();
    return jsonResponse({ success: true, name, catalogRefresh });
  }
  return null;
}

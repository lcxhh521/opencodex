/**
 * Provider objects at the management write boundary.
 *
 * auth-cors.ts re-exports these. Admission and CORS stay there.
 */
import {
  oauthSubscriptionMaker,
} from "../combos/suggestion-channel";
import {
  isCanonicalOpenAiForwardProvider,
} from "../providers/openai-forward-destination";
import {
  transientRetryOn5xxPolicyConfigError,
} from "../config/load-degrade";
import {
  providerRelativeSendPathConfigError,
} from "../config/provider-relative-send-path";
import {
  isConcreteCodexDaybreakModelId,
} from "../providers/model-discovery-limits";
import {
  contextTierRecordConfigError,
  modelCapabilitiesConfigError,
  providerInputModalitiesConfigError,
} from "../config/provider-validation";
import {
  initialModelSelection,
} from "../providers/initial-model-selection";
import {
  codexAutoStartEnabled,
  modelPreferHostedToolsConfigError,
  providerModelCostsConfigError,
  providerWebSearchBridgeConfigError,
  requestPacingConfigError,
  providerTimeoutOverrideConfigError,
  retryOn429PolicyConfigError,
  retryOnResetPolicyConfigError,
  sanitizeModelCostsForDisplay,
} from "../config";
import {
  priceMultiplierConfigError,
} from "../config/schema/leaf-validators";
import {
  apiKeyTransportConfigError,
  projectContextConfigError,
  autoReviewModelOverridesConfigError,
  autoReviewModelTargetConfigError,
  booleanRecordConfigError,
  providerReasoningPinsConfigError,
  modelAdapterRecordConfigError,
  nonBlankStringArrayConfigError,
  positiveIntegerConfigError,
  positiveIntegerRecordConfigError,
  providerBaseUrlConfigError,
  providerHeadersConfigError,
  providerForwardClientHeadersConfigError,
  reasoningSummaryDeliveryRecordConfigError,
  thinkingDisplayConfigError,
  modelThinkingDisplayConfigError,
  upstreamHttpVersionConfigError,
  credentialPinnedProviderConfigError,
} from "../config/provider-validation";
import {
  providerDestinationConfigError,
} from "../lib/destination-policy";
import {
  gcpCredentialMarkerAccount,
  vertexAdcCredentialVerified,
  vertexConfiguredCredentialKind,
} from "../lib/gcp-adc";
import {
  isPassiveRead,
} from "../lib/passive-read";
import {
  selectVertexDiscoveryCredential,
} from "../providers/google-vertex-model-discovery";
import {
  providerEgressConfigError,
} from "../lib/provider-egress";
import {
  providerTlsProfileConfigError,
} from "../lib/provider-tls-profile";
import {
  redactSecretString,
} from "../lib/redact";
import {
  DECLARABLE_HOSTED_TOOL_TYPES,
} from "../responses/hosted-tool-policy";
import {
  effectiveGoogleMode,
  getProviderRegistryEntry,
  providerCodexAccountMode,
  providerMatchesRegistryTransport,
  registryEntryForProviderDestination,
} from "../providers/registry";
import {
  providerConfigSeed,
} from "../providers/derive";
import {
  anthropicOAuthInstanceConfigError,
} from "../config/schema/anthropic-account-pool";
import {
  accountAutoPausePolicySchema,
} from "../config/schema/account-auto-pause";
import type {
  OcxConfig,
  OcxProviderConfig,
} from "../types";
import {
  openRouterRoutingConfigError,
} from "../providers/openrouter-routing";
import {
  modelAutoCompactTokenLimitsConfigError,
} from "../providers/auto-compact-budget";
import {
  vercelGatewayRoutingConfigError,
} from "../providers/vercel-gateway-routing";
import {
  googleVertexLocationConfigError,
} from "../providers/google-vertex-location";
import {
  xaiResponsesOptInState,
} from "../providers/xai-responses-opt-in";
import {
  providerModelDiscoveryConfigError,
} from "../providers/model-discovery-config";

const FORBIDDEN_PROVIDER_RUNTIME_FIELDS = [
  "virtualModels", "codexAuthContext", "selectedForwardHeaders",
  "sidecarOutcomeRecorder", "_codexAccountOverride", "_codexAccountRequired",
  "_apiKeyAttempt", "supportsCodexDaybreakModelSelection",
] as const;

function sameCanonicalProviderSeed(actual: Record<string, unknown>, expected: OcxProviderConfig): boolean {
  const actualKeys = Object.keys(actual).sort();
  const expectedKeys = Object.keys(expected).sort();
  if (actualKeys.length !== expectedKeys.length || actualKeys.some((key, i) => key !== expectedKeys[i])) return false;
  return actualKeys.every(key => JSON.stringify(actual[key]) === JSON.stringify((expected as unknown as Record<string, unknown>)[key]));
}

/**
 * Operator-overlay tolerant variant of the canonical seed check: every key the registry
 * seed defines must still match the submitted provider verbatim, but keys the seed never
 * defines are ignored instead of failing the comparison. Field-masked writes (PATCH,
 * the provider editor, reload) merge onto the persisted row, so the submitted candidate
 * legitimately carries stored operator overlays like `selectedModels` or `disabled`.
 * Those fields are validated by their own write boundaries and cannot widen what the
 * forward proxy claims. Full-object writes (POST) keep the strict exact-key comparison
 * so a forged overlay cannot ride in on a canonical transport seed.
 */
function matchesCanonicalProviderSeed(actual: Record<string, unknown>, expected: OcxProviderConfig): boolean {
  return Object.keys(expected).every(
    key => Object.hasOwn(actual, key)
      && JSON.stringify(actual[key]) === JSON.stringify((expected as unknown as Record<string, unknown>)[key]),
  );
}

function positiveWindowValue(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/**
 * Shape-check the two context overlays before the canonical seed comparison drops them.
 *
 * `null` means "clear this" and is normalized by the PATCH field mask, but this validator
 * also runs for POST and reload, where a whole provider object lands on disk verbatim. A
 * `null` surviving there would be a value no reader expects, so full objects must carry a
 * real number or omit the field.
 */
function nativeContextOverlayError(raw: Record<string, unknown>): string | null {
  if (Object.hasOwn(raw, "contextWindow") && !positiveWindowValue(raw.contextWindow)) {
    return "provider openai contextWindow must be a positive safe integer";
  }
  if (Object.hasOwn(raw, "modelContextWindows")) {
    const windows = raw.modelContextWindows;
    if (typeof windows !== "object" || windows === null || Array.isArray(windows)) {
      return "provider openai modelContextWindows must be a plain object";
    }
    for (const [model, value] of Object.entries(windows as Record<string, unknown>)) {
      if (model.trim() === "") return "provider openai modelContextWindows keys must be nonblank model ids";
      if (!positiveWindowValue(value)) {
        return "provider openai modelContextWindows values must be positive safe integers";
      }
    }
  }
  return null;
}

/**
 * Validate a provider object arriving at the management write boundary. Returns an error
 * string, or null when the provider may be persisted. Caller-controlled names/fields are
 * redacted and JSON-escaped so secrets never reach the response.
 */
export function providerManagementConfigError(
  name: unknown,
  provider: unknown,
  options?: { allowOperatorOverlays?: boolean },
): string | null {
  if (typeof name !== "string" || !provider || typeof provider !== "object" || Array.isArray(provider)) {
    return "provider must be a plain object";
  }
  const raw = provider as Record<string, unknown>;
  if (Object.hasOwn(raw, "codexDaybreakModel") && (name !== "openai" || !isConcreteCodexDaybreakModelId(raw.codexDaybreakModel))) {
    return "codexDaybreakModel requires a concrete GPT model ID on the canonical openai provider";
  }
  if (raw.accountAutoPause !== undefined && !accountAutoPausePolicySchema.safeParse(raw.accountAutoPause).success) {
    return "accountAutoPause must be an object with optional boolean enabled and integer consecutiveFailures (1-100)";
  }
  const contextTiersError = contextTierRecordConfigError(raw.modelContextTiers);
  if (contextTiersError) return contextTiersError;
  const capabilitiesError = providerInputModalitiesConfigError(raw.inputModalities) ?? modelCapabilitiesConfigError(raw.modelCapabilities);
  if (capabilitiesError) return capabilitiesError;
  const pinsError = providerReasoningPinsConfigError(raw);
  if (pinsError) return pinsError;
  if (name === "openai" && (Object.hasOwn(raw, "autoReviewModel") || Object.hasOwn(raw, "autoReviewModelOverrides"))) {
    return "provider openai must not include autoReviewModel or autoReviewModelOverrides";
  }
  // Canonical OpenAI is the ChatGPT forward seed. allowPrivateNetwork is the explicit
  // opt-in that skips destination DNS classification (loopback, RFC1918, metadata).
  // Overlay-tolerant comparison would otherwise treat it as an extra key and persist it.
  if (name === "openai" && Object.hasOwn(raw, "allowPrivateNetwork")) {
    return "provider openai must not include allowPrivateNetwork";
  }
  // The same reasoning applies to `headers`, and it is not hypothetical. Canonical OpenAI
  // has no registry `staticHeaders`, so any header block on this row is operator-authored,
  // and the forward adapter copies it onto the ChatGPT request BEFORE the incoming forward
  // headers — a persisted value therefore wins whenever the caller omits that header. The
  // exact-key comparison rejected it as an extra key; overlay tolerance would silently admit
  // it on every merge-based write path while POST still refused it.
  if (name === "openai" && Object.hasOwn(raw, "headers")) {
    return "provider openai must not include headers";
  }
  const autoReviewTargetError = autoReviewModelTargetConfigError(raw.autoReviewModel, "autoReviewModel", true);
  if (autoReviewTargetError) return autoReviewTargetError;
  const autoReviewMapError = autoReviewModelOverridesConfigError(raw.autoReviewModelOverrides, "autoReviewModelOverrides", true);
  if (autoReviewMapError) return autoReviewMapError;
  for (const field of FORBIDDEN_PROVIDER_RUNTIME_FIELDS) {
    if (Object.hasOwn(raw, field)) return `provider ${name} must not include runtime field "${field}"`;
  }
  if (name === "chatgpt") return "provider chatgpt is reserved for internal credential compatibility";
  if (name === "openai-multi") return "provider openai-multi is reserved for legacy config migration";
  const timeoutOverrideError = providerTimeoutOverrideConfigError(raw);
  if (timeoutOverrideError) {
    return `provider ${JSON.stringify(redactSecretString(name))} ${timeoutOverrideError}`;
  }
  if (name === "openai") {
    const entry = getProviderRegistryEntry(name);
    const seed = entry ? providerConfigSeed(entry) : undefined;
    if (!Object.hasOwn(raw, "codexAccountMode") || (raw.codexAccountMode !== "pool" && raw.codexAccountMode !== "direct")) {
      return "provider openai codexAccountMode must be pool or direct";
    }
    if (seed) seed.codexAccountMode = raw.codexAccountMode;
    const canonicalCandidate = { ...raw };
    // Validated operator overlays do not change the canonical auth/transport seed.
    delete canonicalCandidate.pinnedReasoningEffort;
    delete canonicalCandidate.modelPinnedReasoningEfforts;
    delete canonicalCandidate.responsesSnapshotRepair;
    // Explicit history-loss opt-in changes request content, never auth or transport identity.
    delete canonicalCandidate.projectResponsesLiteHostedSearchHistory;
    // modelCosts is a user-owned display overlay, not part of the canonical
    // forward seed; it is validated separately below (providerModelCostsConfigError).
    delete canonicalCandidate.modelCosts;
    delete canonicalCandidate.priceMultiplier;
    // requestPacing is a user-owned transport overlay, not part of the canonical seed.
    delete canonicalCandidate.requestPacing;
    // retryOnReset is the same kind of overlay: it tunes how this provider's own Responses
    // sends recover, not what the canonical forward seed is. Validated below
    // (retryOnResetPolicyConfigError).
    delete canonicalCandidate.retryOnReset;
    delete canonicalCandidate.transientRetryOn5xx;
    delete canonicalCandidate.codexDaybreakModel;
    // Validated account eligibility policy is independent of the canonical transport.
    delete canonicalCandidate.accountAutoPause;
    // Context windows are the same kind of user-owned overlay as requestPacing: the operator
    // narrowing what their own native rows advertise. They can only ever LOWER the measured
    // window (see nativeOpenAiContextWindow), so admitting them cannot widen what the proxy
    // claims. Validated first — this function also guards POST/reload, where nothing
    // normalizes the shape afterwards, so a bad value would reach disk.
    const contextOverlayError = nativeContextOverlayError(raw);
    if (contextOverlayError) return contextOverlayError;
    delete canonicalCandidate.contextWindow;
    delete canonicalCandidate.modelContextWindows;
    // User-owned soft compaction policy; it does not alter the canonical transport seed.
    delete canonicalCandidate.modelAutoCompactTokenLimits;
    // Same category: annotating empty tool outputs is a user-owned request-shaping preference,
    // not part of the canonical transport seed. Without this the field is accepted by
    // validation and then rejected by the seed comparison, so canonical OpenAI could never
    // set OR clear it — the value was admitted and then refused in the same request.
    delete canonicalCandidate.annotateEmptyToolOutputs;
    // forwardClientHeaders is an editor-managed request-metadata overlay. It is validated
    // separately below and must not make an otherwise canonical OpenAI provider fail the seed check.
    delete canonicalCandidate.forwardClientHeaders;
    // Timeout overrides are validated above and are independent of the canonical seed.
    delete canonicalCandidate.connectTimeoutMs;
    delete canonicalCandidate.stallTimeoutSec;
    // Canonical ChatGPT keeps WebSocket as the default, but an operator may
    // select the existing HTTP/SSE path without changing its auth or endpoint.
    if (raw.upstreamWebsocket !== undefined) {
      if (raw.upstreamWebsocket !== false) return "provider openai upstreamWebsocket must be false or omitted";
      delete canonicalCandidate.upstreamWebsocket;
    }
    const canonical = seed && (options?.allowOperatorOverlays
      ? matchesCanonicalProviderSeed(canonicalCandidate, seed)
      : sameCanonicalProviderSeed(canonicalCandidate, seed));
    if (!canonical) {
      return `provider ${name} must equal the canonical built-in provider seed`;
    }
  } else if (Object.hasOwn(raw, "codexAccountMode")) {
    return `provider ${name} must not include codexAccountMode`;
  }
  const typed = provider as unknown as OcxProviderConfig;
  const markerError = anthropicOAuthInstanceConfigError({ providers: { [name]: provider } });
  if (markerError) return markerError;
  // Every write path (POST, PUT, reload, both PATCH passes) funnels through here, so a PATCH
  // that changes authMode/baseUrl/adapter under a retained tlsProfile is refused before it
  // persists a row the config schema would later reject as document-fatal.
  const tlsProfileError = providerTlsProfileConfigError(name, typed);
  if (tlsProfileError) return `provider ${JSON.stringify(redactSecretString(name))} ${tlsProfileError}`;
  const baseUrlError = providerBaseUrlConfigError(typed.baseUrl);
  if (baseUrlError) return `provider ${name} ${baseUrlError}`;
  if (effectiveGoogleMode(name, typed) === "vertex" && typed.location !== undefined) {
    const locationError = googleVertexLocationConfigError(typed.location);
    if (locationError) return `provider ${name} ${locationError}`;
  }
  const destinationError = providerDestinationConfigError(name, typed);
  if (destinationError) return `provider ${name} ${destinationError}`;
  for (const field of ["responsesPath", "chatCompletionsPath"] as const) {
    const sendPathError = providerRelativeSendPathConfigError(field, raw[field]);
    if (sendPathError) return `provider ${JSON.stringify(redactSecretString(name))} ${sendPathError}`;
  }
  const headersError = providerHeadersConfigError(typed.headers);
  if (headersError) return `provider ${name} ${headersError}`;
  const forwardClientHeadersError = providerForwardClientHeadersConfigError(raw.forwardClientHeaders);
  if (forwardClientHeadersError) return `provider ${name} ${forwardClientHeadersError}`;
  const retryOn429Error = retryOn429PolicyConfigError(raw.retryOn429);
  if (retryOn429Error) {
    // The provider name is caller-controlled and can be token-shaped; redact and JSON-escape
    // it before it reaches the management API response.
    return `provider ${JSON.stringify(redactSecretString(name))} ${retryOn429Error}`;
  }
  const transientRetryError = transientRetryOn5xxPolicyConfigError(raw.transientRetryOn5xx);
  if (transientRetryError) {
    return `provider ${JSON.stringify(redactSecretString(name))} ${transientRetryError}`;
  }
  const retryOnResetError = retryOnResetPolicyConfigError(raw.retryOnReset);
  if (retryOnResetError) {
    return `provider ${JSON.stringify(redactSecretString(name))} ${retryOnResetError}`;
  }
  const requestPacingError = requestPacingConfigError(raw.requestPacing);
  if (requestPacingError) {
    return `provider ${JSON.stringify(redactSecretString(name))} ${requestPacingError}`;
  }
  const webSearchBridgeError = providerWebSearchBridgeConfigError(raw.webSearchBridge, name, typed);
  if (webSearchBridgeError) {
    return `provider ${JSON.stringify(redactSecretString(name))} ${webSearchBridgeError}`;
  }
  const upstreamHttpVersionError = upstreamHttpVersionConfigError(raw.upstreamHttpVersion);
  if (upstreamHttpVersionError) {
    return `provider ${JSON.stringify(redactSecretString(name))} ${upstreamHttpVersionError}`;
  }
  // Per-provider egress shares one definition with the transports and the config loader, so a
  // value the dashboard accepts is one a request can actually leave by. The message never
  // echoes the value: a proxy URL routinely embeds `user:password@`.
  const egressError = providerEgressConfigError(typed);
  if (egressError) {
    return `provider ${JSON.stringify(redactSecretString(name))} ${egressError}`;
  }
  const modelCostsError = providerModelCostsConfigError(raw.modelCosts);
  if (modelCostsError) {
    // The provider name is caller-controlled and can be token-shaped; redact and JSON-escape
    // it before it reaches the management API response (same rule as retryOn429 above).
    return `provider ${JSON.stringify(redactSecretString(name))} ${modelCostsError}`;
  }
  const priceMultiplierError = priceMultiplierConfigError(raw.priceMultiplier);
  if (priceMultiplierError) return `provider ${JSON.stringify(redactSecretString(name))} ${priceMultiplierError}`;
  const apiKeyTransportError = apiKeyTransportConfigError(typed);
  if (apiKeyTransportError) return `provider ${name} ${apiKeyTransportError}`;
  const projectContextError = projectContextConfigError(typed);
  if (projectContextError) return `provider ${JSON.stringify(redactSecretString(name))} ${projectContextError}`;
  const maxInputError = positiveIntegerRecordConfigError(raw.modelMaxInputTokens, "modelMaxInputTokens");
  if (maxInputError) return `provider ${name} ${maxInputError}`;
  const autoCompactError = modelAutoCompactTokenLimitsConfigError(
    raw.modelAutoCompactTokenLimits,
    { requireNativeIds: name === "openai" },
  );
  if (autoCompactError) {
    return `provider ${JSON.stringify(redactSecretString(name))} ${autoCompactError}`;
  }
  const reasoningSummariesError = booleanRecordConfigError(raw.modelSupportsReasoningSummaries, "modelSupportsReasoningSummaries");
  if (reasoningSummariesError) return `provider ${name} ${reasoningSummariesError}`;
  const suppressSyntheticMaxError = booleanRecordConfigError(raw.modelSuppressSyntheticMax, "modelSuppressSyntheticMax");
  if (suppressSyntheticMaxError) return `provider ${name} ${suppressSyntheticMaxError}`;
  const verbositySupportError = booleanRecordConfigError(raw.modelSupportsVerbosity, "modelSupportsVerbosity");
  if (verbositySupportError) return `provider ${name} ${verbositySupportError}`;
  const reasoningSummaryDeliveryError = reasoningSummaryDeliveryRecordConfigError(
    raw.modelReasoningSummaryDelivery,
    raw.modelSupportsReasoningSummaries,
  );
  if (reasoningSummaryDeliveryError) return `provider ${name} ${reasoningSummaryDeliveryError}`;
  const thinkingDisplayError = thinkingDisplayConfigError(raw.thinkingDisplay);
  if (thinkingDisplayError) return `provider ${name} ${thinkingDisplayError}`;
  const modelThinkingDisplayError = modelThinkingDisplayConfigError(raw.modelThinkingDisplay);
  if (modelThinkingDisplayError) return `provider ${name} ${modelThinkingDisplayError}`;
  const modelAdaptersError = modelAdapterRecordConfigError(raw.modelAdapters, "modelAdapters", name, typed);
  if (modelAdaptersError) return `provider ${name} ${modelAdaptersError}`;
  const credentialPinError = credentialPinnedProviderConfigError(name, typed);
  if (credentialPinError) return `provider ${name} ${credentialPinError}`;
  const preferHostedToolsError = modelPreferHostedToolsConfigError(
    raw.modelPreferHostedTools,
    "modelPreferHostedTools",
    name,
    typed,
  );
  if (preferHostedToolsError) return `provider ${name} ${preferHostedToolsError}`;
  if (raw.projectResponsesLiteHostedSearchHistory !== undefined && typeof raw.projectResponsesLiteHostedSearchHistory !== "boolean") {
    return `provider ${name} projectResponsesLiteHostedSearchHistory must be a boolean`;
  }
  if (raw.responsesSnapshotRepair !== undefined && typeof raw.responsesSnapshotRepair !== "boolean") {
    return `provider ${name} responsesSnapshotRepair must be a boolean`;
  }
  if (raw.xaiResponsesXSearch !== undefined && typeof raw.xaiResponsesXSearch !== "boolean") {
    return `provider ${name} xaiResponsesXSearch must be a boolean`;
  }
  const minMaxOutputError = positiveIntegerConfigError(raw.minMaxOutputTokens, "minMaxOutputTokens");
  if (minMaxOutputError) return `provider ${name} ${minMaxOutputError}`;
  const defaultMaxOutputError = positiveIntegerConfigError(raw.defaultMaxOutputTokens, "defaultMaxOutputTokens");
  if (defaultMaxOutputError) return `provider ${name} ${defaultMaxOutputError}`;
  const maxOutputError = positiveIntegerRecordConfigError(raw.modelMaxOutputTokens, "modelMaxOutputTokens");
  if (maxOutputError) return `provider ${name} ${maxOutputError}`;
  const structuredOutputOptOutError = nonBlankStringArrayConfigError(
    raw.noStructuredOutputModels,
    "noStructuredOutputModels",
  );
  if (structuredOutputOptOutError) return `provider ${name} ${structuredOutputOptOutError}`;
  const jsonSchemaOptOutError = nonBlankStringArrayConfigError(
    raw.noJsonSchemaModels,
    "noJsonSchemaModels",
  );
  if (jsonSchemaOptOutError) return `provider ${name} ${jsonSchemaOptOutError}`;
  const retainModelsError = nonBlankStringArrayConfigError(raw.retainModels, "retainModels");
  if (retainModelsError) return `provider ${name} ${retainModelsError}`;
  const embeddingModelsError = nonBlankStringArrayConfigError(raw.embeddingModels, "embeddingModels");
  if (embeddingModelsError) return `provider ${name} ${embeddingModelsError}`;
  const modelDiscoveryError = providerModelDiscoveryConfigError(raw.modelDiscovery);
  if (modelDiscoveryError) return `provider ${JSON.stringify(redactSecretString(name))} ${modelDiscoveryError}`;
  const toolReasoningOptOutError = nonBlankStringArrayConfigError(
    raw.omitReasoningEffortWithToolsModels,
    "omitReasoningEffortWithToolsModels",
  );
  if (toolReasoningOptOutError) return `provider ${name} ${toolReasoningOptOutError}`;
  for (const field of ["unsupportedHostedTools", "unsupportedHostedToolsWithClientTools"] as const) {
    const hostedToolsError = nonBlankStringArrayConfigError(raw[field], field);
    if (hostedToolsError) return `provider ${name} ${hostedToolsError}`;
    if (!Array.isArray(raw[field])) continue;
    // Closed vocabulary, same reason as the config schema: an unrecognized name would be
    // stored and then strip nothing, so the operator would keep getting the upstream 400
    // this field exists to prevent.
    const unknownTool = (raw[field] as unknown[])
      .find(tool => typeof tool === "string" && !DECLARABLE_HOSTED_TOOL_TYPES.has(tool.trim()));
    if (unknownTool !== undefined) {
      return `provider ${name} ${field} must name only hosted tool types: `
        + `${[...DECLARABLE_HOSTED_TOOL_TYPES].join(", ")}`;
    }
  }
  const openRouterError = openRouterRoutingConfigError(typed);
  if (openRouterError) return `provider ${name} ${openRouterError}`;
  const vercelError = vercelGatewayRoutingConfigError(typed);
  if (vercelError) return `provider ${name} ${vercelError}`;
  if (typed.authMode === "local") {
    // "local" bypasses key-requirement enforcement (api-keys/key-failover treat non-oauth/
    // forward as key auth; openai-chat skips credential checks for local). Only providers
    // whose registry entry is genuinely local (Ollama/vLLM/LM Studio) may claim it.
    const entry = getProviderRegistryEntry(name);
    if (entry && entry.authKind !== "local") {
      return `provider ${name} cannot use authMode "local" — its registry entry requires ${entry.authKind} auth`;
    }
  }
  if (typed.authMode === "forward") {
    const normalizedName = name.trim().toLowerCase();
    const base = typed.baseUrl.replace(/\/+$/, "");
    const isBuiltInChatGptForward = normalizedName === "openai"
      && typed.adapter === "openai-responses"
      && base === "https://chatgpt.com/backend-api/codex";
    if (isBuiltInChatGptForward) return null;
    return `provider ${name} uses reserved authMode "forward"; configure ChatGPT passthrough via the built-in provider`;
  }
  return null;
}

export function publicProviderBaseUrl(baseUrl: string): string {
  try {
    const parsed = new URL(baseUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "(invalid URL)";
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString().replace(/\/$/, baseUrl.endsWith("/") ? "/" : "");
  } catch {
    return "(invalid URL)";
  }
}

export function copyIfDefined<K extends keyof OcxProviderConfig>(
  out: Record<string, unknown>,
  provider: OcxProviderConfig,
  key: K,
): void {
  const value = provider[key];
  if (value !== undefined) out[key as string] = value as unknown;
}

/**
 * Exhaustive provider-field policy shared by dashboard redaction and editor
 * admission. `satisfies Record<keyof OcxProviderConfig, ...>` makes a newly added
 * provider field fail typecheck until it is deliberately classified.
 *
 * `editor` fields are user-authored, `redacted` fields may contain credentials,
 * and `runtime` fields are observations/limits that must never become editor write
 * authority. MCP and desktop executor blocks are redacted as a whole because both
 * contain arbitrary environment variables and/or headers.
 */
type ProviderConfigFieldPolicy = "editor" | "redacted" | "runtime";

const PROVIDER_CONFIG_FIELD_POLICY = {
  alias: "editor",
  modelAliases: "editor",
  aliasTemplate: "editor",
  modelDisplayNames: "editor",
  defaultAliases: "editor",
  adapter: "editor",
  codexToolMode: "editor",
  projectContext: "editor",
  requestPacing: "editor",
  connectTimeoutMs: "editor",
  stallTimeoutSec: "editor",
  mcpMaxTools: "editor",
  mcpMaxSchemaBytes: "editor",
  mcpMaxResultBytes: "editor",
  modelAdapters: "editor",
  fastWire: "editor",
  responseTierAuthoritative: "editor",
  fastEnabled: "editor",
  baseUrl: "editor",
  responsesPath: "editor",
  chatCompletionsPath: "editor",
  commandCodeVersion: "editor",
  statelessResponses: "editor",
  requiresAdjacentResponsesToolResults: "editor",
  requiresPairedResponsesToolResults: "editor",
  annotateEmptyToolOutputs: "editor",
  supportsServiceTier: "editor",
  modelSupportsServiceTier: "editor",
  promoteAdditionalTools: "editor",
  preserveResponsesReasoningContent: "editor",
  preserveResponsesInputItemIds: "editor",
  preserveResponsesMessageMetadata: "editor",
  projectResponsesLiteHostedSearchHistory: "editor",
  dropResponsesReasoningItems: "editor",
  modelReasoningEffortsAuthoritative: "editor",
  decodesNativeCompactionBlobs: "editor",
  supportsNativeCompactionTrigger: "editor",
  supportsNativeCompactEndpoint: "editor",
  allowEncryptedV2AgentTasks: "editor",
  allowPrivateNetwork: "editor",
  videoApi: "editor",
  // A proxy URL routinely embeds `user:password@`, so it never reaches the dashboard DTO and
  // the editor may not write it. `ocx config set` and the config file remain the way to set
  // it, which is the same boundary `apiKey` sits behind and for the same reason.
  proxy: "redacted",
  // A bypass list names destinations, carries no credential, and is only meaningful next to a
  // route the operator can already see.
  noProxy: "editor",
  upstreamHttpVersion: "editor",
  upstreamWebsocket: "editor",
  directGeminiWireRenames: "editor",
  googleToolSchemaPolicy: "editor",
  disabled: "editor",
  codexAccountMode: "editor",
  codexDaybreakModel: "editor",
  apiKey: "redacted",
  apiKeyTransport: "editor",
  apiKeyPool: "redacted",
  // Ordering preference only; it names no key material, so an editor may read and set it.
  apiKeyPoolStrategy: "editor",
  accountAutoPause: "editor",
  apiKeySelectionRevision: "runtime",
  _apiKeyAttempt: "runtime",
  defaultModel: "editor",
  models: "editor",
  liveModels: "editor",
  modelDiscovery: "editor",
  selectedModels: "editor",
  initialModelSelection: "runtime",
  retainModels: "editor",
  embeddingModels: "editor",
  newModelPolicy: "editor",
  modelPreset: "editor",
  contextWindow: "editor",
  inferContextWindow: "editor",
  modelContextWindows: "editor",
  modelContextTiers: "editor",
  modelInputModalities: "editor",
  inputModalities: "editor",
  modelCapabilities: "editor",
  modelCapabilityProbes: "editor",
  modelMaxInputTokens: "runtime",
  modelAutoCompactTokenLimits: "editor",
  defaultMaxOutputTokens: "editor",
  minMaxOutputTokens: "editor",
  modelMaxOutputTokens: "editor",
  modelCosts: "editor",
  priceMultiplier: "editor",
  creditPriceUsd: "editor",
  headers: "redacted",
  forwardClientHeaders: "editor",
  openRouterRouting: "editor",
  modelOpenRouterRouting: "editor",
  vercelGatewayRouting: "editor",
  modelVercelGatewayRouting: "editor",
  authMode: "editor",
  oauthAccountFailover: "editor",
  anthropicAccountPool: "editor",
  anthropicOAuthInstance: "editor",
  keyOptional: "editor",
  freeTier: "editor",
  note: "editor",
  modelSuffixBracketStrip: "editor",
  refreshPolicy: "editor",
  reasoningEfforts: "editor",
  modelReasoningEfforts: "editor",
  modelSuppressSyntheticMax: "editor",
  modelDefaultReasoningEfforts: "editor",
  pinnedReasoningEffort: "editor",
  modelPinnedReasoningEfforts: "editor",
  autoReviewModel: "editor",
  autoReviewModelOverrides: "editor",
  modelSupportsReasoningSummaries: "editor",
  modelSupportsVerbosity: "editor",
  supportsVerbosity: "editor",
  modelReasoningSummaryDelivery: "editor",
  thinkingDisplay: "editor",
  modelThinkingDisplay: "editor",
  modelPreferHostedTools: "editor",
  supportsOpenAiWebSearchToolFields: "editor",
  xaiResponsesXSearch: "editor",
  xaiResponsesDefaultVersion: "runtime",
  zaiResponsesDefaultVersion: "runtime",
  supportsResponsesCustomTools: "editor",
  unsupportedHostedTools: "editor",
  unsupportedHostedToolsWithClientTools: "editor",
  responsesSnapshotRepair: "editor",
  webSearchBridge: "editor",
  reasoningEffortMap: "editor",
  modelReasoningEffortMap: "editor",
  reasoningWireFormat: "editor",
  noReasoningModels: "editor",
  noTemperatureModels: "editor",
  noTopPModels: "editor",
  noStopModels: "editor",
  arkKimiResponsesModels: "editor",
  noPenaltyModels: "editor",
  noStructuredOutputModels: "editor",
  noJsonSchemaModels: "editor",
  omitReasoningEffortWithToolsModels: "editor",
  parallelToolCalls: "editor",
  pinParallelToolCallsFalse: "editor",
  terminalContinuationGuard: "editor",
  openaiChatEofTolerance: "editor",
  foldDeveloperRoleToSystem: "editor",
  singleLeadingSystemMessage: "editor",
  omitImageDetail: "editor",
  promptCacheKey: "editor",
  cacheAffinity: "editor",
  chatServiceTier: "editor",
  responsesItemIdRepair: "editor",
  autoToolChoiceOnlyModels: "editor",
  preserveReasoningContentModels: "editor",
  requiresReasoningPlaceholderModels: "editor",
  showThinkingSummary: "editor",
  hideRawReasoning: "editor",
  rawReasoningAsSummary: "editor",
  retryOn429: "editor",
  transientRetryOn5xx: "editor",
  retryOnReset: "editor",
  reasoningSplitModels: "editor",
  inlineThinkTagModels: "editor",
  reasoningDetailsModels: "editor",
  thinkingToggleModels: "editor",
  thinkingBudgetModels: "editor",
  escapeBuiltinToolNames: "editor",
  anthropicEofTolerance: "editor",
  anthropicImageContextRecovery: "editor",
  anthropicStableImageHistory: "editor",
  forwardAdvisorTool: "editor",
  perMessageEffort: "editor",
  noVisionModels: "editor",
  googleMode: "editor",
  project: "editor",
  location: "editor",
  mcpServers: "redacted",
  desktopExecutor: "redacted",
  unsafeAllowNativeLocalExec: "editor",
  nativeLocalExec: "editor",
  messagePhaseInference: "editor",
  estimateMissingUsage: "editor",
  tlsProfile: "editor",
  anthropicOAuthUserInstructions: "editor",
} as const satisfies Record<keyof OcxProviderConfig, ProviderConfigFieldPolicy>;

type ProviderFieldWithPolicy<Policy extends ProviderConfigFieldPolicy> = {
  [Field in keyof typeof PROVIDER_CONFIG_FIELD_POLICY]:
    typeof PROVIDER_CONFIG_FIELD_POLICY[Field] extends Policy ? Field : never;
}[keyof typeof PROVIDER_CONFIG_FIELD_POLICY];

type RedactedProviderField = ProviderFieldWithPolicy<"redacted">;
type RuntimeProviderField = ProviderFieldWithPolicy<"runtime">;
export const REDACTED_PROVIDER_FIELDS = Object.freeze(Object.entries(PROVIDER_CONFIG_FIELD_POLICY)
  .filter(([, policy]) => policy === "redacted")
  .map(([field]) => field as RedactedProviderField));
const RUNTIME_PROVIDER_FIELDS = Object.freeze(Object.entries(PROVIDER_CONFIG_FIELD_POLICY)
  .filter(([, policy]) => policy === "runtime")
  .map(([field]) => field as RuntimeProviderField));

const PROVIDER_EDITOR_DERIVED_FIELDS = [
  ...RUNTIME_PROVIDER_FIELDS,
  ...FORBIDDEN_PROVIDER_RUNTIME_FIELDS,
  "fetch",
  "hasApiKey",
  "hasHeaders",
  "xaiResponsesOptInState",
] as const;

export const PROVIDER_EDITOR_DENIED_FIELDS = [
  ...REDACTED_PROVIDER_FIELDS,
  ...PROVIDER_EDITOR_DERIVED_FIELDS,
] as const;

export type ProviderEditorProviderDTO = Omit<OcxProviderConfig, RedactedProviderField | RuntimeProviderField>
  & Record<string, unknown>;

export interface ProviderEditorConfigDTO {
  defaultProvider: string;
  providers: Record<string, ProviderEditorProviderDTO>;
}

export type ProviderEditorConfigParseResult =
  | { ok: true; value: ProviderEditorConfigDTO }
  | { ok: false; error: string; code: "invalid_provider_editor_body" | "invalid_provider_editor_field" };

const PROVIDER_EDITOR_DENIED_FIELD_SET = new Set<string>(PROVIDER_EDITOR_DENIED_FIELDS);
const PROVIDER_CONFIG_FIELD_SET = new Set<string>(Object.keys(PROVIDER_CONFIG_FIELD_POLICY));

function isPlainDataRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Project one provider through the same redaction path used by both the public
 * config DTO and the raw editor. Persisted unknown fields remain on disk but are
 * not exposed until OcxProviderConfig classifies them as editor-safe.
 */
function providerEditorProviderDTO(name: string, provider: OcxProviderConfig): ProviderEditorProviderDTO {
  const dto = Object.fromEntries(Object.entries(provider)
    .filter(([field]) => PROVIDER_CONFIG_FIELD_SET.has(field) && !PROVIDER_EDITOR_DENIED_FIELD_SET.has(field))
    .map(([field, value]) => [field, structuredClone(value)])) as Record<string, unknown>;
  dto.baseUrl = publicProviderBaseUrl(provider.baseUrl);
  const modelCosts = sanitizeModelCostsForDisplay(provider.modelCosts);
  if (modelCosts) dto.modelCosts = modelCosts;
  else delete dto.modelCosts;

  const registryNote = (providerMatchesRegistryTransport(name, provider)
    ? getProviderRegistryEntry(name)
    : registryEntryForProviderDestination(provider))?.note;
  if (typeof registryNote === "string" && registryNote.trim()) dto.note = registryNote;
  const codexAccountMode = providerCodexAccountMode(name, provider);
  if (codexAccountMode) dto.codexAccountMode = codexAccountMode;
  return dto as ProviderEditorProviderDTO;
}

/** The complete non-secret provider shape the raw GUI editor may round-trip. */
export function providerEditorConfigDTO(config: OcxConfig): ProviderEditorConfigDTO {
  const providers: Record<string, ProviderEditorProviderDTO> = Object.create(null);
  for (const [name, provider] of Object.entries(config.providers)) {
    providers[name] = providerEditorProviderDTO(name, provider);
  }
  return { defaultProvider: config.defaultProvider, providers };
}

/** Parse an editor snapshot; unknown, redacted, and derived fields fail closed. */
export function parseProviderEditorConfigDTO(value: unknown): ProviderEditorConfigParseResult {
  if (!isPlainDataRecord(value)) {
    return { ok: false, error: "provider editor config must be a plain object", code: "invalid_provider_editor_body" };
  }
  const rootKeys = Object.keys(value);
  if (rootKeys.length !== 2 || !Object.hasOwn(value, "defaultProvider") || !Object.hasOwn(value, "providers")) {
    return { ok: false, error: "provider editor config must contain only defaultProvider and providers", code: "invalid_provider_editor_body" };
  }
  if (typeof value.defaultProvider !== "string" || value.defaultProvider.trim() === "") {
    return { ok: false, error: "defaultProvider must be a non-empty string", code: "invalid_provider_editor_body" };
  }
  if (!isPlainDataRecord(value.providers)) {
    return { ok: false, error: "providers must be a plain object", code: "invalid_provider_editor_body" };
  }

  const providers: Record<string, ProviderEditorProviderDTO> = Object.create(null);
  for (const [name, provider] of Object.entries(value.providers)) {
    if (!isPlainDataRecord(provider)) {
      return { ok: false, error: `provider ${JSON.stringify(redactSecretString(name))} must be a plain object`, code: "invalid_provider_editor_body" };
    }
    const deniedField = Object.keys(provider).find(field =>
      !PROVIDER_CONFIG_FIELD_SET.has(field) || PROVIDER_EDITOR_DENIED_FIELD_SET.has(field));
    if (deniedField) {
      return {
        ok: false,
        error: `provider ${JSON.stringify(redactSecretString(name))} contains non-editable field ${JSON.stringify(redactSecretString(deniedField))}`,
        code: "invalid_provider_editor_field",
      };
    }
    providers[name] = structuredClone(provider) as ProviderEditorProviderDTO;
  }
  return {
    ok: true,
    value: { defaultProvider: value.defaultProvider, providers },
  };
}

/** Public dashboard DTO for config.json: provider entries with secrets stripped and documented fields exposed (including `modelCosts`). */
export function safeConfigDTO(config: OcxConfig): unknown {
  const editor = providerEditorConfigDTO(config);
  // A Remote Link Child reads this DTO passively (#9865): it never proves a Home credential, and
  // the web-search bridge URL loses userinfo and query like every other provider URL.
  const passive = isPassiveRead();
  const providers: Record<string, Record<string, unknown>> = {};
  for (const [name, provider] of Object.entries(config.providers)) {
    const dto: Record<string, unknown> = {
      ...editor.providers[name],
      hasApiKey: !!provider.apiKey,
      hasHeaders: !!provider.headers && Object.keys(provider.headers).length > 0,
      ...(provider.authMode === "oauth" ? { knownSubscriptionOAuth: oauthSubscriptionMaker({ ...provider, name }) !== undefined } : {}),
      ...(provider.authMode === "forward" ? { canonicalOpenAiForward: isCanonicalOpenAiForwardProvider(provider) } : {}),
    };
    if (passive && isPlainDataRecord(dto.webSearchBridge) && typeof dto.webSearchBridge.endpoint === "string") {
      dto.webSearchBridge = { ...dto.webSearchBridge, endpoint: publicProviderBaseUrl(dto.webSearchBridge.endpoint) };
    }
    const registry = getProviderRegistryEntry(name);
    const vertex = (provider.adapter === "google" && effectiveGoogleMode(name, provider) === "vertex")
      || (registry?.adapter === "google" && (provider.googleMode ?? registry.googleMode) === "vertex"
        && providerMatchesRegistryTransport(name, provider));
    if (vertex) {
      const key = provider.apiKey;
      dto.vertexCredentialKind = vertexConfiguredCredentialKind(key);
      if (!passive && (dto.vertexCredentialKind === "ambient" || dto.vertexCredentialKind === "marker")) {
        // Proof is reported only for the credential inference selects: an ambient row with
        // GOOGLE_CLOUD_API_KEY set sends that key, so an ADC token says nothing about it.
        try {
          const selection = selectVertexDiscoveryCredential(provider);
          if (selection.kind === "adc") dto.vertexCredentialVerified = vertexAdcCredentialVerified(gcpCredentialMarkerAccount(selection.marker));
        } catch { dto.vertexCredentialVerified = false; }
      }
    }
    if (name === "xai") {
      dto.xaiResponsesOptInState = xaiResponsesOptInState(provider);
    }
    const selection = initialModelSelection(provider);
    if (selection) dto.initialModelSelection = selection;
    providers[name] = dto;
  }
  return {
    port: config.port,
    hostname: config.hostname ?? "127.0.0.1",
    defaultProvider: config.defaultProvider,
    defaultModelAliases: config.defaultModelAliases,
    codexAutoStart: codexAutoStartEnabled(config),
    websockets: config.websockets,
    // The GUI's browser-open toggle reads and writes this; absent means the
    // historical auto-open behavior.
    oauthOpenBrowser: config.oauthOpenBrowser !== false,
    showCodexCredits: config.showCodexCredits === true,
    subscriptionReserve: config.subscriptionReserve,
    providers,
  };
}

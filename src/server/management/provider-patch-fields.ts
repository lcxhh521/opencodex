import {
  providerHeadersConfigError,
  requestPacingConfigError,
  upstreamHttpVersionConfigError,
} from "../../config";
import { applyProviderCatalogPatchFields } from "./provider-catalog-patch-fields";
import { applyProviderCompatPatchFields, providerOverwriteKeepsDestination, sampleProviderOverwrite } from "./provider-overwrite-carry";
import { providerMatchesRegistryTransport } from "../../providers/registry";
import { CODEX_FORWARD_BASE_URL, isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import { getProviderRegistryEntry } from "../../providers/registry";
import type { OcxConfig, OcxProviderConfig } from "../../types";
import { XAI_RESPONSES_OPT_IN_MODELS, XAI_RESPONSES_DEFAULT_VERSION } from "../../providers/xai-responses-opt-in";
import { isPlainRecord } from "./shared";

type ProviderPatchApplication =
  | { error: string }
  | {
      next: OcxProviderConfig;
      touched: boolean;
      editorTouched: boolean;
      enablingOpenAi: boolean;
      headersTouched: boolean;
    };

/**
 * Apply the recognized PATCH field mask onto a provider copy. The caller runs this once
 * for validation and again inside the config mutation lock against the newest provider,
 * so a concurrent PATCH cannot be erased by a save of a stale snapshot. Only synchronous
 * checks live here; the async destination probe stays in the route.
 */

export function applyProviderPatchFields(
  name: string,
  provider: OcxProviderConfig,
  rawBody: Record<string, unknown>,
  keys: string[],
  config: OcxConfig,
): ProviderPatchApplication {
  const next: OcxProviderConfig = { ...provider };
  let touched = false;
  let headersTouched = false;

  if (Object.hasOwn(rawBody, "disabled")) {
    if (typeof rawBody.disabled !== "boolean") return { error: "disabled must be a boolean" };
    if (rawBody.disabled && name === config.defaultProvider) {
      return { error: "cannot disable the default provider; set another default first" };
    }
    next.disabled = rawBody.disabled;
    touched = true;
  }
  if (Object.hasOwn(rawBody, "adapter")) {
    if (typeof rawBody.adapter !== "string" || !rawBody.adapter.trim()) return { error: "adapter must be a non-empty string" };
    next.adapter = rawBody.adapter.trim();
    touched = true;
  }
  if (Object.hasOwn(rawBody, "baseUrl")) {
    if (typeof rawBody.baseUrl !== "string" || !rawBody.baseUrl.trim()) return { error: "baseUrl must be a non-empty string" };
    next.baseUrl = rawBody.baseUrl.trim();
    touched = true;
  }
  if (Object.hasOwn(rawBody, "defaultModel")) {
    if (typeof rawBody.defaultModel !== "string") return { error: "defaultModel must be a string" };
    const dm = rawBody.defaultModel.trim();
    if (dm) next.defaultModel = dm;
    else delete next.defaultModel;
    touched = true;
  }
  for (const field of ["project", "location"] as const) {
    if (!Object.hasOwn(rawBody, field)) continue;
    const value = rawBody[field];
    if (typeof value !== "string") return { error: `${field} must be a string` };
    if (value.trim()) next[field] = value.trim();
    else delete next[field];
    touched = true;
  }
  if (Object.hasOwn(rawBody, "authMode")) {
    if (typeof rawBody.authMode !== "string") return { error: "authMode must be a string" };
    const mode = rawBody.authMode.trim();
    if (mode === "key" || mode === "forward" || mode === "oauth" || mode === "local") {
      next.authMode = mode;
      touched = true;
    } else if (mode === "") {
      delete next.authMode;
      touched = true;
    } else {
      return { error: "authMode must be key, forward, oauth, or local" };
    }
  }
  if (Object.hasOwn(rawBody, "apiKeyTransport")) {
    const transport = rawBody.apiKeyTransport;
    if (transport === "x-api-key" || transport === "bearer") {
      next.apiKeyTransport = transport;
      touched = true;
    } else if (transport === "") {
      delete next.apiKeyTransport;
      touched = true;
    } else {
      return { error: "apiKeyTransport must be x-api-key, bearer, or empty to clear" };
    }
  }
  if (Object.hasOwn(rawBody, "note")) {
    if (typeof rawBody.note !== "string") return { error: "note must be a string" };
    const note = rawBody.note.trim();
    if (note) next.note = note;
    else delete next.note;
    touched = true;
  }
  if (Object.hasOwn(rawBody, "allowPrivateNetwork")) {
    if (typeof rawBody.allowPrivateNetwork !== "boolean") return { error: "allowPrivateNetwork must be a boolean" };
    next.allowPrivateNetwork = rawBody.allowPrivateNetwork;
    touched = true;
  }
  if (Object.hasOwn(rawBody, "videoApi")) {
    const value = rawBody.videoApi;
    if (value === null || value === "") delete next.videoApi;
    else if (value === "xai" || value === "openai") next.videoApi = value;
    else return { error: "videoApi must be xai, openai, or null to clear" };
    touched = true;
  }
  if (Object.hasOwn(rawBody, "liveModels")) {
    if (typeof rawBody.liveModels !== "boolean") return { error: "liveModels must be a boolean" };
    next.liveModels = rawBody.liveModels;
    touched = true;
  }
  if (Object.hasOwn(rawBody, "annotateEmptyToolOutputs")) {
    const value = rawBody.annotateEmptyToolOutputs;
    if (value === null) {
      delete next.annotateEmptyToolOutputs;
    } else if (typeof value === "boolean") {
      next.annotateEmptyToolOutputs = value;
    } else {
      return { error: "annotateEmptyToolOutputs must be a boolean or null" };
    }
    touched = true;
  }
  if (Object.hasOwn(rawBody, "fastEnabled")) {
    const value = rawBody.fastEnabled;
    if (value === null) delete next.fastEnabled;
    else if (typeof value === "boolean") next.fastEnabled = value;
    else return { error: "fastEnabled must be a boolean or null" };
    touched = true;
  }
  if (Object.hasOwn(rawBody, "xaiResponsesOptIn")) {
    if (name !== "xai") return { error: "xaiResponsesOptIn is valid only for provider xai" };
    if (typeof rawBody.xaiResponsesOptIn !== "boolean") {
      return { error: "xaiResponsesOptIn must be a boolean" };
    }
    const modelAdapters = { ...(next.modelAdapters ?? {}) };
    for (const model of XAI_RESPONSES_OPT_IN_MODELS) {
      if (rawBody.xaiResponsesOptIn) modelAdapters[model] = "openai-responses";
      else modelAdapters[model] = "openai-chat";
    }
    if (Object.keys(modelAdapters).length > 0) next.modelAdapters = modelAdapters;
    else delete next.modelAdapters;
    next.xaiResponsesDefaultVersion = Math.max(next.xaiResponsesDefaultVersion ?? 0, XAI_RESPONSES_DEFAULT_VERSION);
    touched = true;
  }
  if (Object.hasOwn(rawBody, "requestPacing")) {
    const value = rawBody.requestPacing;
    if (value === null) {
      delete next.requestPacing;
    } else {
      if (!isPlainRecord(value)) return { error: "requestPacing must be a plain object or null" };
      const pacingError = requestPacingConfigError(value);
      if (pacingError) return { error: pacingError };
      // `requestPacingConfigError` is the runtime narrowing boundary above; keep the
      // assertion explicit because a generic plain record cannot express `enabled`.
      next.requestPacing = structuredClone(value) as unknown as OcxProviderConfig["requestPacing"];
    }
    touched = true;
  }
  if (Object.hasOwn(rawBody, "upstreamHttpVersion")) {
    const value = rawBody.upstreamHttpVersion;
    if (value === null || value === "") {
      delete next.upstreamHttpVersion;
    } else {
      const versionError = upstreamHttpVersionConfigError(value);
      if (versionError) return { error: versionError };
      // `upstreamHttpVersionConfigError` is the shared write boundary; the assertion is
      // explicit because the incoming value is an unknown JSON scalar.
      next.upstreamHttpVersion = value as OcxProviderConfig["upstreamHttpVersion"];
    }
    touched = true;
  }
  if (Object.hasOwn(rawBody, "upstreamWebsocket")) {
    if (typeof rawBody.upstreamWebsocket !== "boolean") return { error: "upstreamWebsocket must be a boolean" };
    next.upstreamWebsocket = rawBody.upstreamWebsocket;
    touched = true;
  }
  // The Models page edits the catalog hints in place; keep them on the existing
  // provider mutation path so validation, cache invalidation, and convergence stay unified (#1073).
  const catalog = applyProviderCatalogPatchFields(name, provider, next, rawBody);
  if ("error" in catalog) return catalog;
  if (catalog.touched) touched = true;
  // The reasoning-replay lists, foldDeveloperRoleToSystem and reasoningWireFormat (#5563).
  const compat = applyProviderCompatPatchFields(rawBody, next, name);
  if ("error" in compat) return { error: compat.error };
  if (compat.touched) touched = true;

  // headers is the one object-valued field in the mask. PATCH semantics merge it
  // shallowly into the existing block so a single fingerprint header can be added
  // without wiping the rest; null or an empty object clears user-managed headers.
  if (Object.hasOwn(rawBody, "headers")) {
    const headersValue = rawBody.headers;
    if (headersValue === null || (isPlainRecord(headersValue) && Object.keys(headersValue).length === 0)) {
      // Registry-owned static metadata (e.g. meta-muse's x-api-version marker)
      // is not user-managed: restoring it keeps the upstream transport intact after a
      // clear instead of deleting the whole block.
      const entry = getProviderRegistryEntry(name);
      if (entry?.staticHeaders && providerMatchesRegistryTransport(name, next)) {
        next.headers = { ...entry.staticHeaders };
      } else {
        delete next.headers;
      }
    } else {
      if (!isPlainRecord(headersValue)) return { error: "headers must be an object" };
      const headersError = providerHeadersConfigError(headersValue);
      if (headersError) return { error: headersError };
      // Header names are case-insensitive on the wire. Drop any existing key whose
      // lowercase name collides with an incoming one, or Headers normalization would
      // send a combined "x-custom: v1, v2" value upstream.
      const incoming = new Map(
        Object.entries(headersValue as Record<string, string>).map(([key, value]) => [key.toLowerCase(), [key, value] as const]),
      );
      const merged: Record<string, string> = {};
      for (const [key, value] of Object.entries(next.headers ?? {})) {
        if (!incoming.has(key.toLowerCase())) merged[key] = value;
      }
      for (const [key, value] of incoming.values()) merged[key] = value;
      next.headers = merged;
    }
    touched = true;
    headersTouched = true;
  }

  if (!touched) return { error: "no recognized fields to update" };

  // A disabled-only toggle preserves the v2 fast lane for non-openai providers: it changes
  // routing eligibility, not the provider shape. Re-enabling `openai` is different — a
  // malformed disabled row must not come back online unchanged, so canonicalize/reject
  // against the same built-in gate used by mode PATCH and POST.
  const editorTouched = keys.some(key => key !== "disabled");
  const enablingOpenAi = name === "openai"
    && Object.hasOwn(rawBody, "disabled")
    && rawBody.disabled === false
    && provider.disabled === true;
  if (!editorTouched && enablingOpenAi) {
    if (!isCanonicalOpenAiForwardProvider(next)) {
      return { error: "provider openai must be the canonical built-in provider" };
    }
    // Persist the byte-identical canonical URL so config.ts startup checks (case-sensitive)
    // accept the row after we fill mode. Equivalent hosts like CHATGPT.com/:443 normalize here.
    next.baseUrl = CODEX_FORWARD_BASE_URL;
    // Fill missing mode so a disabled canonical row becomes a complete live openai entry.
    if (next.codexAccountMode !== "pool" && next.codexAccountMode !== "direct") {
      next.codexAccountMode = "pool";
    }
    if (next.disabled === false) delete next.disabled;
    // Canonical openai never uses private-network opt-in; drop a stale flag that
    // was ignored for the DNS probe so it cannot linger on the live row.
    delete next.allowPrivateNetwork;
  }
  if (next.modelCapabilityProbes && !providerOverwriteKeepsDestination(next, provider, sampleProviderOverwrite(rawBody))) {
    delete next.modelCapabilityProbes;
  }
  return { next, touched, editorTouched, enablingOpenAi, headersTouched };
}


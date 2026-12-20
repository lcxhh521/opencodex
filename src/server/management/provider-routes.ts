import { cleanupRemovedGcpCredentials, providerGcpCredentialMarkers } from "../../providers/gcp-credential-cleanup";
import { removeProviderWithGcpCredentials } from "./provider-gcp-credential-routes";
import { isDeepStrictEqual } from "node:util";
import { handleProviderListRoute } from "./provider-list-route";
import { handleProviderReloadRoute } from "./provider-reload-route";
import {
  hasOwnProvider,
  isValidProviderName,
  saveConfigPreservingClaudeCode,
} from "../../config";
import { releaseRemovedProviderCredentials } from "./provider-credential-release";
import { captureModelsOAuthTarget, mayResolveModelsOAuth, modelsOAuthTargetMatches } from "../../oauth/model-discovery-auth";
import { reconcileLiveStateStores } from "../../lib/state-store-registrations";
import { ProviderOutboundPolicyError, providerOutboundGet, providerOutboundPost, providerRedirectError } from "../../lib/provider-outbound";
import { fetchCursorUsableModels } from "../../adapters/cursor/live-models";
import { fetchDevinUsableModels } from "../../adapters/devin/live-models";
import { resolveDevinApiBaseUrl } from "../../oauth/devin/api-base";
import { parseAntigravityAvailableModels } from "../../providers/antigravity-models";
import {
  dropStaleEditorProbeProvenance,
} from "./provider-overwrite-carry";
import { shadowInterceptProviderDependency } from "./shadow-call-validation";
import { deriveProviderPresets } from "../../providers/derive";
import { initializeProviderModelSelection } from "../../providers/initial-model-selection";
import { invalidModelDiscoveryHint } from "../../providers/model-discovery-diagnostic";
import {
  extractModelEnvelopeRows,
  extractProviderModelItems,
  isRegistryModelDiscoveryUrl,
  readBoundedDiscoveryJson,
  resolveProviderModelDiscovery,
} from "../../providers/model-discovery";
import {
  buildVertexProviderModelsRequest,
  collectVertexPublisherModelPages,
  countDiscoveryResponseBytes,
  extractGoogleNativeModelItems,
  resolveVertexDiscoveryAuth,
  vertexDiscoveryAuthIsCurrent,
  vertexDiscoveryDeadline,
  type VertexDiscoveryAuth,
} from "../../providers/google-vertex-model-discovery";
import { isXaiGrokOAuth, readXaiLegacyPrivacyError, XAI_LEGACY_PRIVACY_MESSAGE } from "../../providers/xai-privacy-mode";
import { fetchProviderQuotaReports } from "../../providers/quota";
import { listPassiveKeyLimits } from "../../providers/passive-key-observation";
import { providerRoutingQuota } from "./provider-routing-quota";
import { probeJevDecisionProvider } from "../../combos/jev";
import { comboDependsOnProviderRoute } from "./decision-model-validation";
import { handleProviderKeyPacingRoutes } from "./provider-key-pacing-routes";
import { clearModelCache } from "../../codex/model-cache";
import { DEFAULT_PROVIDER_CONTEXT_CAP, globalContextCapValue, providerContextCaps, selectedProviderContextCaps, forgetProviderContextCap, setAllProviderContextCaps, setGlobalContextCapValue, setProviderContextCap } from "../../providers/context-cap";
import { getProviderRegistryEntry } from "../../providers/registry";
import type { OcxConfig, OcxProviderConfig } from "../../types";
import {
  jsonResponse,
  parseProviderEditorConfigDTO,
  providerEditorConfigDTO,
  providerManagementConfigError,
  type ProviderEditorConfigDTO,
} from "../auth-cors";
import { codexDaybreakModelOptionsResponse } from "./provider-capability-config";
import {
  LOCAL_PROVIDER_RELOAD_PATH,
} from "../../lib/local-provider-reload-contract";
import { redactSecretString } from "../../lib/redact";
import { dropProviderCustomModels } from "../../providers/provider-id-rewrite";

import { isPlainRecord } from "./shared";
import type { ManagementContext } from "./context";
import { readManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";
import { anthropicInstancePublicationError, mergeProviderEditorRow } from "./provider-instance-ownership";



import { handleProviderCreateRoute } from "./provider-create-route";
import { handleProviderPatchRoute } from "./provider-patch-route";
import { handleProviderReplaceRoute } from "./provider-replace-route";
import { handleProviderTestRoute } from "./provider-test-route";
import { handleProviderContextCapRoutes } from "./provider-context-cap-routes";

export async function handleProviderRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog } = ctx;

  if (url.pathname === "/api/provider-quotas" && req.method === "GET") {
    const forceRefresh = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";
    const snapshot = await fetchProviderQuotaReports(config, forceRefresh);
    const now = Date.now();
    return jsonResponse({
      ...snapshot,
      passiveKeyLimits: listPassiveKeyLimits(config),
      reports: snapshot.reports.map(report => ({
        ...report,
        routingQuota: providerRoutingQuota(config, report.provider, now),
      })),
    });
  }

  const keyPacingResponse = handleProviderKeyPacingRoutes(ctx);
  if (keyPacingResponse) return keyPacingResponse;

  if (url.pathname === "/api/providers/daybreak-models" && req.method === "GET") return jsonResponse(await codexDaybreakModelOptionsResponse(config), 200, req, config);
  if (url.pathname === "/api/providers" && req.method === "GET") {
    return handleProviderListRoute(ctx);
  }

  if (url.pathname === LOCAL_PROVIDER_RELOAD_PATH && req.method === "POST") {
    return handleProviderReloadRoute(ctx);
  }

  if (url.pathname === "/api/providers" && req.method === "POST") {
    return handleProviderCreateRoute(ctx);
  }

  if (url.pathname === "/api/providers" && req.method === "PATCH") {
    return handleProviderPatchRoute(ctx);
  }

  if (url.pathname === "/api/providers" && req.method === "PUT") {
    return handleProviderReplaceRoute(ctx);
  }
  if (url.pathname === "/api/providers/openrouter-endpoints" && req.method === "GET") {
    return (await import("./openrouter-endpoints-route")).handleOpenRouterEndpointsRoute(ctx);
  }
  if (url.pathname === "/api/providers/test-completion" && req.method === "POST") return (await import("./provider-completion-test")).handleProviderCompletionTestRoute(ctx);
  if (url.pathname === "/api/providers/probe-capabilities" && req.method === "POST") return (await import("./provider-capability-probe")).handleProviderCapabilityProbeRoute(ctx);

  // Lightweight connectivity probe: perform the provider's live /models fetch DIRECTLY and
  // report only real upstream evidence. The catalog aggregate (fetchAllModels) deliberately
  // hides fetch failures behind stale/static fallbacks, so a catalog-presence check would
  // let a static-catalog provider with a fake key "pass" — this endpoint never uses it.
  if (url.pathname === "/api/providers/test" && req.method === "POST") {
    return handleProviderTestRoute(ctx);
  }

  if (url.pathname === "/api/providers" && req.method === "DELETE") {
    const name = url.searchParams.get("name")?.trim();
    if (!name || !isValidProviderName(name) || !hasOwnProvider(config.providers, name)) return jsonResponse({ error: "unknown provider" }, 404);
    // Config validation requires a default provider. Reassigning before deletion keeps
    // the persisted config valid and makes removal of the current default a one-step UI
    // operation. Prefer the first remaining *enabled* provider so DELETE cannot leave a
    // disabled default that setDefault / disable already refuse. Object-key order is the
    // documented configuration order and is stable through JSON persistence.
    const fallbackDefault = name === config.defaultProvider
      ? Object.entries(config.providers)
        .find(([provider, providerConfig]) => provider !== name && providerConfig.disabled !== true)
        ?.[0]
      : undefined;
    if (name === config.defaultProvider && !fallbackDefault) {
      return jsonResponse({
        error: "cannot delete the default provider when no enabled replacement remains",
        code: "last_provider",
      }, 409);
    }
    const dependentCombos = Object.entries(config.combos ?? {})
      .filter(([, combo]) => comboDependsOnProviderRoute(config, combo, name))
      .map(([id]) => id)
      .sort((a, b) => a.localeCompare(b));
    if (dependentCombos.length > 0) {
      return jsonResponse({
        error: `cannot delete provider "${name}" while combos depend on it`,
        code: "provider_has_dependent_combos",
        combos: dependentCombos,
      }, 409);
    }
    const { saveConfigPreservingClaudeCode: save } = await import("../../config");
    // Deleting still succeeds; the response names the shadow-call target left without a provider.
    const shadowDependency = shadowInterceptProviderDependency(config, name);
    const droppedCustomModels = removeProviderWithGcpCredentials(config, name, fallbackDefault, save);
    await releaseRemovedProviderCredentials(config, name);
    reconcileLiveStateStores();
    const { clearModelCache: clearCache } = await import("../../codex/model-cache");
    clearCache(name);
    const catalogRefresh = await convergeCodexCatalog();
    return jsonResponse({
      success: true,
      ...(fallbackDefault ? { defaultProvider: fallbackDefault } : {}),
      ...(droppedCustomModels > 0 ? { droppedCustomModels } : {}),
      ...(shadowDependency ? { dependentShadowIntercept: shadowDependency } : {}),
      catalogRefresh,
    });
  }

  if (url.pathname === "/api/provider-context-caps" && (req.method === "GET" || req.method === "PUT")) {
    return handleProviderContextCapRoutes(ctx);
  }


  // The standalone Vite GUI consumes these canonical registry presets through the API.
  if (url.pathname === "/api/provider-presets" && req.method === "GET") {
    return jsonResponse({ providers: deriveProviderPresets() });
  }
  return null;
}

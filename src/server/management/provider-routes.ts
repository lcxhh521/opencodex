import { handleProviderDeleteRoute } from "./provider-delete-route";
import { handleProviderListRoute } from "./provider-list-route";
import { handleProviderReloadRoute } from "./provider-reload-route";
import { deriveProviderPresets } from "../../providers/derive";
import {
  type VertexDiscoveryAuth,
} from "../../providers/google-vertex-model-discovery";
import { fetchProviderQuotaReports } from "../../providers/quota";
import { listPassiveKeyLimits } from "../../providers/passive-key-observation";
import { providerRoutingQuota } from "./provider-routing-quota";
import { handleProviderKeyPacingRoutes } from "./provider-key-pacing-routes";
import type { OcxConfig, OcxProviderConfig } from "../../types";
import {
  jsonResponse,
  type ProviderEditorConfigDTO,
} from "../auth-cors";
import { codexDaybreakModelOptionsResponse } from "./provider-capability-config";
import {
  LOCAL_PROVIDER_RELOAD_PATH,
} from "../../lib/local-provider-reload-contract";

import type { ManagementContext } from "./context";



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
    return handleProviderDeleteRoute(ctx);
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

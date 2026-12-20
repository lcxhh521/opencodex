import { handleUpdateManagementRoutes } from "./update-management-routes";
import { syncEnabledClientIntegrations } from "./config-client-sync";
export { syncEnabledClientIntegrations };
import { handleConfigSyncRoute } from "./config-sync-route";
import { handleHostMaintenanceRoutes } from "./host-maintenance-routes";
import { WindowsSecretAclSettleTimeoutError } from "../../lib/windows-secret-acl";
import { loadConfig } from "../../config";
import { handleSidecarSettingsRoutes } from "./sidecar-settings-routes";
import { handleShadowCallSettingsRoutes } from "./shadow-call-settings-routes";
import { handleAutoReviewSettingsRoutes } from "./auto-review-settings-routes";
import { handleSettingsPutRoute } from "./settings-put-route";
import { handleSettingsGetRoute } from "./settings-get-route";
import { providerHasStoredApiKey } from "../../providers/api-keys";
import { OcxConfig } from "../../types";
import { jsonResponse, safeConfigDTO } from "../auth-cors";
import { withProviderCatalogCapabilityDTO } from "./provider-capability-config";
import { ManagementContext } from "./context";
import { readManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";

export function quotaAutoRefreshSettings(config: OcxConfig) {
  return Object.fromEntries(Object.entries(config.codexQuotaAutoRefresh ?? {}).map(([id, setting]) => [
    id,
    { fiveHour: setting.fiveHour === true, weekly: setting.weekly === true },
  ]));
}

/** The complete shadow-call settings body shared by GET and a successful PUT. */

/** One client's outcome from a fan-out sync. Absent from the list means "left alone". */
export async function handleConfigRoutes(ctx: ManagementContext): Promise<Response | null> {
  try { return await handleConfigRoutesImpl(ctx); }
  catch (error) {
    if (!(error instanceof WindowsSecretAclSettleTimeoutError)) throw error;
    return jsonResponse({ error: "Could not save settings", code: "write_failed", diagnostic: { stage: "ca", cause: "ETIMEDOUT" } }, 500);
  }
}

async function handleConfigRoutesImpl(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, convergeCodexCatalog } = ctx;
  if (url.pathname === "/api/config" && req.method === "GET") {
    const dto = safeConfigDTO(config) as { providers: Record<string, Record<string, unknown>> };
    for (const [name, provider] of Object.entries(config.providers)) {
      const publicProvider = dto.providers[name];
      if (publicProvider) publicProvider.hasApiKey = providerHasStoredApiKey(provider);
    }
    return jsonResponse(withProviderCatalogCapabilityDTO(dto, config));
  }

  if (url.pathname === "/api/config" && req.method === "PUT") {
    return jsonResponse({ error: "Full config PUT is disabled. Use /api/providers POST for provider changes." }, 405);
  }

  if (url.pathname === "/api/settings" && req.method === "GET") {
    return handleSettingsGetRoute(ctx);
  }


  if (url.pathname === "/api/startup-health"
    || url.pathname === "/api/startup-action"
    || url.pathname === "/api/windows-tray") {
    return handleHostMaintenanceRoutes(ctx);
  }

  if (url.pathname === "/api/settings" && req.method === "PUT") {
    return handleSettingsPutRoute(ctx);
  }

  if (url.pathname === "/api/diagnostics/project-config" && req.method === "GET") {
    const { getCachedProjectConfigDiagnostics } = await import("../../codex/project-config-warnings");
    const { warnings, grouped } = getCachedProjectConfigDiagnostics();
    return jsonResponse({ warnings, grouped });
  }

  if (url.pathname === "/api/sync" && req.method === "POST") {
    return handleConfigSyncRoute(ctx);
  }

  if (url.pathname === "/api/update/check"
    || url.pathname === "/api/update/run"
    || url.pathname === "/api/update/status") {
    return handleUpdateManagementRoutes(ctx);
  }

  if (url.pathname === "/api/sidecar-settings") {
    return handleSidecarSettingsRoutes(ctx);
  }

  if (url.pathname === "/api/shadow-call-settings") {
    return handleShadowCallSettingsRoutes(ctx);
  }


  if (url.pathname === "/api/auto-review-settings" || url.pathname === "/api/auto-review-settings/effective") {
    return handleAutoReviewSettingsRoutes(ctx);
  }

  return null;
}

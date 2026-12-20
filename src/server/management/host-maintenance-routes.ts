/**
 * Startup health, startup install actions, and the Windows tray.
 * The other config routes stay in config-routes.ts.
 */
import { jsonResponse } from "../auth-cors";
import { getCachedStartupHealth, invalidateStartupHealthCache } from "../startup-health-cache";
import { runStartupInstallAction, type StartupInstallAction } from "../startup-action-control";
import { runWindowsTrayAction } from "../windows-tray-control";
import { readManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";
import type { ManagementContext } from "./context";

export async function handleHostMaintenanceRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps } = ctx;
  const readStartupHealth = deps.getCachedStartupHealth ?? getCachedStartupHealth;
    if (url.pathname === "/api/startup-health" && req.method === "GET") {
      return jsonResponse(await readStartupHealth(config));
    }

    if (url.pathname === "/api/startup-action" && req.method === "POST") {
      let body: { action?: unknown; repair?: unknown };
      try { body = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
      if (!body || !["install-service", "install-shim"].includes(String(body.action))) {
        return jsonResponse({ error: "action must be install-service or install-shim" }, 400);
      }
      if (body.repair !== undefined && typeof body.repair !== "boolean") {
        return jsonResponse({ error: "repair must be a boolean when provided" }, 400);
      }
      try {
        const action = body.action as StartupInstallAction;
        const repair = body.repair === true;
        const result = await (deps.runStartupInstallAction ?? runStartupInstallAction)(action, { repair });
        invalidateStartupHealthCache();
        return jsonResponse({ ok: true, action, repair, message: result.message });
      } catch (error) {
        return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 500);
      }
    }

    if (url.pathname === "/api/windows-tray" && req.method === "GET") {
      if (process.platform !== "win32") return jsonResponse({ supported: false, installed: false, running: false, stale: false, summary: `unsupported on ${process.platform}` });
      try {
        return jsonResponse(await runWindowsTrayAction("status"));
      } catch (error) {
        return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 500);
      }
    }

    if (url.pathname === "/api/windows-tray" && req.method === "POST") {
      let body: { action?: unknown };
      try { body = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
      if (!body || !["install", "start", "stop", "uninstall"].includes(String(body.action))) {
        return jsonResponse({ error: "action must be install, start, stop, or uninstall" }, 400);
      }
      if (process.platform !== "win32") return jsonResponse({ error: "Windows tray is only supported on Windows" }, 400);
      try {
        const status = await runWindowsTrayAction(body.action as "install" | "start" | "stop" | "uninstall");
        return jsonResponse({ ok: true, status });
      } catch (error) {
        return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 500);
      }
    }
  return null;
}

/**
 * Auto-review settings. The other config routes stay in config-routes.ts.
 */
import { getConfigDir as configRoot, withConfigDirHardeningSettled as settleConfigRoot } from "../../config/paths";
import { captureConfigTopLevelRollback } from "../../config/rebase-provenance";
import { saveConfigPreservingClaudeCode } from "../../config";
import { autoReviewOverrideConfigError } from "../../config/provider-validation";
import { ConfigWritePublishedError } from "../../config/persist-unlocked";
import { jsonResponse } from "../auth-cors";
import { isPlainRecord } from "./shared";
import type { ManagementContext } from "./context";
import { readManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";

export async function handleAutoReviewSettingsRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, convergeCodexCatalog } = ctx;
  if (url.pathname === "/api/auto-review-settings" && req.method === "GET") {
    const override = config.autoReviewOverride ?? {};
    return jsonResponse({ enabled: override.enabled === true, model: override.model?.trim() ?? "" });
  }

  // #9489: the reviewer each synced catalog row resolves to and the setting that supplies it,
  // computed by the catalog writer's own resolution. Read-only; the selectors are catalog slugs.
  if (url.pathname === "/api/auto-review-settings/effective" && req.method === "GET") {
    const [{ readCurrentCodexCatalog }, { describeAutoReviewModels }] = await Promise.all([
      import("../../codex/catalog/bundled"),
      import("../../codex/catalog/auto-review"),
    ]);
    const rows = describeAutoReviewModels(readCurrentCodexCatalog()?.models, config);
    return jsonResponse({ rows, selectors: rows.map(row => row.slug) });
  }

  if (url.pathname === "/api/auto-review-settings" && req.method === "PUT") {
    let raw: unknown;
    try { raw = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    if (!isPlainRecord(raw)) return jsonResponse({ error: "body must be a JSON object" }, 400);
    const body = raw as { enabled?: unknown; model?: unknown };
    const shapeError = autoReviewOverrideConfigError(body, "body");
    if (shapeError) return jsonResponse({ error: shapeError }, 400);
    await settleConfigRoot(configRoot(), () => {
      const rollback = captureConfigTopLevelRollback(config, ["autoReviewOverride"]);
      try {
        config.autoReviewOverride = { ...config.autoReviewOverride };
        if (typeof body.enabled === "boolean") config.autoReviewOverride.enabled = body.enabled;
        if (typeof body.model === "string") {
          const trimmed = body.model.trim();
          if (trimmed === "") delete config.autoReviewOverride.model;
          else config.autoReviewOverride.model = trimmed;
        }
        (deps.saveConfigPreservingClaudeCode ?? saveConfigPreservingClaudeCode)(config);
      } catch (error) {
        if (!(error instanceof ConfigWritePublishedError)) rollback();
        throw error;
      }
    });
    // The catalog carries the reviewer stamps, so the new selector has to reach it now; the
    // disposition travels in the body like every other catalog-affecting route.
    const catalogRefresh = await convergeCodexCatalog();
    const override = config.autoReviewOverride ?? {};
    return jsonResponse({ ok: true, enabled: override.enabled === true, model: override.model ?? "", catalogRefresh });
  }
  return null;
}

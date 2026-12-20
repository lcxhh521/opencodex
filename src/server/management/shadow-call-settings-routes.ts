/**
 * GET and PUT /api/shadow-call-settings. Config routes keep the other settings surfaces.
 */
import { getConfigDir as configRoot, withConfigDirHardeningSettled as settleConfigRoot } from "../../config/paths";
import { captureConfigTopLevelRollback } from "../../config/rebase-provenance";
import { saveConfigPreservingClaudeCode } from "../../config";
import { isDefaultShadowSourceModels, shadowSourceModelOptions, shadowSourceModels } from "../../lib/shadow-call";
import type { OcxConfig } from "../../types";
import {
  normalizeShadowCallSourceModels,
  shadowCallFollowConversationError,
  shadowCallSourceModelsError,
  shadowCallTargetError,
} from "./shadow-call-validation";
import { ConfigWritePublishedError } from "../../config/persist-unlocked";
import { jsonResponse } from "../auth-cors";
import { isPlainRecord } from "./shared";
import type { ManagementContext } from "./context";
import { readManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";

function shadowCallSettingsResponse(config: OcxConfig) {
  const sci = config.shadowCallIntercept ?? {};
  return {
    enabled: sci.enabled === true,
    model: sci.model ?? "",
    sourceModels: shadowSourceModels(sci.sourceModels),
    sourceModelOptions: shadowSourceModelOptions(sci.sourceModels),
    followConversation: { ...sci.followConversation },
  };
}


export async function handleShadowCallSettingsRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps } = ctx;
  if (url.pathname === "/api/shadow-call-settings" && req.method === "GET") {
    return jsonResponse(shadowCallSettingsResponse(config));
  }

  if (url.pathname === "/api/shadow-call-settings" && req.method === "PUT") {
    let raw: unknown;
    try { raw = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    if (!isPlainRecord(raw)) return jsonResponse({ error: "body must be a JSON object" }, 400);
    const body = raw as { enabled?: unknown; model?: unknown; sourceModels?: unknown; followConversation?: unknown };
    if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
      return jsonResponse({ error: "enabled must be a boolean" }, 400);
    }
    if (body.model !== undefined && typeof body.model !== "string") {
      return jsonResponse({ error: "model must be a string" }, 400);
    }
    const refusal = await settleConfigRoot(configRoot(), () => {
      const sourceModelsError = body.sourceModels === undefined ? null : shadowCallSourceModelsError(body.sourceModels);
      if (sourceModelsError) {
        return jsonResponse({ error: sourceModelsError, code: "shadow_call_source_invalid" }, 400);
      }
      // null clears the map; an object replaces it whole (#9096).
      const followConversationError = body.followConversation === undefined || body.followConversation === null
        ? null : shadowCallFollowConversationError(config, body.followConversation);
      if (followConversationError) {
        return jsonResponse({ error: followConversationError, code: "shadow_call_follow_invalid" }, 400);
      }
      const nextSourceModels = body.sourceModels === undefined
        ? undefined
        : normalizeShadowCallSourceModels(body.sourceModels as string[]);
      const candidateModel = typeof body.model === "string"
        ? body.model
        : body.enabled === true || body.sourceModels !== undefined
          ? config.shadowCallIntercept?.model
          : undefined;
      const targetError = shadowCallTargetError(config, candidateModel, nextSourceModels ?? config.shadowCallIntercept?.sourceModels);
      if (targetError) {
        return jsonResponse({ error: targetError, code: "shadow_call_target_invalid" }, 400);
      }
      const rollback = captureConfigTopLevelRollback(config, ["shadowCallIntercept"]);
      try {
        config.shadowCallIntercept = { ...config.shadowCallIntercept };
        if (typeof body.enabled === "boolean") config.shadowCallIntercept.enabled = body.enabled;
        if (typeof body.model === "string") {
          if (body.model === "") delete config.shadowCallIntercept.model;
          else config.shadowCallIntercept.model = body.model;
        }
        if (nextSourceModels) {
          // Drop a list that merely restates the built-in set, so future client
          // versions can move the defaults without pinning them here.
          if (isDefaultShadowSourceModels(nextSourceModels)) delete config.shadowCallIntercept.sourceModels;
          else config.shadowCallIntercept.sourceModels = nextSourceModels;
        }
        if (body.followConversation !== undefined) {
          const followConversation = (body.followConversation ?? {}) as Record<string, string>;
          if (Object.keys(followConversation).length === 0) delete config.shadowCallIntercept.followConversation;
          else config.shadowCallIntercept.followConversation = { ...followConversation };
        }
        (deps.saveConfigPreservingClaudeCode ?? saveConfigPreservingClaudeCode)(config);
      } catch (error) {
        if (!(error instanceof ConfigWritePublishedError)) rollback();
        throw error;
      }
      return null;
    });
    if (refusal) return refusal;
    return jsonResponse({ ok: true, ...shadowCallSettingsResponse(config) });
  }

  return null;
}

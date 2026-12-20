/**
 * Injection model read, suggestion, and save.
 */
import { getConfigDir as configRoot, withConfigDirHardeningSettled as settleConfigRoot } from "../../config/paths";
import { isPassiveRead } from "../../lib/passive-read";
import { localAcpProvidersUnattendedTargetIssues } from "../../config/schema/vibe-acp-references";
import { deleteConfigTopLevelKey, multiAgentGuidanceEnabled, saveConfigPreservingClaudeCode, subagentDefaultSyncEffective } from "../../config";
import type { OcxConfig } from "../../types";
import { jsonResponse } from "../auth-cors";
import { fetchInitializedModels as fetchAllModels } from "./shared";
import { readManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";
import { injectionModelOptions, injectionModelView } from "./agent-settings-routes";
import type { ManagementContext } from "./context";

export async function handleInjectionModelRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, convergeCodexCatalog } = ctx;
  if (url.pathname === "/api/injection-model" && req.method === "GET") {
    return jsonResponse(await injectionModelView(config, isPassiveRead() ? null : await fetchAllModels(config)));
  }

  if (url.pathname === "/api/injection-model/suggest" && req.method === "POST") {
    let body: unknown;
    try { body = await readManagementJsonBody(req); } catch (error) {
      rethrowManagementBodyTooLarge(error);
      return jsonResponse({ error: "invalid JSON body" }, 400);
    }
    const { work, model } = (body ?? {}) as { work?: unknown; model?: unknown };
    const { ROLE_INSTRUCTIONS_EXCERPT_CHARS } = await import("../../codex/role-sizing");
    if (typeof work !== "string" || work.trim() === "" || work.length > ROLE_INSTRUCTIONS_EXCERPT_CHARS) {
      return jsonResponse({ error: `work must be a nonblank string of at most ${ROLE_INSTRUCTIONS_EXCERPT_CHARS} characters`, code: "invalid_work" }, 400);
    }
    if (model !== undefined && typeof model !== "string") {
      return jsonResponse({ error: "model must be a string", code: "invalid_model" }, 400);
    }
    const { proposeDelegationModel, NoSizingModelError } = await import("./codex-role-auto-assign");
    const models = await (deps.fetchAllModels ?? fetchAllModels)(config);
    try {
      return jsonResponse(await proposeDelegationModel({
        config,
        work: work.trim(),
        offered: (await injectionModelOptions(config, models)).map(option => option.namespaced),
        ...(typeof model === "string" ? { sizingModel: model } : {}),
        models,
        ...(deps.completeCodexRoleSizing ? { completeRoleSizing: deps.completeCodexRoleSizing } : {}),
      }));
    } catch (error) {
      if (error instanceof NoSizingModelError) return jsonResponse({ error: error.message, code: "no_sizing_model" }, 409);
      throw error;
    }
  }

  if (url.pathname === "/api/injection-model" && req.method === "PUT") {
    let parsedBody: unknown;
    try { parsedBody = await readManagementJsonBody(req); } catch (error) {
      rethrowManagementBodyTooLarge(error);
      return jsonResponse({ error: "invalid JSON body" }, 400);
    }
    if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
      return jsonResponse({ error: "body must be a JSON object" }, 400);
    }
    const body = parsedBody as {
      multiAgentGuidanceEnabled?: unknown;
      syncCodexSubagentDefaults?: unknown;
      model?: unknown;
      effort?: unknown;
      prompt?: unknown;
    };
    const { isCodexReasoningEffort } = await import("../../reasoning-effort");

    let nextEnabled: OcxConfig["multiAgentGuidanceEnabled"];
    let nextSyncCodexSubagentDefaults: boolean | undefined;
    let nextModel: OcxConfig["injectionModel"];
    let nextEffort: OcxConfig["injectionEffort"];
    let nextPrompt: OcxConfig["injectionPrompt"];

    if ("multiAgentGuidanceEnabled" in body) {
      if (typeof body.multiAgentGuidanceEnabled !== "boolean") {
        return jsonResponse({ error: "multiAgentGuidanceEnabled must be a boolean" }, 400);
      }
      nextEnabled = body.multiAgentGuidanceEnabled;
    }
    if ("syncCodexSubagentDefaults" in body) {
      if (typeof body.syncCodexSubagentDefaults !== "boolean") {
        return jsonResponse({ error: "syncCodexSubagentDefaults must be a boolean" }, 400);
      }
      nextSyncCodexSubagentDefaults = body.syncCodexSubagentDefaults;
    }
    if ("model" in body) {
      if (body.model === null || body.model === "") nextModel = undefined;
      else if (typeof body.model === "string" && body.model.trim().length > 0) nextModel = body.model;
      else return jsonResponse({ error: "model must be a nonblank string or null" }, 400);
    }
    if ("effort" in body) {
      if (body.effort === null || body.effort === "") nextEffort = undefined;
      else if (typeof body.effort === "string" && isCodexReasoningEffort(body.effort)) {
        nextEffort = body.effort;
      } else {
        return jsonResponse({ error: `unknown reasoning effort "${String(body.effort)}"` }, 400);
      }
    }
    if ("prompt" in body) {
      if (typeof body.prompt === "string" && body.prompt.trim().length > 0) nextPrompt = body.prompt;
      else if (body.prompt === null || body.prompt === "") nextPrompt = undefined;
      else return jsonResponse({ error: "prompt must be a string or null" }, 400);
    }
    const refusal = await settleConfigRoot(configRoot(), () => {
      if (!("multiAgentGuidanceEnabled" in body)) nextEnabled = config.multiAgentGuidanceEnabled;
      if (!("syncCodexSubagentDefaults" in body)) nextSyncCodexSubagentDefaults = subagentDefaultSyncEffective(config);
      if (!("model" in body)) nextModel = config.injectionModel;
      if (!("effort" in body)) nextEffort = config.injectionEffort;
      if (!("prompt" in body)) nextPrompt = config.injectionPrompt;
      // Clearing the model always clears model-dependent settings before sync/effort gates.
      if (!nextModel) {
        nextEffort = undefined;
        nextSyncCodexSubagentDefaults = false;
      }
      if (body.syncCodexSubagentDefaults === true && !nextModel?.trim()) {
        return jsonResponse({ error: "syncCodexSubagentDefaults requires an injection model" }, 400);
      }
      if (nextSyncCodexSubagentDefaults && nextEffort !== undefined && !isCodexReasoningEffort(nextEffort)) {
        return jsonResponse({ error: "syncCodexSubagentDefaults requires a supported Codex reasoning effort" }, 400);
      }
      if (nextSyncCodexSubagentDefaults) {
        const issue = localAcpProvidersUnattendedTargetIssues({ ...config, injectionModel: nextModel, syncCodexSubagentDefaults: true })
          .find(({ path }) => path[0] === "injectionModel");
        if (issue) return jsonResponse({ error: `injectionModel: ${issue.message}` }, 400);
      }

      config.multiAgentGuidanceEnabled = nextEnabled;
      if (nextSyncCodexSubagentDefaults) config.syncCodexSubagentDefaults = true;
      else deleteConfigTopLevelKey(config, "syncCodexSubagentDefaults");
      if (nextModel) config.injectionModel = nextModel;
      else deleteConfigTopLevelKey(config, "injectionModel");
      if (nextEffort) config.injectionEffort = nextEffort;
      else deleteConfigTopLevelKey(config, "injectionEffort");
      if (nextPrompt) config.injectionPrompt = nextPrompt;
      else deleteConfigTopLevelKey(config, "injectionPrompt");

      saveConfigPreservingClaudeCode(config);
      return null;
    });
    if (refusal) return refusal;
    return jsonResponse({
      ok: true,
      multiAgentGuidanceEnabled: multiAgentGuidanceEnabled(config),
      syncCodexSubagentDefaults: subagentDefaultSyncEffective(config),
      model: config.injectionModel ?? null,
      effort: config.injectionEffort ?? null,
      prompt: config.injectionPrompt ?? null,
    });
  }
  return null;
}

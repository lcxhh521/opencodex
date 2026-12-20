/**
 * Effort caps and the subagent model fallback chain.
 */
import { getConfigDir as configRoot, withConfigDirHardeningSettled as settleConfigRoot } from "../../config/paths";
import { catalogModelSlug } from "../../codex/catalog";
import { mergeModelPinnedEfforts, modelPinnedEffortsConfigError } from "../../config/provider-validation";
import { captureConfigTopLevelRollback, parsedConfigRebaseDeletionKeys, projectConfigRebaseProvenance } from "../../config/rebase-provenance";
import { deleteConfigTopLevelKey, saveConfigPreservingClaudeCode, validateConfigCandidate } from "../../config";
import { slugEquals } from "../../providers/slug-codec";
import type { OcxConfig } from "../../types";
import { jsonResponse } from "../auth-cors";
import { fetchInitializedModels as fetchAllModels } from "./shared";
import { readManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";
import type { ManagementContext } from "./context";

export async function handleAgentModelPolicyRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, convergeCodexCatalog } = ctx;
  // Hard reasoning-effort caps (devlog/260710_subagent_effort_intercept): a global ceiling and a
  // sub-agent-only ceiling, enforced per-request in handleResponses (src/server/effort-policy.ts).
  // Key semantics per field: absent -> unchanged; null/"" -> clear; ladder value -> set; else 400.
  if (url.pathname === "/api/effort-caps" && req.method === "GET") {
    const { CODEX_REASONING_LEVELS } = await import("../../reasoning-effort");
    return jsonResponse({
      effortCap: config.effortCap ?? null,
      subagentEffortCap: config.subagentEffortCap ?? null,
      modelPinnedEfforts: config.modelPinnedEfforts ?? {},
      efforts: CODEX_REASONING_LEVELS.map(l => l.effort),
    });
  }

  if (url.pathname === "/api/effort-caps" && req.method === "PUT") {
    let body: unknown;
    try { body = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return jsonResponse({ error: "effort caps body must be a plain object" }, 400);
    }
    const patch = body as Record<string, unknown>;
    const { isCodexReasoningEffort } = await import("../../reasoning-effort");
    const prepare = () => {
      const draft = { ...projectConfigRebaseProvenance(config) };
      const touched: (keyof OcxConfig)[] = [];
      for (const key of ["effortCap", "subagentEffortCap"] as const) {
        if (!Object.hasOwn(patch, key)) continue;
        const value = patch[key];
        if (value === null || value === "") deleteConfigTopLevelKey(draft, key);
        else if (typeof value === "string" && isCodexReasoningEffort(value)) draft[key] = value;
        else return jsonResponse({ error: "caps must be valid reasoning efforts or null" }, 400);
        touched.push(key);
      }
      if (Object.hasOwn(patch, "modelPinnedEfforts")) {
        const error = modelPinnedEffortsConfigError(patch.modelPinnedEfforts, "modelPinnedEfforts", true);
        if (error) return jsonResponse({ error }, 400);
        const pins = mergeModelPinnedEfforts(config.modelPinnedEfforts, patch.modelPinnedEfforts);
        if (pins) draft.modelPinnedEfforts = pins;
        else deleteConfigTopLevelKey(draft, "modelPinnedEfforts");
        touched.push("modelPinnedEfforts");
      }
      const validation = validateConfigCandidate(draft);
      if (!validation.ok) return jsonResponse({ error: validation.error }, 400);
      if (touched.some(key => !Object.hasOwn(draft, key)) && config.configRebaseProvenance !== undefined
        && parsedConfigRebaseDeletionKeys(config) === null) {
        return jsonResponse({ error: "unsupported config deletion provenance" }, 409);
      }
      const projected = projectConfigRebaseProvenance(draft);
      touched.push("configRebaseProvenance");
      return { touched, projected };
    };
    const checked = prepare();
    if (checked instanceof Response) return checked;
    const refusal = await settleConfigRoot(configRoot(), () => {
      const prepared = prepare();
      if (prepared instanceof Response) return prepared;
      const { touched, projected } = prepared;
      const rollback = captureConfigTopLevelRollback(config, touched);
      try {
        for (const key of touched) {
          if (Object.hasOwn(projected, key)) Object.defineProperty(config, key, {
            value: projected[key], writable: true, enumerable: true, configurable: true,
          });
          else deleteConfigTopLevelKey(config, key);
        }
        (deps.saveConfigPreservingClaudeCode ?? saveConfigPreservingClaudeCode)(config);
      } catch (error) {
        rollback();
        throw error;
      }
      return null;
    });
    if (refusal) return refusal;
    return jsonResponse({
      ok: true,
      effortCap: config.effortCap ?? null,
      subagentEffortCap: config.subagentEffortCap ?? null,
      ...(config.modelPinnedEfforts ? { modelPinnedEfforts: config.modelPinnedEfforts } : {}),
    });
  }

  // Priority-ordered subagent model fallback chain for quota-aware spawn routing.
  if (url.pathname === "/api/subagent-model-fallback" && req.method === "GET") {
    const models = await fetchAllModels(config);
    const disabled = new Set(config.disabledModels ?? []);
    const { listCatalogNativeSlugs } = await import("../../codex/catalog");
    const visibleRouted = [...new Set(models
      .filter(m => ![...disabled].some(stored =>
        stored === catalogModelSlug(m) || slugEquals(stored, m.provider, m.id)
      ))
      .map(catalogModelSlug))];
    const available = [
      ...listCatalogNativeSlugs().filter(ns => !disabled.has(ns)),
      ...visibleRouted,
    ];
    return jsonResponse({
      models: config.subagentModelFallback ?? [],
      pollMs: config.subagentModelFallbackPollMs ?? 60_000,
      available,
    });
  }

  if (url.pathname === "/api/subagent-model-fallback" && req.method === "PUT") {
    let body: { models?: unknown; pollMs?: unknown };
    try {
      body = await readManagementJsonBody(req);
    } catch (error) {
      rethrowManagementBodyTooLarge(error);
      return jsonResponse({ error: "invalid JSON body" }, 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return jsonResponse({ error: "invalid JSON body" }, 400);
    }
    let nextModels: OcxConfig["subagentModelFallback"];
    let nextPollMs: OcxConfig["subagentModelFallbackPollMs"];
    if ("models" in body) {
      if (!Array.isArray(body.models)) return jsonResponse({ error: "models must be an array" }, 400);
      const models: string[] = [];
      for (let i = 0; i < body.models.length; i++) {
        const entry = body.models[i];
        if (typeof entry !== "string" || entry.trim().length === 0) {
          return jsonResponse({
            error: `models[${i}] must be a non-empty string`,
            index: i,
            value: entry,
          }, 400);
        }
        models.push(entry.trim());
      }
      nextModels = models.length > 0 ? models : undefined;
    }
    if ("pollMs" in body) {
      const pollMs = body.pollMs;
      if (pollMs === null || pollMs === "") nextPollMs = undefined;
      else if (typeof pollMs === "number" && Number.isInteger(pollMs) && pollMs >= 5_000 && pollMs <= 600_000) {
        nextPollMs = pollMs;
      } else {
        return jsonResponse({ error: "pollMs must be an integer between 5000 and 600000" }, 400);
      }
    }
    await settleConfigRoot(configRoot(), () => {
      if (!("models" in body)) nextModels = config.subagentModelFallback;
      if (!("pollMs" in body)) nextPollMs = config.subagentModelFallbackPollMs;
      if (nextModels !== undefined) config.subagentModelFallback = nextModels;
      else deleteConfigTopLevelKey(config, "subagentModelFallback");
      if (nextPollMs !== undefined) config.subagentModelFallbackPollMs = nextPollMs;
      else deleteConfigTopLevelKey(config, "subagentModelFallbackPollMs");
      saveConfigPreservingClaudeCode(config);
    });
    return jsonResponse({
      ok: true,
      models: config.subagentModelFallback ?? [],
      pollMs: config.subagentModelFallbackPollMs ?? 60_000,
    });
  }
  return null;
}

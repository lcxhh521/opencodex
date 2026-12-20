import { handleCodexFeatureRoutes } from "./agent-feature-routes";
import { prepareClaudeCodePatch } from "./claude-code-settings-patch";
import { beginCodexCliSelectionParentWriteAsync, withCodexCliSelectionParentWriteAsync,
  CodexCliSelectionMutationBusyError, type CodexCliSelectionAsyncParentWrite } from "../../codex/cli-update-selection-gate";
import { readConfigForAdmittedMutation } from "../../config/persisted-mutation";
import { mirrorDesiredEnabledOntoSnapshot, persistDesktopModeField, persistDesktopProfileField } from "./claude-desktop-config-writers";
import { getConfigDir as configRoot, withConfigDirHardeningSettled as settleConfigRoot } from "../../config/paths";
import { WindowsSecretAclSettleTimeoutError } from "../../lib/windows-secret-acl";
import { ensureManagementClaudeIntercept, interceptStartRefusal, interceptStatus } from "./claude-intercept-routes";
import { persistCommittedDesktopGateway } from "../../claude/desktop-gateway-state";
import { captureDesktopAppliedMarker, commitDesktopAppliedMarker } from "../../claude/desktop-applied-marker";
import { isPassiveRead } from "../../lib/passive-read";
import { captureHomeRouteDefaultsBeforeHomeSwitch } from "../../routing/home-route-capture";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { prepareCodexHome } from "../../codex/prepared-home";
import { codexHomeIsAbsent } from "../../codex/codex-home-owner";
import type { CatalogModel } from "../../codex/catalog";
import { catalogModelSlug, filterCatalogVisibleModels, invalidateCodexModelsCache, nativeContextLimits, nativeModelRows, uniqueCatalogModelsForPublicList } from "../../codex/catalog";
import { mergeModelPinnedEfforts, modelPinnedEffortsConfigError } from "../../config/provider-validation";
import { MULTI_AGENT_SURFACE_ADVISORY_VERSION, multiAgentSurfaceAdvisory, resolveMultiAgentMode } from "../../config/multi-agent-surface";
import { isPlaintextV2AgentMessagesEnabled } from "../../config/multi-agent-surface";
import {
  MULTI_AGENT_MODE_BY_MODEL_LIMIT, mergeMultiAgentModeByModel, multiAgentModeByModelPatchProblem, resolveMultiAgentModeByModel,
  unmatchedMultiAgentModelModes,
} from "../../config/multi-agent-surface";
import type { MultiAgentModelMode } from "../../types/multi-agent";
import { captureConfigTopLevelRollback, parsedConfigRebaseDeletionKeys, projectConfigRebaseProvenance } from "../../config/rebase-provenance";
import { ConfigWritePublishedError } from "../../config/persist-unlocked";
import { anthropicSidecarPatchError } from "../../config/schema/anthropic-account-pool";
import { localAcpProvidersUnattendedTargetIssues } from "../../config/schema/vibe-acp-references";
import { isAnthropicInstanceId } from "../../providers/anthropic-instance-id";
import {
  adoptPersistedClaudeCode,
  DEFAULT_SUBAGENT_MODELS,
  codexAutoStartEnabled,
  deleteConfigTopLevelKey,
  hasOwnProvider,
  isValidProviderName,
  loadConfig,
  multiAgentGuidanceEnabled,
  mutatePersistedConfig,
  providerBaseUrlConfigError,
  providerHeadersConfigError,
  saveConfigPreservingClaudeCode,
  subagentDefaultSyncEffective,
  validateConfigCandidate,
} from "../../config";
import {
  clearLoginState,
  getLoginStatus,
  isPublicOAuthProvider,
  listOAuthProviders,
  startLoginFlow,
  submitManualLoginCode,
  upsertOAuthProvider,
} from "../../oauth";
import { removeCredential } from "../../oauth/store";
import { providerDestinationResolvedError } from "../../lib/destination-policy";
import { enrichProviderFromCatalog, listKeyLoginProviders } from "../../oauth/key-providers";
import { deriveProviderPresets } from "../../providers/derive";
import { providerCodexAccountMode } from "../../providers/registry";
import { hasRoutedSlug, routedSlug, slugEquals } from "../../providers/slug-codec";
import { clearProviderQuotaCache, fetchProviderQuotaReports } from "../../providers/quota";
import { isCanonicalOpenAiForwardProvider, OPENAI_CODEX_PROVIDER_ID } from "../../providers/openai-tiers";
import { clearThreadAccountMap } from "../../codex/routing";
import { primeCodexPoolQuotas } from "../../codex/auth-api";
import { DEFAULT_PROVIDER_CONTEXT_CAP, globalContextCapValue, providerContextCap, providerContextCaps, setAllProviderContextCaps, setGlobalContextCapValue, setProviderContextCap } from "../../providers/context-cap";
import { resolveCodexHomeDir } from "../../codex/home";
import { siblingOfLivePort } from "../../codex/sibling-start";
import { MULTI_AGENT_MODE_HINT_RECOMMENDATION } from "../../codex/multi-agent-mode-policy";
import { readUsageEntries } from "../../usage/log";
import { getUsageDebugLogEntries } from "../../usage/debug";
import { parseRange, parseUsageSurface, summarizeUsage } from "../../usage/summary";
import { stripCodexRuntimeProviderFields } from "../../codex/auth-context";
import { getProviderRegistryEntry } from "../../providers/registry";
import { getDebugLogEntries } from "../../lib/debug-log-buffer";
import { getInjectionDebugLogEntries } from "../../lib/injection-debug-log";
import {
  clearDebugSettings,
  clearDebugSetting,
  getDebugSettings,
  setDebugSettings,
  type DebugFlag,
} from "../../lib/debug-settings";
import type { OcxConfig, OcxCustomModel, OcxProviderConfig } from "../../types";
import {
  visionCandidateRows,
  visionDescriberIsProvablyBlind,
  visionDescriberRejection,
} from "./vision-sidecar-options";
import {
  webSearchCandidateRows,
  webSearchModelIsRejected,
  webSearchModelRejection,
  sidecarAnthropicPoolOptions,
  sidecarSettingsAfterPatch,
  sidecarOptionsAuth,
  type WebSearchBackend,
} from "./web-search-sidecar-options";
import { drainAndShutdown } from "../lifecycle";
import { inheritedAnthropicInstance } from "../../sidecar/auth";
import { filterRequestLogs, getRequestLogEntries, type RequestLogEntry } from "../request-log";
import { estimateComboCost, estimateRequestCost, normalizeCostTokens, tokensPerSecond } from "../../usage/cost";
import type { PersistedUsageAttempt } from "../../usage/log";
import { isAllowedRequestOrigin, jsonResponse, providerManagementConfigError, publicProviderBaseUrl, safeConfigDTO } from "../auth-cors";
import { applySystemEnvToggle } from "../system-env";

import { isPlainRecord, parseDebugLogQuery, tokPerSecondResult, unavailableCostReason, costResult, requestLogDto, stripRegistryOnlyStaticHeaders, fetchInitializedModels as fetchAllModels, fetchGrokCandidateModels, buildClaudeDesktopState } from "./shared";
import type { MetricUnavailableReason, TokPerSecondResult, CostEstimateReason, CostResult, MetricSource } from "./shared";
import { readManagementJsonBody, readOptionalManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";

const GROK_APPLY_JOIN_MS = 120_000;
export const GROK_APPLY_TERMINAL_MS = 10 * 60_000;
const grokApplyEncoder = new TextEncoder();
let grokApplyFlight: { startedAt: number; promise: Promise<unknown>; bytes: number } | null = null;
let grokApplyHighWaterBytes = 0;
let grokApplyTestHooks: { now?: () => number; run?: () => Promise<unknown> } | null = null;

class GrokApplyBusyError extends Error {}

export function grokApplyFlightSnapshot(): { currentBytes: number; highWaterBytes: number; active: number } {
  return {
    currentBytes: grokApplyFlight?.bytes ?? 0,
    highWaterBytes: grokApplyHighWaterBytes,
    active: grokApplyFlight ? 1 : 0,
  };
}

function runGrokApplyFlight(): Promise<unknown> {
  const at = grokApplyTestHooks?.now?.() ?? Date.now();
  const current = grokApplyFlight;
  if (current) {
    const age = at - current.startedAt;
    if (age < GROK_APPLY_JOIN_MS) return current.promise;
    if (age <= GROK_APPLY_TERMINAL_MS) return Promise.reject(new GrokApplyBusyError("grok_apply_busy"));
    // A permanently hung operation must not monopolize the singleton forever. Its
    // eventual finally is identity-checked, so it cannot clear a replacement flight.
    if (grokApplyFlight === current) grokApplyFlight = null;
  }

  const flight = { startedAt: at, promise: Promise.resolve() as Promise<unknown>, bytes: 0 };
  flight.promise = (grokApplyTestHooks?.run ?? (async () => {
    const [{ syncGrokConfig }, { readRuntimePort }] = await Promise.all([
      import("../../grok/sync"),
      import("../../config/process-state"),
    ]);
    const currentConfig = loadConfig();
    const runtime = readRuntimePort(process.pid);
    const port = runtime?.port ?? currentConfig.port;
    const hostname = runtime?.hostname ?? currentConfig.hostname;
    flight.bytes = grokApplyEncoder.encode(JSON.stringify(currentConfig)).byteLength
      + grokApplyEncoder.encode(hostname ?? "").byteLength;
    grokApplyHighWaterBytes = Math.max(grokApplyHighWaterBytes, flight.bytes);
    return syncGrokConfig(port, currentConfig, hostname !== undefined ? { hostname } : {});
  }))().finally(() => {
    if (grokApplyFlight === flight) grokApplyFlight = null;
  });
  grokApplyFlight = flight;
  return flight.promise;
}

export function runGrokApplyFlightForTests(): Promise<unknown> {
  return runGrokApplyFlight();
}

export function setGrokApplyFlightTestHooks(
  hooks: { now?: () => number; run?: () => Promise<unknown> } | null,
): void {
  grokApplyTestHooks = hooks;
  grokApplyFlight = null;
  grokApplyHighWaterBytes = 0;
}
import { managementInferencePort, type ManagementContext } from "./context";
import { handleClaudeDesktopAgentRoutes } from "./claude-desktop-agent-routes";

async function injectionModelOptions(config: OcxConfig, models: readonly CatalogModel[]) {
  const disabled = new Set(config.disabledModels ?? []);
  const { listCatalogNativeSlugs } = await import("../../codex/catalog");
  const nativeModels = listCatalogNativeSlugs()
    .filter(slug => !disabled.has(slug))
    .map(slug => ({ provider: "openai", model: slug, namespaced: slug }));
  const routedModels = uniqueCatalogModelsForPublicList([...models])
    .map(m => ({ provider: m.provider, model: m.id, namespaced: catalogModelSlug(m) }))
    .filter(m => ![...disabled].some(stored => (
      stored === m.namespaced || slugEquals(stored, m.provider, m.model)
    )));
  return [...nativeModels, ...routedModels];
}

/**
 * The GET /api/injection-model body. `routed` is the discovered routed catalog, or `null` in a
 * passive read (a Remote Link Child's, #6959). That body lists the native
 * options and the current pick, which is all a read-only Child shows.
 */
export async function injectionModelView(config: OcxConfig, routed: readonly CatalogModel[] | null) {
  const { CODEX_REASONING_LEVELS } = await import("../../reasoning-effort");
  const available = await injectionModelOptions(config, routed ?? []);
  const picked = config.injectionModel;
  if (routed === null && picked && !available.some(option => option.namespaced === picked)) {
    const slash = picked.indexOf("/");
    available.push(slash > 0
      ? { provider: picked.slice(0, slash), model: picked.slice(slash + 1), namespaced: picked }
      : { provider: "openai", model: picked, namespaced: picked });
  }
  return {
    multiAgentGuidanceEnabled: multiAgentGuidanceEnabled(config),
    syncCodexSubagentDefaults: subagentDefaultSyncEffective(config),
    model: config.injectionModel ?? null,
    effort: config.injectionEffort ?? null,
    prompt: config.injectionPrompt ?? null,
    efforts: CODEX_REASONING_LEVELS.map(l => l.effort),
    available,
  };
}

export async function handleAgentSettingsRoutes(ctx: ManagementContext): Promise<Response | null> {
  try { return await handleAgentSettingsRoutesImpl(ctx); }
  catch (error) {
    if (error instanceof CodexCliSelectionMutationBusyError) return jsonResponse({ error: error.message, retryable: true }, 503);
    if (!(error instanceof WindowsSecretAclSettleTimeoutError)) throw error;
    return jsonResponse({ error: "Could not save settings", code: "write_failed", diagnostic: { stage: "ca", cause: "ETIMEDOUT" } }, 500);
  }
}

async function handleAgentSettingsRoutesImpl(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;

  /** Best-effort Desktop 3P config auto-reconcile when providers change. */
  async function autoApplyDesktopBestEffort(): Promise<void> {
    if (siblingOfLivePort() !== null) return;
    try {
      const { claudeDesktopIntegrationEnabled } = await import("../../codex/desired-state");
      const admitted = loadConfig();
      if (!claudeDesktopIntegrationEnabled(admitted)) return;
      // A first-party Desktop must never get a gateway profile written and selected behind it.
      const { observeClaudeDesktopMode, resolveClaudeDesktopMode } = await import("../../claude/desktop-first-party");
      if (resolveClaudeDesktopMode(admitted, observeClaudeDesktopMode(admitted)) === "first-party") return;
      if (admitted.claudeCode?.desktopAutoApply === false) return;
      if (!admitted.claudeCode?.desktopProfile) return;
      const { inspectDesktop3pConfigLibrary, writeDesktop3pConfig } = await import("../../claude/desktop-3p");
      const beforeKind = inspectDesktop3pConfigLibrary({
        appliedFingerprint: admitted.claudeCode.desktopProfile.appliedFingerprint ?? null,
      }).kind;
      if (["not_installed", "no_owned_state", "foreign", "unsafe", "broken"].includes(beforeKind)) return;
      const { filterCatalogVisibleModels, desktopVisibleNativeSlugs } = await import("../../codex/catalog");
      const allModels = await (deps.fetchAllModels ?? fetchAllModels)(admitted);
      if (siblingOfLivePort() !== null) return;
      // Serialized with Desktop mode transitions: a first-party switch cannot interleave with this write.
      const { runPickerTransition } = await import("./claude-desktop-picker-routes");
      await runPickerTransition(admitted, () => settleConfigRoot(configRoot(), () => {
        if (siblingOfLivePort() !== null) return undefined;
        const current = readConfigForAdmittedMutation();
        // This is the real guard: the catalog await admits a concurrent explicit OFF.
        if (!claudeDesktopIntegrationEnabled(current)) return undefined;
        // …and a concurrent switch to first-party.
        if (resolveClaudeDesktopMode(current, observeClaudeDesktopMode(current)) === "first-party") return undefined;
        if (current.claudeCode?.desktopAutoApply === false || !current.claudeCode?.desktopProfile) return undefined;
        const afterKind = inspectDesktop3pConfigLibrary({
          appliedFingerprint: current.claudeCode.desktopProfile.appliedFingerprint ?? null,
        }).kind;
        if (["not_installed", "no_owned_state", "foreign", "unsafe", "broken"].includes(afterKind)) return undefined;
        const routed = filterCatalogVisibleModels(allModels, current).map(m => ({ provider: m.provider, id: m.id, contextWindow: m.contextWindow }));
        const writtenProfile = current.claudeCode.desktopProfile;
        const markerBaseline = captureDesktopAppliedMarker(writtenProfile);
        const result = (deps.writeDesktop3pConfig ?? writeDesktop3pConfig)(
          // Live bound port, not config: a CLI override or ephemeral bind must not strand Desktop (#6598).
          managementInferencePort({ config: current, deps }) ?? 10100,
          [...desktopVisibleNativeSlugs(current)],
          routed,
          current.apiKeys?.[0]?.key,
          "static",
          writtenProfile,
          nativeContextLimits(current),
        );
        if (result.written && result.fingerprint) {
          const marked = commitDesktopAppliedMarker(markerBaseline, result.fingerprint);
          if (marked.status === "unavailable" || marked.value === false) {
            console.warn("[claude-desktop] provider-change applied marker skipped");
          }
        }
      }));
    } catch { /* best-effort */ }
  }

  const featureRoute = await handleCodexFeatureRoutes(ctx);
  if (featureRoute) return featureRoute;

  // Subagent prompt injection model: single native or routed model whose info is
  // dynamically injected into the v1 proactive prompt, plus an optional reasoning
  // effort the prompt tells the agent to pass to spawn_agent. GET returns the current
  // picks + available models/efforts; PUT sets or clears them.
  if (url.pathname === "/api/injection-model" && req.method === "GET") {
    return jsonResponse(await injectionModelView(config, isPassiveRead() ? null : await fetchAllModels(config)));
  }
  // Read-only: sizes the described delegated work and proposes a model and effort from the
  // same options GET offers. The page applies an accepted proposal through the PUT below.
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

  if (url.pathname === "/api/subagent-models") {
    const { handleSubagentModelRoutes } = await import("./subagent-model-routes");
    return handleSubagentModelRoutes(ctx, autoApplyDesktopBestEffort);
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

  // Grok Build: view of the managed fence in ~/.grok/config.toml plus the candidate
  // catalog and the user's selection. The fence itself is still written ONLY by
  // injectGrokConfig — the write routes below carry no path/host/port/body input.
  if (url.pathname === "/api/grok" && req.method === "GET") {
    try {
      const { readGrokStatus } = await import("../../grok/status");
      // `candidates` is the full visible catalog the fence WOULD carry, so the page can
      // show a switch for a model the user has already excluded. Aliases come from
      // `status.models` — the writer's output — never computed client-side.
      return jsonResponse({
        ...readGrokStatus(),
        candidates: await fetchGrokCandidateModels(config),
        excluded: config.grokExcludedModels ?? [],
      });
    } catch (error) {
      return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  }

  // Writes CONFIG only. ~/.grok/config.toml is still written exclusively by
  // injectGrokConfig, through the apply route below — this route cannot touch that file.
  if (url.pathname === "/api/grok/selection" && req.method === "PUT") {
    let body: { excluded?: unknown };
    try { body = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    const raw = body.excluded;
    if (!Array.isArray(raw) || raw.some(entry => typeof entry !== "string" || entry.length === 0)) {
      return jsonResponse({ error: "excluded must be an array of model ids" }, 400);
    }
    // Dedupe + sort so the stored list is stable, and cap it so a hostile client
    // cannot grow config.json without bound.
    const excluded = [...new Set(raw as string[])].sort();
    if (excluded.length > 2000) return jsonResponse({ error: "excluded list is too large" }, 400);
    await settleConfigRoot(configRoot(), () => {
      if (excluded.length === 0) deleteConfigTopLevelKey(config, "grokExcludedModels");
      else config.grokExcludedModels = excluded;
      saveConfigPreservingClaudeCode(config);
    });
    return jsonResponse({ ok: true, excluded });
  }

  // Re-runs the SAME sync the CLI runs. All guards (no-grok-home, non-loopback refusal,
  // orphaned marker, backup, alias reservation) live in injectGrokConfig and are not
  // duplicated here. Accepts no body: every input comes from persisted state.
  if (url.pathname === "/api/grok/apply" && req.method === "POST") {
    try {
      const result = await runGrokApplyFlight() as Awaited<ReturnType<typeof import("../../grok/sync")["syncGrokConfig"]>>;
      // A policy skip (non-loopback, no ~/.grok) is not a server error: report it as a
      // result the page can explain rather than a 500 the user cannot act on.
      return jsonResponse({
        ok: result.ok,
        changed: result.changed,
        message: result.message,
        ...(result.skippedReason ? { skippedReason: result.skippedReason } : {}),
      }, result.ok ? 200 : 500);
    } catch (error) {
      if (error instanceof GrokApplyBusyError) return jsonResponse({ error: "grok_apply_busy" }, 409);
      return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  }

  // Claude Desktop profile: routed/native model assignments for the Desktop 3P config.
  {
    const desktopRoute = await handleClaudeDesktopAgentRoutes(ctx);
    if (desktopRoute) return desktopRoute;
  }
  if (url.pathname === "/api/claude-code/model-defaults" && (req.method === "GET" || req.method === "POST")) {
    const { previewClaudeModelDefaults, applyClaudeModelDefaults, ModelDefaultsRecoveryError } = await import("../../claude/model-default-settings");
    try {
      if (req.method === "GET") return jsonResponse(previewClaudeModelDefaults(config.claudeCode?.tierModels));
      let body: unknown;
      try { body = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
      if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 1 ||
          !("fingerprint" in body) || typeof body.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(body.fingerprint)) {
        return jsonResponse({ error: "fingerprint is required" }, 400);
      }
      // Fresh admission after the body await: a nested Claude home shares the config-root ACL flight.
      const fingerprint = body.fingerprint;
      const { withConfigDirHardeningSettled } = await import("../../config/paths"), { claudeConfigDir } = await import("../../claude/auth-detect");
      return jsonResponse(await withConfigDirHardeningSettled(claudeConfigDir(), () => applyClaudeModelDefaults(config.claudeCode?.tierModels, fingerprint)));
    } catch (error) {
      rethrowManagementBodyTooLarge(error);
      if (error instanceof ModelDefaultsRecoveryError) return jsonResponse({ error: error.message, code: error.message, backupPath: error.backupPath }, 500);
      const code = error instanceof Error && error.message === "settings_changed" ? "settings_changed" : "settings_unavailable";
      return jsonResponse({ error: code, code }, code === "settings_changed" ? 409 : 500);
    }
  }
  if (url.pathname.startsWith("/api/claude-code/first-party/")) return (await import("./claude-first-party-preview-routes")).handleClaudeFirstPartyPreviewRoute(ctx);
  if (url.pathname === "/api/claude-code" && req.method === "GET") {
    const models = await fetchAllModels(config);
    const { buildClaudeContextWindows, effectiveModelEnv, nativeClaudePassthroughFor, probeClaudeCodeVersionForTierFill } = await import("../../claude/context-windows");
    const { visibleNativeSlugs } = await import("../../codex/catalog");
    // Auto is a RESOLUTION, recomputed per request — never stored state. Detection is
    // daemon-side, so it cannot see a key exported only in the user's terminal; the
    // GUI labels the badge with detectionScope for exactly that reason.
    const { defaultAuthDetectDeps, detectClaudeAuth, ownAdmissionTokens, resolveClaudeKeychainPresence } = await import("../../claude/auth-detect");
    const { authModeIntent, resolveClaudeAuthMode } = await import("../../claude/auth-mode");
    // Awaited, never spawned synchronously: a blocked Keychain lookup must not stall /healthz (#8161).
    const keychainPresence = await resolveClaudeKeychainPresence(config.claudeCode?.authMode);
    const authDetection = detectClaudeAuth(defaultAuthDetectDeps(process.env, ownAdmissionTokens(config), keychainPresence));
    const resolvedAuthMode = resolveClaudeAuthMode(config, authDetection);
    const contextWindows = buildClaudeContextWindows(
      [...visibleNativeSlugs(config)],
      models,
      nativeContextLimits(config),
      nativeClaudePassthroughFor(config.claudeCode, resolvedAuthMode.markerMode),
    );
    const launchState = {
      enabled: config.claudeCode?.enabled !== false,
      forceAvailable: [...visibleNativeSlugs(config), ...filterCatalogVisibleModels(models, config).map(catalogModelSlug)],
      contextWindows,
    };
    // The launcher probes its own CLI. Only the dashboard snapshot needs the daemon's version.
    if (url.searchParams.get("view") === "launch") return jsonResponse(launchState);
    const { listCatalogNativeSlugs } = await import("../../codex/catalog");
    const { claudeCodeAlias, claudeCodeNativeAlias } = await import("../../claude/alias");
    const disabled = new Set(config.disabledModels ?? []);
    const availableRouted = models.filter(m => !hasRoutedSlug(disabled, m.provider, m.id));
    const available = [
      ...listCatalogNativeSlugs().filter(ns => !disabled.has(ns)),
      // Claude-facing values stay RAW native selectors (resolved inbound via routeModel,
      // which accepts the raw full-slash form); only the disabled check goes tolerant.
      ...availableRouted.map(m => `${m.provider}/${m.id}`),
    ];
    const aliases: { id: string; display_name: string }[] = [];
    // Resolved once, not per model: with the global fast switch on, Claude Code discovers the
    // fast identity, so the dashboard must list the same id rather than the umbrella one.
    const cursorFastIdFor = config.fastMode === true
      ? (await import("../../adapters/cursor/catalog")).cursorFastIdFor
      : undefined;
    for (const slug of listCatalogNativeSlugs()) {
      // Readable CLI-surface alias with hash fallback (devlog 050 / audit 051 #2) —
      // the same shared helper the /v1/models ?ids=cli path uses.
      if (!disabled.has(slug)) aliases.push({ id: claudeCodeNativeAlias(slug), display_name: `${slug} (native)` });
    }
    for (const m of availableRouted) {
      const listedId = (m.provider === "cursor" ? cursorFastIdFor?.(m.id) : undefined) ?? m.id;
      aliases.push({ id: claudeCodeAlias(m.provider, listedId), display_name: `${listedId} (${m.provider})` });
    }
    const claudeCodeVersion = await probeClaudeCodeVersionForTierFill(config.claudeCode, contextWindows);
    const webSearchOverride = config.claudeCode?.webSearchSidecar;
    const visionOverride = config.claudeCode?.visionSidecar;
    const helperParent = config.claudeCode?.model?.includes("/") ? config.claudeCode.model.split("/")[0] : undefined;
    const helperVision = { ...config.visionSidecar, ...visionOverride };
    // Same pool the runtime picks (vision/plan.ts preferredVisionBackend): explicit, else inherited
    // from the Claude model's instance, so a usable inherited Pool 2 reports the Anthropic backend.
    const helperVisionInstance = helperVision.anthropicInstance ?? inheritedAnthropicInstance(config, helperParent);
    const helperVisionBackend = helperVision.backend ?? (sidecarOptionsAuth(config, helperVisionInstance).isAnthropicAuth ? "anthropic" : "openai");
    const { firstPartyDesired, readFirstPartyProxyStatus } = await import("../../claude/first-party-settings");
    const { observeClaudeDesktopMode } = await import("../../claude/desktop-first-party");
    const { claudeInterceptEnabled, getClaudeInterceptState } = await import("../../claude/intercept/runtime");
    const desired = firstPartyDesired(config, observeClaudeDesktopMode(config));
    const bound = (deps.getClaudeInterceptState ?? getClaudeInterceptState)();
    const eligible = claudeInterceptEnabled(config);
    const sharedProxy = readFirstPartyProxyStatus(config, bound?.proxyPort ?? null);
    return jsonResponse({
      ...launchState,
      cliFirstParty: config.claudeCode?.cliFirstParty === true,
      cliFirstPartyApplied: config.claudeCode?.cliFirstParty === true && sharedProxy === "live",
      desktopFirstParty: desired.desktop,
      ...interceptStatus(ctx),
      interceptEligible: eligible,
      interceptRunning: bound !== null && eligible,
      sharedProxy,
      // Three-state intent (devlog 260726_claude_auth_auto): an absent key is AUTO, not
      // subscription. The old coercion made every save convert an untouched auto config
      // into a sticky manual subscription with no way back.
      authMode: authModeIntent(config),
      /** Does the opencodex dummy marker get injected — NOT a claim about native auth. */
      markerMode: resolvedAuthMode.markerMode,
      authModeOrigin: resolvedAuthMode.origin,
      ...(resolvedAuthMode.foundBy ? { authFoundBy: resolvedAuthMode.foundBy } : {}),
      authDetectionUnknown: authDetection.presence === "unknown",
      // Separate axis: with an admission key configured a token is injected regardless
      // of mode, so the GUI must never present subscription as "no token anywhere".
      admissionKeyActive: (config.apiKeys?.length ?? 0) > 0,
      detectionScope: "daemon",
      model: config.claudeCode?.model ?? "",
      smallFastModel: config.claudeCode?.smallFastModel ?? "",
      tierModels: config.claudeCode?.tierModels ?? {},
      modelMap: config.claudeCode?.modelMap ?? {},
      classifierModel: config.claudeCode?.classifierModel ?? "",
      classifierFallbacks: config.claudeCode?.classifierFallbacks ?? [],
      classifierStage1: config.claudeCode?.classifierStage1 ?? "",
      classifierEffort: config.claudeCode?.classifierEffort ?? null,
      classifierStage1Effort: config.claudeCode?.classifierStage1Effort ?? null,
      systemEnv: config.claudeCode?.systemEnv === true,
      autoConnectSupported: (ctx.deps.platform ?? process.platform) === "darwin",
      maxContextTokens: config.claudeCode?.maxContextTokens ?? null,
      alwaysEnableEffort: config.claudeCode?.alwaysEnableEffort === true,
      autoContext: config.claudeCode?.autoContext !== false,
      autoCompactWindow: config.claudeCode?.autoCompactWindow ?? null,
      contextAccounting: config.claudeCode?.contextAccounting === "200k" ? "200k" : "1m",
      blockedSkills: config.claudeCode?.blockedSkills ?? null,
      injectAgents: config.claudeCode?.injectAgents !== false,
      nativePassthrough: config.claudeCode?.nativePassthrough !== false,
      sidecarPools: {
        webSearchSidecar: sidecarAnthropicPoolOptions(config, { ...config.webSearchSidecar, ...webSearchOverride }, helperParent),
        visionSidecar: sidecarAnthropicPoolOptions(config, { ...helperVision, backend: helperVisionBackend }, helperParent),
      },
      ...(webSearchOverride && Object.keys(webSearchOverride).length > 0
        ? { webSearchSidecar: { enabled: webSearchOverride.enabled, backend: webSearchOverride.backend, model: webSearchOverride.model, ...(webSearchOverride.anthropicInstance ? { anthropicInstance: webSearchOverride.anthropicInstance } : {}) } }
        : {}),
      ...(visionOverride && Object.keys(visionOverride).length > 0
        ? { visionSidecar: { enabled: visionOverride.enabled, backend: visionOverride.backend, model: visionOverride.model, ...(visionOverride.anthropicInstance ? { anthropicInstance: visionOverride.anthropicInstance } : {}) } }
        : {}),
      fastMode: config.fastMode,
      effectiveModelEnv: effectiveModelEnv(config.claudeCode, contextWindows, undefined, claudeCodeVersion),
      available,
      aliases,
      port: config.port,
    });
  }
  if (url.pathname === "/api/claude-code" && req.method === "PUT") {
    // NOTE: model / maxContextTokens / alwaysEnableEffort are
    // CONFIG-ONLY back-compat fields — the GUI no longer offers controls for them
    // (default model is owned by Claude Code's /model picker;
    // auto-context supersedes the max-context pair; effort rides
    // regardless on 2.1.207). PUT keeps validating them so hand-written configs
    // and older GUIs stay safe; GUI saves omit them and the spread preserves them.
    let parsedBody: unknown;
    try { parsedBody = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    const isPlainObject = (value: unknown): value is Record<string, unknown> => {
      if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
      const prototype = Object.getPrototypeOf(value);
      return prototype === Object.prototype || prototype === null;
    };
    if (!isPlainObject(parsedBody)) return jsonResponse({ error: "body must be an object" }, 400);
    const body = parsedBody as { enabled?: unknown; cliFirstParty?: unknown; authMode?: unknown; model?: unknown; smallFastModel?: unknown; modelMap?: unknown; classifierModel?: unknown; classifierFallbacks?: unknown; classifierStage1?: unknown; classifierEffort?: unknown; classifierStage1Effort?: unknown; systemEnv?: unknown; fastMode?: unknown; maxContextTokens?: unknown; alwaysEnableEffort?: unknown; tierModels?: unknown; autoContext?: unknown; autoCompactWindow?: unknown; contextAccounting?: unknown; blockedSkills?: unknown; injectAgents?: unknown; nativePassthrough?: unknown; webSearchSidecar?: unknown; visionSidecar?: unknown };
    if (body.cliFirstParty !== undefined && typeof body.cliFirstParty !== "boolean")
      return jsonResponse({ error: "cliFirstParty must be a boolean" }, 400);
    if (body.cliFirstParty !== undefined && Object.keys(body).length !== 1)
      return jsonResponse({ error: "cliFirstParty must be sent alone", code: "cli_first_party_not_alone" }, 400);
    if (body.cliFirstParty !== undefined) {
      const { claudeInterceptEnabled, claudeInterceptProxyPort, getClaudeInterceptState } = await import("../../claude/intercept/runtime");
      const { captureDesktopFirstPartyRollback, inspectDesktopFirstParty, observeClaudeDesktopMode, withFirstPartySecretsSettled } = await import("../../claude/desktop-first-party");
      const { claudeFirstPartyTransition } = await import("../../claude/first-party-transition");
      const { firstPartyDesired, readFirstPartyProxyStatus, reconcileClaudeFirstPartySettings } = await import("../../claude/first-party-settings");
      const { commitClaudeCodeBlock } = await import("../../claude/claude-code-block");
      let bound = (deps.getClaudeInterceptState ?? getClaudeInterceptState)();
      if (body.cliFirstParty) {
        const startRefusal = interceptStartRefusal(ctx);
        if (startRefusal) return startRefusal;
        const started = await ensureManagementClaudeIntercept(ctx);
        if (!started.ok) return jsonResponse({ ...started, code: started.reason }, 409);
        bound = started.state;
        const targetPort = claudeInterceptProxyPort(config, config.port ?? 10100);
        if (targetPort !== bound.proxyPort) return jsonResponse({
          error: `Claude intercept port mismatch (configured ${targetPort}, bound ${bound.proxyPort})`,
          code: "port_mismatch", bound: bound.proxyPort, configured: targetPort,
        }, 409);
        let inspection: ReturnType<typeof inspectDesktopFirstParty>["settings"];
        try { inspection = inspectDesktopFirstParty(config).settings; }
        catch { return jsonResponse({ error: "Claude settings are unreadable", code: "unreadable" }, 500); }
        if (inspection.kind === "foreign") return jsonResponse({ error: "Claude settings env is foreign", code: "foreign_env" }, 409);
        if (inspection.kind === "unreadable") return jsonResponse({ error: "Claude settings are unreadable", code: "unreadable" }, 500);
      }
      let restoreSettings: (() => boolean) | undefined;
      try { if (body.cliFirstParty) restoreSettings = captureDesktopFirstPartyRollback(config); }
      catch { return jsonResponse({ error: "Claude settings are unreadable", code: "unreadable" }, 500); }
      type FirstPartyMutation =
        | { refusal: { error: string; code: "disabled" | "port_mismatch"; bound?: number; configured?: number } }
        | { claudeCode: OcxConfig["claudeCode"]; previous: { present: boolean; value: boolean };
            pinnedMode: "first-party" | "gateway" | undefined; retainedAmbiguous: boolean };
      let outcome: ReturnType<typeof mutatePersistedConfig<FirstPartyMutation>>;
      try {
        outcome = await settleConfigRoot(configRoot(), () => {
        const outcome = mutatePersistedConfig<FirstPartyMutation>(persisted => {
        if (body.cliFirstParty) {
          if (!claudeInterceptEnabled(persisted)) return { changed: false, value: {
            refusal: { error: "Claude intercept is disabled", code: "disabled" as const } } };
          const persistedPort = claudeInterceptProxyPort(persisted, persisted.port ?? 10100);
          if (bound === null || persistedPort !== bound.proxyPort) return { changed: false, value: {
            refusal: { error: `Claude intercept port mismatch (configured ${persistedPort}, bound ${bound?.proxyPort ?? "none"})`,
              code: "port_mismatch" as const, bound: bound?.proxyPort, configured: persistedPort } } };
        }
        // Shared with GET /api/claude-code/first-party/preview, so the preview shows this transition.
        const { nextBlock, previous, pinnedMode, retainedAmbiguous } = claudeFirstPartyTransition(persisted, body.cliFirstParty === true);
        commitClaudeCodeBlock(persisted, nextBlock);
        return { changed: true, value: { claudeCode: structuredClone(persisted.claudeCode), previous, pinnedMode, retainedAmbiguous } };
        });
        if (outcome.status !== "unavailable" && !("refusal" in outcome.value)) {
          const committed = outcome.value;
      adoptPersistedClaudeCode(config, committed.claudeCode);
      const live = { ...(config.claudeCode ?? {}) };
      if (body.cliFirstParty) live.cliFirstParty = true; else delete live.cliFirstParty;
      if (committed.pinnedMode) live.desktopMode = committed.pinnedMode;
      config.claudeCode = live;
        }
        return outcome;
      });
      } catch (error) { return jsonResponse({ error: "Could not save Claude settings", code: "write_failed",
        ...(error instanceof WindowsSecretAclSettleTimeoutError ? { diagnostic: { stage: "ca", cause: "ETIMEDOUT" } } : {}) }, 500); }
      if (outcome.status === "unavailable") return jsonResponse({ error: "Could not save Claude settings", code: "write_failed" }, 500);
      const committed = outcome.value;
      if ("refusal" in committed) return jsonResponse(committed.refusal, 409);
      let result: ReturnType<typeof reconcileClaudeFirstPartySettings> | undefined;
      const { getConfigDir, withConfigDirHardeningSettled } = await import("../../config/paths");
      try { result = await withFirstPartySecretsSettled(getConfigDir(), () => {
        if (body.cliFirstParty) restoreSettings = captureDesktopFirstPartyRollback(config);
        return (deps.reconcileClaudeFirstPartySettings ?? reconcileClaudeFirstPartySettings)(config,
          firstPartyDesired(config, observeClaudeDesktopMode(config))); }); }
      catch { /* An unexpected settings failure is mapped after conditional rollback. */ }
      if (!result?.ok) {
        let settingsRestored = true;
        if (body.cliFirstParty) {
          try { settingsRestored = result?.reason === "ca_unavailable" || await withConfigDirHardeningSettled(getConfigDir(), () => restoreSettings?.() ?? false); } catch { settingsRestored = false; }
          let rollback: ReturnType<typeof mutatePersistedConfig<OcxConfig["claudeCode"]>>;
          try {
            rollback = await settleConfigRoot(configRoot(), () => mutatePersistedConfig(persisted => {
            const block = { ...(persisted.claudeCode ?? {}) };
            if (block.cliFirstParty === true) {
              if (committed.previous.present) block.cliFirstParty = committed.previous.value;
              else delete block.cliFirstParty;
            }
            if (committed.pinnedMode && block.desktopMode === committed.pinnedMode)
              delete block.desktopMode;
            persisted.claudeCode = block;
            return { changed: true, value: structuredClone(block) };
            }));
          } catch { return jsonResponse({ error: "Claude settings rollback failed", code: "write_failed", cliFirstParty: true,
            warnings: ["settings_rollback_incomplete"] }, 500); }
          if (rollback.status === "unavailable") return jsonResponse({ error: "Claude settings rollback failed", code: "write_failed", cliFirstParty: true,
            warnings: ["settings_rollback_incomplete"] }, 500);
          adoptPersistedClaudeCode(config, rollback.value);
        }
        const code = result?.reason ?? "write_failed";
        return jsonResponse({ error: "Claude first-party reconciliation failed", code,
          ...(result?.diagnostic ? { diagnostic: result.diagnostic } : {}),
          ...(!body.cliFirstParty && code === "unreadable"
            ? { cliFirstParty: false, warnings: ["settings_residual"] } : {}),
          ...(body.cliFirstParty && !settingsRestored
            ? { warnings: ["settings_rollback_incomplete"] } : {}) },
          code === "intercept_disabled" || code === "foreign_env" ? 409 : 500);
      }
      const finalDesired = firstPartyDesired(config, observeClaudeDesktopMode(config));
      const residual = !finalDesired.desktop && !finalDesired.cli
        && readFirstPartyProxyStatus(config, bound?.proxyPort ?? null) !== "none";
      await syncClaudeAgentDefsBestEffort();
      return jsonResponse({ ok: true, enabled: config.claudeCode?.enabled !== false,
        nativePassthrough: config.claudeCode?.nativePassthrough !== false,
        cliFirstParty: body.cliFirstParty,
        warnings: [
          ...(committed.retainedAmbiguous ? ["shared_proxy_retained"] : []),
          ...(residual ? ["settings_residual"] : []),
        ] });
    }
    const checked = prepareClaudeCodePatch(config, body);
    if (checked instanceof Response) return checked;
    const evidenceState = JSON.stringify(config);
    const visionPatch = body.visionSidecar;
    const webPatch = body.webSearchSidecar;
    const visionEvidence = isPlainObject(visionPatch) && typeof visionPatch.model === "string" && visionPatch.model !== ""
      ? await visionCandidateRows({ ...config, visionSidecar: { ...config.visionSidecar, ...sidecarSettingsAfterPatch(config.claudeCode?.visionSidecar, visionPatch) } }) : undefined;
    const webEvidence = isPlainObject(webPatch) && (webPatch.model !== undefined || webPatch.backend !== undefined || webPatch.anthropicInstance !== undefined)
      ? await webSearchCandidateRows({ ...config, webSearchSidecar: { ...config.webSearchSidecar, ...sidecarSettingsAfterPatch(config.claudeCode?.webSearchSidecar, webPatch) } }) : undefined;
    const { commitClaudeCodeBlock } = await import("../../claude/claude-code-block");
    const refusal = await settleConfigRoot(configRoot(), () => {
      if ((visionEvidence || webEvidence) && JSON.stringify(config) !== evidenceState) return jsonResponse({ error: "Sidecar validation state changed during discovery", code: "config_changed" }, 409);
      const instanceError = anthropicSidecarPatchError(config, body, true);
      if (instanceError) return jsonResponse({ error: instanceError }, 400);
      for (const field of ["webSearchSidecar", "visionSidecar"] as const) {
        const section = body[field] as Record<string, unknown> | null | undefined;
        if (section === undefined || section === null) continue;
        // Vision override only: reject a model we can prove is blind. Unknown ids stay
        // allowed. Shares one policy module with /api/sidecar-settings so the two
        // gates cannot drift.
        if (field === "visionSidecar" && typeof section.model === "string" && section.model !== "") {
          const requested = section.model;
          const candidates = visionEvidence!;
          const hint = section.backend === "anthropic" || section.backend === "openai"
            || section.backend === "routed"
            ? section.backend
            : config.claudeCode?.visionSidecar?.backend;
          // Same coherence rule as /api/sidecar-settings (roadmap 170 r2).
          const effectiveBackend = hint ?? "openai";
          const namespaced = requested.includes("/");
          if (namespaced && effectiveBackend !== "routed") {
            return jsonResponse({ error: `visionSidecar.model "${requested}" is provider-namespaced; it requires backend "routed"` }, 400);
          }
          if (!namespaced && effectiveBackend === "routed") {
            return jsonResponse({ error: `visionSidecar.backend "routed" requires a provider-namespaced model ("provider/model"); got "${requested}"` }, 400);
          }
          if (visionDescriberIsProvablyBlind(config, requested, candidates, hint)) {
            return jsonResponse(visionDescriberRejection("visionSidecar.model", requested, config, candidates), 400);
          }
        }
        // Web-search override: membership gate (#2188). The executor set is closed,
        // so an id outside (runnable candidates ∪ auth slots) can never run. Same
        // module as /api/sidecar-settings — a gate on one route and a stale copy on
        // the other is no gate at all.
        if (field === "webSearchSidecar"
          && (section.model !== undefined || section.backend !== undefined || section.anthropicInstance !== undefined)) {
          const stored = config.claudeCode?.webSearchSidecar;
          // Validate against the SUBMITTED backend across the whole union, not
          // just openai/anthropic (#2457). allowedBackends above already refused
          // unknown literals; Array.includes does not narrow, hence the cast.
          // null keeps its own meaning here — drop the override and inherit the
          // global backend — which is deliberately NOT the sidecar-settings rule.
          const submittedBackend = section.backend;
          const effectiveBackend = typeof submittedBackend === "string"
            ? submittedBackend as WebSearchBackend
            : submittedBackend === null
              ? config.webSearchSidecar?.backend ?? "openai"
              : stored?.backend ?? config.webSearchSidecar?.backend ?? "openai";
          const effectiveModel = section.model === ""
            ? config.webSearchSidecar?.model
            : typeof section.model === "string"
              ? section.model
              : stored?.model ?? config.webSearchSidecar?.model;
          const candidates = webEvidence!;
          if (effectiveModel && webSearchModelIsRejected(effectiveBackend, effectiveModel, candidates)) {
            return jsonResponse(webSearchModelRejection(
              "webSearchSidecar.model",
              effectiveBackend,
              effectiveModel,
              candidates,
            ), 400);
          }
        }
      }
      const prepared = prepareClaudeCodePatch(config, body);
      if (prepared instanceof Response) return prepared;
      const { next, nextFastMode } = prepared;
      // The Claude toggle is this Home's alone: freeze what Children inherit before it moves, and
      // refuse before anything changes when that cannot be saved.
      const captureRefused = body.enabled !== undefined ? captureHomeRouteDefaultsBeforeHomeSwitch() : null;
      if (captureRefused) return jsonResponse({ error: captureRefused.message, code: "route_intent_unavailable" }, captureRefused.retryable ? 409 : 500);
      const rollback = captureConfigTopLevelRollback(config, body.fastMode === undefined
        ? ["claudeCode"] : ["claudeCode", "fastMode"]);
      try {
        if (body.fastMode !== undefined) config.fastMode = nextFastMode;
        commitClaudeCodeBlock(config, next);
        saveConfigPreservingClaudeCode(config);
      } catch (error) {
        if (!(error instanceof ConfigWritePublishedError)) rollback();
        throw error;
      }
      return null;
    });
    if (refusal) return refusal;
    const warnings: string[] = [];
    // authMode changes must reconcile the injected system env too: switching back to
    // Subscription has to remove the opencodex-owned dummy ANTHROPIC_AUTH_TOKEN
    // (audit R1 blocker #1/#2, devlog 260720_claude_authmode_persist). Model slots and
    // levers feed the same injection, so a changed or cleared slot must not linger in
    // launchd until the next restart.
    const systemEnvInputs = ["systemEnv", "authMode", "model", "smallFastModel", "tierModels",
      "maxContextTokens", "alwaysEnableEffort", "autoContext", "autoCompactWindow", "contextAccounting"] as const;
    if (systemEnvInputs.some(field => body[field] !== undefined)) {
      try {
        await applySystemEnvToggle(config, config.port);
      } catch (err) {
        warnings.push(`Failed to apply system environment setting: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    // Keep the file-backed live registry symmetric: OFF prunes immediately, while
    // ON and config changes restore definitions without requiring a restart.
    await syncClaudeAgentDefsBestEffort();
    return jsonResponse({ ok: true, enabled: config.claudeCode?.enabled !== false,
      nativePassthrough: config.claudeCode?.nativePassthrough !== false, warnings });
  }
  return null;
}

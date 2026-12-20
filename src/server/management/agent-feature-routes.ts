/**
 * Codex feature routes served by the agent-settings handler.
 *
 * `/api/v2` and the default-mode request-user-input flag. Other agent
 * settings stay in agent-settings-routes.ts.
 */
import { dirname } from "node:path";
import { beginCodexCliSelectionParentWriteAsync,
  CodexCliSelectionMutationBusyError } from "../../codex/cli-update-selection-gate";
import { MULTI_AGENT_MODE_HINT_RECOMMENDATION } from "../../codex/multi-agent-mode-policy";
import { prepareCodexHome } from "../../codex/prepared-home";
import {
  isPlaintextV2AgentMessagesEnabled,
  multiAgentSurfaceAdvisory,
  resolveMultiAgentMode,
  resolveMultiAgentModeByModel,
} from "../../config/multi-agent-surface";
import { jsonResponse } from "../auth-cors";
import { readManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";
import type { ManagementContext } from "./context";
import { handleV2FeaturePutRoute } from "./v2-feature-put-route";

export async function handleCodexFeatureRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps } = ctx;
// multi_agent_v2 surface toggle. GET reports the flag + the agents.max_threads
// boot conflict; PUT flips it via the official `codex features` CLI and RESYNCS
// the catalog so multi-agent surface metadata stays fresh. The catalog build
// itself never writes config — this endpoint is the only server-side mutation
// surface for the flag.
if (url.pathname === "/api/v2" && req.method === "GET") {
  const {
    isMultiAgentV2Enabled, hasAgentsMaxThreads, getLogicalMaxThreads,
    getAgentsEnabled, getAgentsMaxDepth, getSubagentDeveloperInstructions,
    getMultiAgentModeHintText,
  } = await import("../../codex/features");
  const enabled = isMultiAgentV2Enabled();
  return jsonResponse({
    enabled,
    agentsMaxThreadsConflict: enabled && hasAgentsMaxThreads(),
    maxConcurrentThreadsPerSession: getLogicalMaxThreads(),
    // Resolved, not raw: a hand-edited unsupported value survives config parsing, and the
    // advisory below already reports the resolved surface. Two answers would disagree.
    multiAgentMode: resolveMultiAgentMode(config),
    multiAgentSurfaceAdvisory: multiAgentSurfaceAdvisory(config),
    keepNativeChatGptOnV1: config.keepNativeChatGptOnV1 === true,
    multiAgentModeByModel: Object.fromEntries(resolveMultiAgentModeByModel(config)),
    plaintextAgentMessagesEnabled: isPlaintextV2AgentMessagesEnabled(config),
    supportsPlaintextV2Mode: true,
    agentsEnabled: getAgentsEnabled(),
    agentsMaxDepth: getAgentsMaxDepth(),
    subagentDeveloperInstructions: getSubagentDeveloperInstructions(),
    multiAgentModeHintText: getMultiAgentModeHintText(),
    multiAgentModeHintRecommendation: MULTI_AGENT_MODE_HINT_RECOMMENDATION,
    // max_depth is V1-only upstream; this is the global-flag statement, derived
    // server-side so no client can present it as an effective V2 limit.
    // 'v2-plaintext' keeps the flag off but still runs the V2 surface through
    // catalog pins, so the V1 limit does not apply there either.
    agentsMaxDepthAppliesWhenV2Disabled: !enabled && resolveMultiAgentMode(config) !== "v2-plaintext",
  });
}

  if (url.pathname === "/api/v2" && req.method === "PUT") {
    return handleV2FeaturePutRoute(ctx);
  }

// default_mode_request_user_input feature toggle (Codex Auth page). GET reads the
// flag from $CODEX_HOME/config.toml; PUT flips it via the official `codex features`
// CLI so the TOML edit stays upstream-owned and format-preserving.
if (url.pathname === "/api/codex-auth/features/default-mode-request-user-input" && req.method === "GET") {
  const { isDefaultModeRequestUserInputEnabled, DEFAULT_MODE_REQUEST_USER_INPUT_FEATURE_KEY } = await import("../../codex/features");
  return jsonResponse({
    enabled: isDefaultModeRequestUserInputEnabled(),
    key: DEFAULT_MODE_REQUEST_USER_INPUT_FEATURE_KEY,
  });
}
if (url.pathname === "/api/codex-auth/features/default-mode-request-user-input" && req.method === "PUT") {
  let parsedBody: unknown;
  try {
    parsedBody = await readManagementJsonBody(req);
  } catch (error) {
    rethrowManagementBodyTooLarge(error);
    return jsonResponse({ error: "invalid JSON body" }, 400);
  }
  if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
    return jsonResponse({ error: "body must be a JSON object" }, 400);
  }
  const body = parsedBody as { enabled?: unknown };
  if (typeof body.enabled !== "boolean") return jsonResponse({ error: "body.enabled must be a boolean" }, 400);
  const { isDefaultModeRequestUserInputEnabled, DEFAULT_MODE_REQUEST_USER_INPUT_FEATURE_KEY, activeCodexConfigPath } = await import("../../codex/features");
  const selectionWrite = await beginCodexCliSelectionParentWriteAsync({ signal: req.signal });
  if (!selectionWrite.entered) return jsonResponse({ error: "codex_cli_selection_busy", retryable: true }, 503);
  try {
    const before = isDefaultModeRequestUserInputEnabled();
    let toggle = deps.toggleDefaultModeRequestUserInput;
    if (!toggle) {
      try {
        const { codexFeaturesInvocation, runCodexFeaturesCommand } = await import("../../cli/v2");
        const action = body.enabled ? "enable" : "disable";
        const invocation = selectionWrite.commit(() => codexFeaturesInvocation(action, DEFAULT_MODE_REQUEST_USER_INPUT_FEATURE_KEY, process.platform, { requireAvailable: true }));
        toggle = (_enabled, env, validate) => runCodexFeaturesCommand(action, DEFAULT_MODE_REQUEST_USER_INPUT_FEATURE_KEY, env, validate, invocation);
      } catch (error) {
        if (error instanceof CodexCliSelectionMutationBusyError) throw error;
        return jsonResponse({ error: `default_mode_request_user_input toggle failed: ${error instanceof Error ? error.message : String(error)}` }, 502);
      }
    }
    // Keep selection ownership across the config-lock await and the whole
    // synchronous child execution: an updater must not replace this command.
    const { acquireConfigWriteLock, releaseConfigWriteLock, configWriteLockFailureMessage, runConfigWriteChild, ConfigWriteDestinationChanged } = await import("../../codex/config-write-lock");
    const configPath = activeCodexConfigPath();
    // Preserve native home creation only after executable resolution succeeds.
    selectionWrite.commit(() => prepareCodexHome(dirname(configPath)));
    const configLock = await acquireConfigWriteLock(configPath);
    if (!configLock.ok) {
      return jsonResponse({ error: configWriteLockFailureMessage(configLock), retryable: configLock.error === "locked" }, 502);
    }
    let toggleError: string | null = null;
    let destinationChanged = false;
    try {
      selectionWrite.commit(() => runConfigWriteChild(configPath, configLock.handle, (env, validate) => toggle!(body.enabled as boolean, env, validate)));
    } catch (error) {
      if (error instanceof CodexCliSelectionMutationBusyError) throw error;
      destinationChanged = error instanceof ConfigWriteDestinationChanged;
      const err = error as { stderr?: unknown; message?: string };
      const raw = err.stderr;
      const stderrText = typeof raw === "string"
        ? raw.trim()
        : raw instanceof Uint8Array ? new TextDecoder().decode(raw).trim() : "";
      toggleError = stderrText || (err.message ?? String(error));
    } finally {
      releaseConfigWriteLock(configLock.handle);
    }
    if (destinationChanged) return jsonResponse({ error: toggleError, retryable: false }, 502);
    const enabled = isDefaultModeRequestUserInputEnabled();
    if (toggleError !== null || enabled !== body.enabled) {
      const reason = toggleError
        ?? `postcondition failed - the installed Codex build may not know the ${DEFAULT_MODE_REQUEST_USER_INPUT_FEATURE_KEY} flag yet`;
      return jsonResponse({ error: `default_mode_request_user_input toggle failed: ${reason}` }, 502);
    }
    const warnings: string[] = [];
    if (enabled !== before) {
      warnings.push("Applies to new sessions; restart the Codex app or wait out its picker cache to see the change.");
    }
    return jsonResponse({ ok: true, enabled, changed: enabled !== before, warnings });
  } finally { selectionWrite.exit(); }
}

  return null;
}

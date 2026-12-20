import { handleClaudeDesktopToggle } from "./claude-desktop-toggle";
import { handleGrokToggle } from "./grok-native-toggle";
export { firstPartyRefusalMessage } from "./claude-desktop-toggle";
import { ConfigWritePublishedError } from "../../config/persist-unlocked";
import { getConfigDir as configRoot, withConfigDirHardeningSettled as settleConfigRoot } from "../../config/paths";
import { WindowsSecretAclSettleTimeoutError } from "../../lib/windows-secret-acl";
import { mirrorDesiredEnabledOntoSnapshot } from "./claude-desktop-config-writers";
import { ensureManagementClaudeIntercept, interceptStartRefusal } from "./claude-intercept-routes";
import { commitClaudeCodeBlock } from "../../claude/claude-code-block";
import { HomeAsideIntentDerivationError, initializeHomeRouteIntentDefaults } from "../../routing/home-route-intent";
import { homeHasLinks } from "../../routing/home-route-capture";
import { recordHomeNativeDecision, RouteIntentStateUnreadableError } from "../../routing/route-intent-state";
import { withDurableRouteNativeSettings } from "../../routing/route-to-live-settings";
import { withLinkApply, LinkApplyBusyError } from "../../client/link-home";
import { ConfigMutationLockError, withConfigMutationLockSync } from "../../config/mutation-lock";
/**
 * Toggle routes for the integrations that are NOT file-merged clients.
 *
 * The six file clients live in `integration-routes.ts` and go through
 * `src/integrations/writer.ts`, which merges config fragments and journals every
 * write. These do not: Claude Code is a flag in our own config, and Grok owns a
 * fenced region of a file we do not otherwise write. Neither has a merged
 * fragment to own, so neither needs a snapshot, a journal row, or a restore
 * route — turning them back on is the undo.
 *
 * That conclusion cost eleven audit rounds; the reasoning is in
 * devlog/_fin/260803_integrations_toggle_all/, and 007 records why Codex and
 * Claude Desktop are NOT here: their state spans several artifacts and a live
 * database, so they need a durable operation record this module deliberately
 * does not have.
 *
 * Design of record: devlog/_fin/260803_integrations_toggle_all/030 (routes),
 * 011 (Claude Code), 012 (Grok).
 */
import { join } from "node:path";
import { existsSync } from "node:fs";
import { getConfigPath, loadConfig, saveConfigPreservingClaudeCode } from "../../config";
import { readRuntimePort } from "../../config/process-state";
import { getCodexHome } from "../../codex/paths";
import { inspectDesktop3pConfigLibrary } from "../../claude/desktop-3p";
import {
  inspectDesktopFirstParty,
  observeClaudeDesktopMode,
  resolveClaudeDesktopApplyMode,
  type InterceptSecretDiagnostic,
} from "../../claude/desktop-first-party";
import { inspectGrokConfig } from "../../grok/inspect";
import { grokConfigPath } from "../../grok/status";
import { assertNativeTeardownOwned } from "../../integrations/native/ownership-preflight";
import type { CodexNativeRestoreResult } from "../../codex/inject";
import type { OcxConfig } from "../../types";
import { jsonResponse } from "../auth-cors";
import { readManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";
import { type ManagementContext } from "./context";

export type NativeIntegrationClientId = "claude" | "grok" | "codex" | "claude-desktop";

export type NativeDecisionContext = ManagementContext & { decisionProgress?: { desiredEnabled?: boolean } };

/** Every reason this module can decline, in one place (audit r3 #6). */
export type NativeRefusalReason =
  | "not_installed"
  | "orphaned_marker"
  | "home_mismatch"
  | "config_busy"
  | "write_failed"
  | "metadata_unreadable"
  | "cleanup_incomplete"
  | "desired_state_changed"
  | "foreign_env"
  | "intercept_disabled";

export interface NativeStatus {
  clientId: NativeIntegrationClientId;
  state: "absent" | "current" | "unsafe";
  installed: boolean;
  configPath: string;
  desiredEnabled: boolean;
  /**
   * Set when a disable would be refused right now. ADVISORY: the file can
   * change before the PUT, which re-checks and whose answer is authoritative.
   * It exists so the GUI does not offer an action we already know is blocked.
   */
  disableBlocked: { reason: NativeRefusalReason; message: string } | null;
}

export interface NativeStatusListEnvelope {
  clients: NativeStatus[];
}

export interface NativeToggleEnvelope {
  ok: true;
  clientId: NativeIntegrationClientId;
  changed: boolean;
  state: NativeStatus["state"];
  message: string;
  desiredEnabled: boolean;
  /** Present when the outcome needs more than success/failure to be honest. */
  reason?: string;
  interceptReason?: string | null;
  artifacts?: CodexNativeRestoreResult["artifacts"];
  /** Where the read-only Connections view explains this client's state (Codex only). */
  connections?: "/api/connections";
}

export interface NativeRefusalEnvelope {
  error: string;
  code: "native_integration_refused" | "native_integration_failed";
  clientId: NativeIntegrationClientId;
  reason: NativeRefusalReason;
  message: string;
  /** Present on every post-commit refusal; absent only for pre-commit refusals. */
  desiredEnabled?: boolean;
  residualPaths?: string[];
  diagnostic?: InterceptSecretDiagnostic | NativeConfigDiagnostic;
}

interface NativeConfigDiagnostic {
  stage: "config";
  cause: "SQLITE_NOTADB" | "SQLITE_CORRUPT" | "SQLITE_CANTOPEN" | "SQLITE_IOERR" | "EACCES" | "EPERM" | "ENOENT" | "EIO" | "unknown";
}

export type NativePostCommitRefusalEnvelope = Omit<NativeRefusalEnvelope, "desiredEnabled"> & {
  desiredEnabled: boolean;
};

export function refusal(
  status: number,
  clientId: NativeIntegrationClientId,
  reason: NativeRefusalReason,
  message: string,
  extra: Pick<NativeRefusalEnvelope, "desiredEnabled" | "residualPaths" | "diagnostic"> = {},
): Response {
  return jsonResponse({
    error: status >= 500 ? "native integration change failed" : "native integration change refused",
    code: status >= 500 ? "native_integration_failed" : "native_integration_refused",
    clientId, reason, message, ...extra,
  } satisfies NativeRefusalEnvelope, status);
}

export function postCommitRefusal(
  status: number,
  clientId: NativeIntegrationClientId,
  reason: NativeRefusalReason,
  message: string,
  extra: Pick<NativePostCommitRefusalEnvelope, "desiredEnabled" | "residualPaths" | "diagnostic">,
): Response {
  return jsonResponse({
    error: status >= 500 ? "native integration change failed" : "native integration change refused",
    code: status >= 500 ? "native_integration_failed" : "native_integration_refused",
    clientId, reason, message, ...extra,
  } satisfies NativePostCommitRefusalEnvelope, status);
}

function desktopStatus(config: ManagementContext["config"]): NativeStatus {
  const seen = inspectDesktop3pConfigLibrary({
    appliedFingerprint: config.claudeCode?.desktopProfile?.appliedFingerprint ?? null,
  });
  const gatewayState: NativeStatus["state"] = seen.kind === "gateway_ours"
    ? "current"
    : seen.kind === "unsafe" || seen.kind === "broken" ? "unsafe" : "absent";
  const disableBlocked = seen.kind === "unsafe" || seen.kind === "broken" || seen.kind === "foreign"
    ? {
        reason: seen.kind === "unsafe" && seen.reason === "metadata_unreadable" ? "metadata_unreadable" as const : "write_failed" as const,
        message: "Claude Desktop configuration cannot be changed safely.",
      }
    : null;
  // First-party mode lives in Claude Code's settings.json, not in Desktop's library. A leftover
  // gateway profile still counts as current (it is what Desktop is actually running).
  const firstParty = resolveClaudeDesktopApplyMode(config, observeClaudeDesktopMode(config)) === "first-party" && gatewayState === "absent"
    ? inspectDesktopFirstParty(config)
    : null;
  const state: NativeStatus["state"] = firstParty
    ? firstParty.settings.kind === "unreadable" ? "unsafe" : firstParty.applied ? "current" : "absent"
    : gatewayState;
  return {
    clientId: "claude-desktop",
    state,
    installed: seen.kind !== "not_installed",
    configPath: seen.libraryPath,
    desiredEnabled: config.clientIntegrations?.["claude-desktop"] !== false,
    disableBlocked,
  };
}

/** Absent means ON: the six read sites all treat only an explicit `false` as off. */
export function claudeCodeEnabled(config: ManagementContext["config"]): boolean {
  return config.claudeCode?.enabled !== false;
}

function claudeStatus(config: ManagementContext["config"], configPath: string): NativeStatus {
  return {
    clientId: "claude",
    state: claudeCodeEnabled(config) ? "current" : "absent",
    // The surface exists wherever the proxy does; there is no separate install.
    installed: true,
    configPath,
    desiredEnabled: claudeCodeEnabled(config),
    // Nothing can refuse this disable: no external file, no shared teardown.
    disableBlocked: null,
  };
}

/**
 * The state the latest Codex toggle in this process reported, keyed by the intent it
 * applied. Intent alone cannot describe an apply or restore that did not complete: the
 * PUT reports `absent` for a skipped or failed enable and `unsafe` for an incomplete
 * restore, and the next GET must not turn those into `current` or `absent`. It applies
 * only while the persisted intent still matches; a restart re-runs startup convergence.
 */
let codexLastToggle: { desiredEnabled: boolean; state: NativeStatus["state"] } | null = null;

function rememberCodexToggle(desiredEnabled: boolean, state: NativeStatus["state"]): NativeStatus["state"] {
  codexLastToggle = { desiredEnabled, state };
  return state;
}

function codexStatus(config: ManagementContext["config"], configPath: string): NativeStatus {
  const desiredEnabled = config.clientIntegrations?.codex !== false;
  const reported = codexLastToggle?.desiredEnabled === desiredEnabled ? codexLastToggle.state : null;
  return {
    clientId: "codex",
    state: reported ?? (desiredEnabled ? "current" : "absent"),
    installed: true,
    configPath,
    desiredEnabled,
    disableBlocked: null,
  };
}

/**
 * Grok's GET row (030 §field table). `disableBlocked` is ADVISORY — the file
 * can change before the PUT, which re-checks with the same inspector and whose
 * answer is authoritative.
 */
function grokStatus(config: ManagementContext["config"]): NativeStatus {
  const seen = inspectGrokConfig();
  let disableBlocked: NativeStatus["disableBlocked"] = null;
  if (seen.kind === "orphaned_marker") {
    disableBlocked = {
      reason: "orphaned_marker",
      message: "The managed block in the Grok config is ambiguous (a begin marker with no end marker), so opencodex cannot tell where it ends and will not touch it. Remove the opencodex markers by hand, then retry.",
    };
  } else {
    const owned = assertNativeTeardownOwned();
    if (!owned.ok) disableBlocked = { reason: "home_mismatch", message: owned.message };
  }
  // A switch with a `never` guard, not a ternary: a future fifth GrokInspection
  // kind must fail to COMPILE here, not silently read as `absent` (C-gate nit).
  let state: NativeStatus["state"];
  switch (seen.kind) {
    case "present": state = "current"; break;
    case "orphaned_marker": state = "unsafe"; break;
    case "absent": case "not_installed": state = "absent"; break;
    default: {
      const exhaustive: never = seen;
      throw new Error(`unhandled Grok inspection kind: ${JSON.stringify(exhaustive)}`);
    }
  }
  return {
    clientId: "grok",
    state,
    installed: seen.kind !== "not_installed",
    configPath: grokConfigPath(),
    desiredEnabled: config.clientIntegrations?.grok !== false,
    disableBlocked,
  };
}

/**
 * Genuine lock contention, as opposed to a lock we could not open at all.
 *
 * `ConfigMutationLockError` carries a constant `code` and wraps EVERY
 * acquisition failure — an unopenable database, an ACL that would not set, as
 * well as a real conflict. Only the cause distinguishes them, and mapping the
 * whole class to a retryable 409 would tell the user to retry a lock file they
 * cannot open, which fails identically forever (audit r8 #2).
 */
function isConfigMutationContention(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const cause = (error as { cause?: { code?: unknown } }).cause;
  return cause?.code === "SQLITE_BUSY";
}

function configFailureDiagnostic(error: unknown): NativeConfigDiagnostic {
  const cause = error instanceof ConfigMutationLockError || error instanceof ConfigWritePublishedError ? error.cause : error;
  const code = cause && typeof cause === "object" && "code" in cause ? cause.code : undefined;
  const allowed: readonly NativeConfigDiagnostic["cause"][] = ["SQLITE_NOTADB", "SQLITE_CORRUPT", "SQLITE_CANTOPEN", "SQLITE_IOERR", "EACCES", "EPERM", "ENOENT", "EIO"];
  return { stage: "config", cause: allowed.find(value => value === code) ?? "unknown" };
}

/** ACL admission and Home apply exclusion precede this synchronous C section. */
export async function commitNativeDecision(
  ctx: NativeDecisionContext, clientId: NativeIntegrationClientId, enabled: boolean,
  persist: () => boolean | Response,
): Promise<Response | null> {
  let published = false;
  try {
    return await settleConfigRoot(configRoot(), () => withConfigMutationLockSync(() => {
      // Capture the Children's defaults from the durable switches before this one changes, under
      // the rule every Home-only switch writer follows: only once the Home has a link. Another
      // process may have changed the switches since this server loaded its snapshot. A Home with
      // no link has no Child to protect, so the toggle changes only the switch.
      const linked = homeHasLinks();
      if (linked) initializeHomeRouteIntentDefaults(withDurableRouteNativeSettings(ctx.config), ctx.version);
      const result = persist();
      if (result instanceof Response) return result;
      published = result;
      if (published && ctx.decisionProgress) ctx.decisionProgress.desiredEnabled = enabled;
      // The switch just written is the Home's decision; route intent keeps no Home entry for it.
      if (linked) recordHomeNativeDecision(clientId);
      if (ctx.decisionProgress) ctx.decisionProgress.desiredEnabled = enabled;
      return null;
    }));
  } catch (error) {
    if (error instanceof WindowsSecretAclSettleTimeoutError && !published) {
      const firstParty = clientId === "claude-desktop" && resolveClaudeDesktopApplyMode(ctx.config, observeClaudeDesktopMode(ctx.config)) === "first-party";
      return refusal(500, clientId, "write_failed", "Config ACL settlement timed out. Nothing was written; retry after it settles.",
        firstParty ? { diagnostic: { stage: "ca", cause: "ETIMEDOUT" } } : {});
    }
    if (error instanceof HomeAsideIntentDerivationError) return refusal(409, clientId, "metadata_unreadable",
      "Existing Aside ownership could not be resolved. Repair the Aside accounts.json manifest and stable userId selection, or choose an explicit Home Aside intent with ocx route to aside on or ocx route to aside off, then retry. Existing policy was preserved.");
    if (error instanceof RouteIntentStateUnreadableError && !published) return refusal(500, clientId, "metadata_unreadable", error.message);
    if (published || error instanceof ConfigWritePublishedError) {
      if (clientId === "claude-desktop" && error instanceof ConfigWritePublishedError) mirrorDesiredEnabledOntoSnapshot(ctx.config, clientId, enabled);
      const busy = isConfigLockError(error) && isConfigMutationContention(error);
      return postCommitRefusal(busy ? 409 : 500, clientId, busy ? "config_busy" : "write_failed",
        "The native switch was saved, but Home route intent or configuration bookkeeping did not complete. Repair configuration storage if needed, then retry the same switch to reconcile Home intent and apply it.",
        { desiredEnabled: enabled, diagnostic: configFailureDiagnostic(error) });
    }
    const busy = isConfigLockError(error) && isConfigMutationContention(error);
    return refusal(busy ? 409 : 500, clientId, busy ? "config_busy" : "write_failed",
      busy ? "Another process is saving the configuration right now. Nothing was written; retry in a moment."
        : "The native decision could not be saved. Inspect and repair configuration storage, then retry.",
      busy ? {} : { diagnostic: configFailureDiagnostic(error) });
  }
}

function isConfigLockError(error: unknown): boolean {
  return !!error && typeof error === "object"
    && (error as { code?: unknown }).code === "CONFIG_MUTATION_LOCK_UNAVAILABLE";
}

export async function defaultFetchAllModels(config: OcxConfig) {
  const { fetchAllModels } = await import("./shared");
  return fetchAllModels(config);
}

/**
 * One Codex change at a time, for the same reason Grok has this: the guard
 * stands BEFORE the first await, or two concurrent PUTs both pass it while their
 * bodies are still parsing.
 */
let codexToggleFlight: Promise<Response> | null = null;

/**
 * Turn native Codex routing on or off.
 *
 * THE PROXY STAYS UP. Turning Codex off is not `ocx stop`: other clients keep
 * routing through this process, `/healthz` keeps answering, and only Codex goes
 * back to its own path. That is the entire point of having a per-client switch
 * rather than a kill switch, and it is why this route restores rather than
 * stopping anything.
 *
 * Two writes, in this order:
 *   1. persist the desired state, so the decision survives the next `ocx start`;
 *   2. converge the artifacts to match it.
 *
 * Intent first is deliberate. If the process dies between them, the next start
 * reads the persisted intent and converges — whereas converging first and dying
 * would leave artifacts the next start silently undoes.
 */
async function handleCodexToggle(ctx: NativeDecisionContext): Promise<Response> {
  const { req } = ctx;
  if (codexToggleFlight) {
    return refusal(409, "codex", "config_busy",
      "Another Codex change is already in flight. Nothing was written — try again in a moment.");
  }
  codexToggleFlight = (async (): Promise<Response> => {
    let body: { enabled?: unknown };
    try {
      body = await readManagementJsonBody(req);
    } catch (error) {
      rethrowManagementBodyTooLarge(error);
      return jsonResponse({ error: "invalid JSON body" }, 400);
    }
    if (typeof body.enabled !== "boolean") {
      return jsonResponse({ error: "enabled must be a boolean" }, 400);
    }
    const enabled = body.enabled;

    const { setCodexIntegrationEnabled } = await import("../../codex/desired-state");
    let decisionResult!: ReturnType<typeof setCodexIntegrationEnabled>;
    /*
     * `missing` does not block the switch — see the Grok route for the reasoning.
     * A user with no config file yet still gets the artifact change; what they
     * lose is durability across a restart, and the envelope says so rather than
     * implying the switch failed.
     */
    const decisionRefusal = await commitNativeDecision(ctx, "codex", enabled, () => {
      decisionResult = setCodexIntegrationEnabled(enabled);
      if (!decisionResult.ok && decisionResult.reason !== "missing") {
        return refusal(
          decisionResult.retryable ? 409 : 500,
          "codex",
          decisionResult.retryable ? "config_busy" : "write_failed",
          decisionResult.message,
        );
      }
      return decisionResult.ok;
    });
    if (decisionRefusal) return decisionRefusal;
    const persisted = decisionResult;
    const durable = persisted.ok;

    if (enabled) {
      // The port this process actually BOUND, not what config.json last recorded.
      // A stale config port would inject a base_url pointing at nothing — the
      // same trap `runGrokApplyFlight` documents below.
      const runtime = (ctx.deps.readRuntimePort ?? readRuntimePort)(process.pid);
      const port = runtime?.port ?? ctx.config.port;
      const { syncModelsToCodex } = await import("../../codex/sync");
      const applied = await syncModelsToCodex(port);
      if (applied.status === "skipped") {
        return jsonResponse({
          ok: true, clientId: "codex", connections: "/api/connections", changed: durable && persisted.status === "committed",
          state: rememberCodexToggle(true, "absent"),
          desiredEnabled: enabled,
          message: "Codex integration is OFF; enable did not change Codex.",
          reason: "apply_incomplete",
        } satisfies NativeToggleEnvelope);
      }
      return jsonResponse({
        ok: true, clientId: "codex", connections: "/api/connections", changed: durable && persisted.status === "committed",
        state: rememberCodexToggle(true, applied.ok ? "current" : "absent"),
        desiredEnabled: enabled,
        message: applied.ok
          ? "Codex now routes through opencodex"
          : `Codex intent saved, but applying it did not complete: ${applied.message}`,
        ...(applied.ok
          ? (durable ? {} : { reason: "not_durable" })
          : { reason: "apply_incomplete" }),
      } satisfies NativeToggleEnvelope);
    }

    // OFF. Restore the native path; the proxy keeps serving every other client.
    if (durable && persisted.status === "unchanged") {
      const { classifyNativeRoutedResidue } = await import("../../codex/native-residue");
      if (classifyNativeRoutedResidue().kind === "clean") {
        rememberCodexToggle(false, "absent");
        return jsonResponse({
          ok: true, clientId: "codex", connections: "/api/connections", changed: false, state: "absent", desiredEnabled: false,
          message: "Codex integration is already OFF and native; no Codex files changed.",
        } satisfies NativeToggleEnvelope);
      }
    }
    const { restoreNativeCodexAsync } = await import("../../codex/inject");
    const { OCX_NATIVE_REPLAY_RECOVERY_NOTE } = await import("../../responses/compaction");
    const restored = await restoreNativeCodexAsync({ revalidateDesiredState: true });
    return jsonResponse({
      ok: true, clientId: "codex", connections: "/api/connections", changed: durable && persisted.status === "committed",
      state: rememberCodexToggle(false, restored.success ? "absent" : "unsafe"),
      desiredEnabled: enabled,
      message: restored.success
        ? `Codex restored to its native path; the proxy is still serving other clients. ${OCX_NATIVE_REPLAY_RECOVERY_NOTE}`
        : `Codex intent saved, but restoring the native path did not complete: ${restored.message}`,
      ...(restored.success
        ? (durable ? {} : { reason: "not_durable" })
        : { reason: "restore_incomplete" }),
      artifacts: restored.artifacts,
    } satisfies NativeToggleEnvelope);
  })();
  try {
    return await codexToggleFlight;
  } finally {
    codexToggleFlight = null;
  }
}

function persistedIntentConfig(snapshot: ManagementContext["config"]): ManagementContext["config"] {
  // Only the per-client intent is refreshed; every other field keeps the snapshot the
  // rest of this request already reasons about.
  try {
    // No config file means no persisted intent: loadConfig would return defaults, which
    // must not override the in-memory intent this request carries.
    if (!existsSync(getConfigPath())) return snapshot;
    return { ...snapshot, clientIntegrations: loadConfig().clientIntegrations };
  } catch {
    return snapshot;
  }
}

async function handleNativeIntegrationRoutesUnlocked(ctx: NativeDecisionContext): Promise<Response | null> {
  const { req, url, config, deps } = ctx;

  if (url.pathname === "/api/native-integrations" && req.method === "GET") {
    const codexConfigPath = join(getCodexHome(), "config.toml");
    // The Codex, Grok and Claude Desktop toggles persist intent independently of the
    // server's startup config snapshot. Read that intent once so the next dashboard
    // refresh reflects a completed PUT; fall back to the snapshot if the file is unreadable.
    const persisted = persistedIntentConfig(config);
    return jsonResponse({
      clients: [claudeStatus(config, getConfigPath()), grokStatus(persisted), codexStatus(persisted, codexConfigPath), desktopStatus(persisted)],
    } satisfies NativeStatusListEnvelope);
  }

  if (url.pathname === "/api/native-integrations/claude" && req.method === "PUT") {
    let body: { enabled?: unknown };
    try {
      body = await readManagementJsonBody(req);
    } catch (error) {
      rethrowManagementBodyTooLarge(error);
      return jsonResponse({ error: "invalid JSON body" }, 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.enabled !== "boolean") {
      return jsonResponse({ error: "enabled must be a boolean" }, 400);
    }

    const enabled = body.enabled;
    let changed = false;
    const decisionRefusal = await commitNativeDecision(ctx, "claude", enabled, () => {
      changed = claudeCodeEnabled(config) !== enabled;
      if (!changed) return true;

      /*
       * Same block writer as PUT /api/claude-code: it stamps the migration sentinel.
       * Toggling Claude ON is one of the two ways a block gets CREATED, so without the
       * sentinel the next startServer would silently convert a user's Auto auth mode into
       * a sticky manual subscription — a failure that surfaces nowhere near this route.
       */
      // Kept so a failed save leaves the shared in-memory config matching disk: otherwise a
      // retry on the same object would read the unsaved value, take the repeated-OFF branch
      // and prune agents while the persisted integration is still on.
      const previousBlock = config.claudeCode === undefined ? undefined : structuredClone(config.claudeCode);
      commitClaudeCodeBlock(config, { ...(config.claudeCode ?? {}), enabled });

      /*
       * `deps.` first: ManagementApiDeps carries this seam so route tests with an
       * in-memory fixture cannot overwrite the developer's real OPENCODEX_HOME.
       */
      const persist = deps.saveConfigPreservingClaudeCode ?? saveConfigPreservingClaudeCode;
      try {
        persist(config);
      } catch (error) {
        // A published write already put the new value on disk; only an unpublished one rolls back.
        if (!(error instanceof ConfigWritePublishedError)) {
          if (previousBlock === undefined) delete config.claudeCode;
          else config.claudeCode = previousBlock;
        }
        throw error;
      }
      return true;
    });
    if (decisionRefusal) return decisionRefusal;
    if (!changed) {
      // Repeated OFF also prunes definitions left by older versions.
      if (!enabled) await ctx.syncClaudeAgentDefsBestEffort?.();
      return jsonResponse({
        ok: true, clientId: "claude", changed: false,
        state: enabled ? "current" : "absent", desiredEnabled: enabled,
        message: enabled ? "Claude inbound is already on" : "Claude inbound is already off",
      } satisfies NativeToggleEnvelope);
    }

    /*
     * The generated ~/.claude/agents/ocx-*.md definitions route through this proxy; a
     * native Claude Code session that still loads them after OFF follows their
     * placeholder model (issue #7968). Prune them now instead of waiting for a later
     * launch or startup sync; the disabled reconcile removes only marker-owned regular
     * files and needs no model discovery. ON keeps its existing launch/startup sync.
     */
    if (!enabled) await ctx.syncClaudeAgentDefsBestEffort?.();

    let interceptReason = enabled && interceptStartRefusal(ctx) ? "intercept_start_forbidden" : null;
    if (enabled && !interceptReason) {
      const outcome = await ensureManagementClaudeIntercept(ctx);
      if (!outcome.ok) interceptReason = outcome.reason;
    }

    return jsonResponse({
      ok: true, clientId: "claude", changed: true,
      state: enabled ? "current" : "absent",
      desiredEnabled: enabled,
      message: enabled ? "Claude inbound enabled" : "Claude inbound disabled",
      interceptReason,
    } satisfies NativeToggleEnvelope);
  }

  if (url.pathname === "/api/native-integrations/grok" && req.method === "PUT") {
    return handleGrokToggle(ctx);
  }

  if (url.pathname === "/api/native-integrations/codex" && req.method === "PUT") {
    return handleCodexToggle(ctx);
  }

  if (url.pathname === "/api/native-integrations/claude-desktop" && req.method === "PUT") {
    return handleClaudeDesktopToggle(ctx);
  }

  return null;
}

export async function handleNativeIntegrationRoutes(ctx: ManagementContext): Promise<Response | null> {
  if (ctx.req.method !== "PUT" || !/^\/api\/native-integrations\/(claude|claude-desktop|codex|grok)$/.test(ctx.url.pathname)) {
    return handleNativeIntegrationRoutesUnlocked(ctx);
  }
  if (ctx.config.runtimeRole === "client") return jsonResponse({ error: "Route decisions are owned by the Home", code: "link_child_read_only" }, 403);
  const decisionProgress: { desiredEnabled?: boolean } = {};
  try { return await settleConfigRoot(configRoot(), () => withLinkApply(() => handleNativeIntegrationRoutesUnlocked({ ...ctx, decisionProgress }))); }
  catch (error) {
    const clientId = ctx.url.pathname.split("/").at(-1) as NativeIntegrationClientId;
    if (decisionProgress.desiredEnabled !== undefined) {
      const busy = error instanceof LinkApplyBusyError || (isConfigLockError(error) && isConfigMutationContention(error));
      const firstPartyTimeout = error instanceof WindowsSecretAclSettleTimeoutError && clientId === "claude-desktop"
        && resolveClaudeDesktopApplyMode(ctx.config, observeClaudeDesktopMode(ctx.config)) === "first-party";
      return postCommitRefusal(busy ? 409 : 500, clientId, busy ? "config_busy" : "write_failed",
        "The native decision was saved, but applying it did not complete. Repair configuration storage if needed, then retry the same switch to reconcile and apply it.",
        { desiredEnabled: decisionProgress.desiredEnabled,
          diagnostic: firstPartyTimeout ? { stage: "ca", cause: "ETIMEDOUT" } : configFailureDiagnostic(error) });
    }
    if (error instanceof LinkApplyBusyError || (isConfigLockError(error) && isConfigMutationContention(error))) return refusal(409, clientId, "config_busy", "Another Home apply or config mutation is running. Nothing was written; retry in a moment.");
    if (isConfigLockError(error)) return refusal(500, clientId, "write_failed",
      "Configuration storage is unavailable. Inspect and repair it before retrying.", { diagnostic: configFailureDiagnostic(error) });
    if (error instanceof WindowsSecretAclSettleTimeoutError) {
      const clientId = ctx.url.pathname.split("/").at(-1) as NativeIntegrationClientId;
      const firstParty = clientId === "claude-desktop" && resolveClaudeDesktopApplyMode(ctx.config, observeClaudeDesktopMode(ctx.config)) === "first-party";
      return refusal(500, clientId, "write_failed", "Config ACL settlement timed out. Nothing was written; retry after it settles.",
        firstParty ? { diagnostic: { stage: "ca", cause: "ETIMEDOUT" } } : {});
    }
    throw error;
  }
}

/**
 * Claude Desktop native integration toggle.
 */
import { readConfigForAdmittedMutation } from "../../config/persisted-mutation";
import { getConfigDir as configRoot, withConfigDirHardeningSettled as settleConfigRoot, getConfigDir } from "../../config/paths";
import { WindowsSecretAclSettleTimeoutError } from "../../lib/windows-secret-acl";
import { mirrorDesiredEnabledOntoSnapshot } from "./claude-desktop-config-writers";
import { ensureManagementClaudeIntercept, interceptStartRefusal } from "./claude-intercept-routes";
import { persistCommittedDesktopGateway } from "../../claude/desktop-gateway-state";
import { join } from "node:path";
import { adoptPersistedClaudeCode, loadConfig, mutatePersistedConfig } from "../../config";
import { readRuntimePort } from "../../config/process-state";
import { desktopVisibleNativeSlugs, filterCatalogVisibleModels, nativeContextLimits } from "../../codex/catalog";
import { inspectDesktop3pConfigLibrary, removeDesktop3pStandardPivot, writeDesktop3pConfig } from "../../claude/desktop-3p";
import { applyDesktopFirstParty, withFirstPartySecretsSettled, captureDesktopFirstPartyRollback, rollbackDesktopFirstPartySettled, observeClaudeDesktopMode, recordClaudeDesktopMode, removeDesktopFirstPartySettled, resolveClaudeDesktopApplyMode, type ClaudeDesktopMode } from "../../claude/desktop-first-party";
import { FIRST_PARTY_ACCOUNT_RISK } from "../../claude/desktop-risk";
import type { DesktopPickerStatus } from "../../claude/desktop-picker";
import { pickerPreferenceOn, runPickerTransition } from "./claude-desktop-picker-routes";
import { jsonResponse } from "../auth-cors";
import { readManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";
import type { ManagementContext } from "./context";
import type { NativeToggleEnvelope } from "./native-integration-routes";
import type { NativeDecisionContext } from "./native-integration-routes";
import { commitNativeDecision, defaultFetchAllModels, postCommitRefusal, refusal } from "./native-integration-routes";

export function firstPartyRefusalMessage(
  reason: "intercept_disabled" | "ca_unavailable" | "unreadable" | "foreign_env",
  path: string,
): string {
  switch (reason) {
    case "intercept_disabled":
      return "First-party mode needs the Claude intercept proxy, which is off in this configuration (claudeCode.intercept.enabled / client role). Use gateway mode instead.";
    case "ca_unavailable":
      return `The local intercept certificate could not be created (${path}).`;
    case "unreadable":
      return `Claude Code settings could not be parsed (${path}); nothing was written.`;
    case "foreign_env":
      return `Claude Code settings already set HTTPS_PROXY or NODE_EXTRA_CA_CERTS to a value opencodex does not own (${path}); remove them first or use gateway mode.`;
  }
}

/** One line for a toggle message about picker mode after a first-party enable. */
function pickerStateNote(picker: DesktopPickerStatus): string {
  if (picker.reason === "active" || picker.reason === "restart_required") {
    return "Picker mode is on: fully quit and reopen Claude Desktop to see OpenCodex models in the Code tab.";
  }
  if (picker.reason === "trust_pending" || picker.reason === "trust_declined") {
    return `Picker mode is waiting for certificate trust: run ${picker.hint ?? "ocx claude desktop picker trust"}.`;
  }
  return `Picker mode is off (${picker.reason}).`;
}

/** Empty unless turning picker mode off left something behind. */
function pickerCleanupNote(picker: DesktopPickerStatus): string {
  return picker.residual?.length
    ? `Picker mode cleanup is incomplete (${picker.residual.join(", ")}); run ocx claude desktop picker off.`
    : "";
}

/** Record which Desktop mode is applied; `false` when the config file could not be updated. */
async function persistDesktopModeMarker(config: ManagementContext["config"], desktopMode: ClaudeDesktopMode): Promise<boolean> {
  try {
    return await settleConfigRoot(configRoot(), () => {
      const outcome = mutatePersistedConfig(persisted => {
      const result = recordClaudeDesktopMode(persisted, desktopMode);
      return { changed: result.changed, value: structuredClone(persisted.claudeCode) };
      });
      if (outcome.status === "unavailable") return false;
    adoptPersistedClaudeCode(config, outcome.value);
    // Pin the committed leaf: an unarmed baseline can otherwise retain a stale live mode.
    recordClaudeDesktopMode(config, desktopMode);
      return true;
    });
  } catch {
    return false;
  }
}

let claudeDesktopToggleFlight: Promise<Response> | null = null;

export async function handleClaudeDesktopToggle(ctx: NativeDecisionContext): Promise<Response> {
  if (claudeDesktopToggleFlight) {
    return refusal(409, "claude-desktop", "config_busy",
      "Another Claude Desktop change is already in flight. Nothing was written — try again in a moment.");
  }
  let committedDesiredEnabled: boolean | undefined;
  claudeDesktopToggleFlight = (async (): Promise<Response> => {
    let body: { enabled?: unknown };
    try {
      body = await readManagementJsonBody(ctx.req);
    } catch (error) {
      rethrowManagementBodyTooLarge(error);
      return jsonResponse({ error: "invalid JSON body" }, 400);
    }
    if (typeof body.enabled !== "boolean") return jsonResponse({ error: "enabled must be a boolean" }, 400);

    const { setIntegrationEnabled } = await import("../../codex/desired-state");
    const enabled = body.enabled;
    const decisionRefusal = await commitNativeDecision(ctx, "claude-desktop", enabled, () => {
      const result = setIntegrationEnabled("claude-desktop", enabled);
      if (result.ok) {
        committedDesiredEnabled = enabled;
        mirrorDesiredEnabledOntoSnapshot(ctx.config, "claude-desktop", enabled);
      }
      return result.ok ? true : refusal(result.retryable ? 409 : 500, "claude-desktop", result.retryable ? "config_busy" : "write_failed", result.message);
    });
    if (decisionRefusal) return decisionRefusal;
    const desiredEnabled = loadConfig().clientIntegrations?.["claude-desktop"] !== false;
    committedDesiredEnabled = desiredEnabled;
    const current = loadConfig();
    const fingerprint = current.claudeCode?.desktopProfile?.appliedFingerprint ?? null;

    if (!body.enabled) {
      // Picker mode goes first: stop terminating claude.ai, drop its profile and trust.
      return await runPickerTransition(current, async ops => {
        const pickerOff = await ops.disableLocked({ persist: false });
        const firstPartyRemoved = await removeDesktopFirstPartySettled(loadConfig);
        if (!firstPartyRemoved.ok) {
          return postCommitRefusal(409, "claude-desktop", "write_failed",
            `Claude Code settings could not be read (${firstPartyRemoved.path}); the first-party proxy env was left in place.`, { desiredEnabled });
        }
        const removed = await settleConfigRoot(configRoot(), () => (ctx.deps.removeDesktop3pStandardPivot ?? removeDesktop3pStandardPivot)({ appliedFingerprint: readConfigForAdmittedMutation().claudeCode?.desktopProfile?.appliedFingerprint ?? null }));
        if (removed.kind === "cleanup_incomplete") {
          return postCommitRefusal(500, "claude-desktop", "cleanup_incomplete",
            "Claude Desktop now points at standard mode, but credential cleanup is incomplete.",
            { desiredEnabled, residualPaths: removed.residualPaths ?? [] });
        }
        if (!removed.ok) {
          return postCommitRefusal(409, "claude-desktop", removed.reason === "metadata_unreadable" ? "metadata_unreadable" : "write_failed",
            "Claude Desktop configuration could not be changed safely.", { desiredEnabled });
        }
        const changed = removed.changed || firstPartyRemoved.changed;
        return jsonResponse({
          ok: true, clientId: "claude-desktop", changed, state: "absent", desiredEnabled,
          message: [
            changed ? "Claude Desktop integration disabled." : "Claude Desktop integration is already off.",
            firstPartyRemoved.retainedFor === "cli" ? "Shared first-party settings remain for Claude Code CLI." : "",
            pickerCleanupNote(pickerOff),
          ].filter(Boolean).join(" "),
        } satisfies NativeToggleEnvelope);
      });
    }

    if (resolveClaudeDesktopApplyMode(current, observeClaudeDesktopMode(current)) === "first-party") {
      const startRefusal = interceptStartRefusal(ctx);
      if (startRefusal) return startRefusal;
      const started = await ensureManagementClaudeIntercept(ctx);
      if (!started.ok) return jsonResponse({ ...started, code: started.reason }, 409);
      const { claudeInterceptProxyPort } = await import("../../claude/intercept/runtime");
      const configured = claudeInterceptProxyPort(current, current.port ?? 10100);
      if (started.state.proxyPort !== configured) return jsonResponse({ ok: false, code: "port_mismatch", bound: started.state.proxyPort, configured }, 409);
      // The whole switch runs under the picker lock, in today's order: env first, then gateway cleanup.
      return await runPickerTransition(current, async ops => {
        let rollback!: ReturnType<typeof captureDesktopFirstPartyRollback>;
        const applied = await withFirstPartySecretsSettled(getConfigDir(), () => {
          const fresh = readConfigForAdmittedMutation(); rollback = captureDesktopFirstPartyRollback(fresh); return applyDesktopFirstParty(fresh);
        });
        if (!applied.ok) {
          const reason = applied.reason === "foreign_env" || applied.reason === "intercept_disabled" ? applied.reason : "write_failed";
          return postCommitRefusal(applied.reason === "unreadable" || applied.reason === "ca_unavailable" ? 500 : 409, "claude-desktop", reason,
            firstPartyRefusalMessage(applied.reason, applied.path), { desiredEnabled, ...(applied.diagnostic ? { diagnostic: applied.diagnostic } : {}) });
        }
        let gatewayRemoved = false, modeCommitted = false;
        try {
        const library = inspectDesktop3pConfigLibrary({ appliedFingerprint: fingerprint });
        if (library.kind === "gateway_ours" || library.kind === "gateway_drifted") {
          let removed: ReturnType<typeof removeDesktop3pStandardPivot>;
          try { removed = await settleConfigRoot(configRoot(), () => (ctx.deps.removeDesktop3pStandardPivot ?? removeDesktop3pStandardPivot)({ appliedFingerprint: readConfigForAdmittedMutation().claudeCode?.desktopProfile?.appliedFingerprint ?? null, replaceWhileEnabled: true })); }
          catch (error) {
            removed = { ok: false, changed: false, kind: "write_failed", libraryPath: library.libraryPath,
              reason: error instanceof WindowsSecretAclSettleTimeoutError ? "acl_settlement_timeout" : "desktop_mutation_failed" };
          }
          if (!removed.ok && !removed.changed && applied.changed && !await rollbackDesktopFirstPartySettled(getConfigDir(), rollback).catch(() => false)) {
            return postCommitRefusal(500, "claude-desktop", "write_failed",
              "Gateway cleanup and first-party settings rollback did not complete.", { desiredEnabled });
          }
          const partialModeWarning = !removed.ok && removed.changed && !await persistDesktopModeMarker(ctx.config, "first-party")
            ? " First-party is active but its mode marker was not saved." : "";
          if (removed.kind === "cleanup_incomplete") {
            return postCommitRefusal(500, "claude-desktop", "cleanup_incomplete",
              "Claude Desktop now points at standard mode, but gateway credential cleanup is incomplete; the first-party connection remains active." + partialModeWarning,
              { desiredEnabled, residualPaths: removed.residualPaths ?? [] });
          }
          if (!removed.ok) {
            return postCommitRefusal(409, "claude-desktop", removed.reason === "metadata_unreadable" ? "metadata_unreadable" : "write_failed",
              "The gateway profile could not be removed safely; the mode switch is incomplete." + partialModeWarning, { desiredEnabled });
          }
          gatewayRemoved = removed.changed;
        }
        const modeSaved = await persistDesktopModeMarker(ctx.config, "first-party");
        modeCommitted = modeSaved;
        const changed = applied.changed || gatewayRemoved;
        // Picker mode is on by default in first-party; only a committed mode turns it on.
        const picker = modeSaved && pickerPreferenceOn(loadConfig())
          ? await ops.enableLocked({ persist: false, context: "server" })
          : null;
        return jsonResponse({
          ok: true, clientId: "claude-desktop", changed, state: "current", desiredEnabled,
          ...(!modeSaved ? { reason: "first_party_mode_unsaved" } : {}),
          message: [
            changed
              ? "Claude Desktop integration enabled (first-party). Fully quit and reopen Claude Desktop."
              : "Claude Desktop integration is already on.",
            FIRST_PARTY_ACCOUNT_RISK.message,
            picker ? pickerStateNote(picker) : "",
            modeSaved ? "" : "The first-party mode marker could not be saved to config; status may report the mode as unsaved.",
          ].filter(Boolean).join(" "),
        } satisfies NativeToggleEnvelope);
        } catch {
          const retained = gatewayRemoved || modeCommitted;
          const restored = retained || !applied.changed || await rollbackDesktopFirstPartySettled(getConfigDir(), rollback).catch(() => false);
          return postCommitRefusal(500, "claude-desktop", "write_failed",
            retained ? "First-party settings were applied; follow-up did not complete."
              : restored ? "First-party settings were rolled back; Desktop enable intent remains saved." : "first-party settings rollback did not complete",
            { desiredEnabled });
        }
      });
    }

    const fetchModels = ctx.deps.fetchAllModels ?? defaultFetchAllModels;
    try {
      const fetched = await fetchModels(current);
      return await runPickerTransition(current, async ops => {
        let latest = loadConfig();
        const latestDesiredEnabled = latest.clientIntegrations?.["claude-desktop"] !== false;
        if (!latestDesiredEnabled) {
          return postCommitRefusal(409, "claude-desktop", "desired_state_changed",
            "Claude Desktop enable was cancelled because the desired state changed to off.", { desiredEnabled: latestDesiredEnabled });
        }
        // Picker mode belongs to first-party: stop terminating claude.ai before the gateway lands.
        const pickerOff = await ops.disableLocked({ persist: false });
        let writtenProfile: NonNullable<ManagementContext["config"]["claudeCode"]>["desktopProfile"];
        const result = await settleConfigRoot(configRoot(), () => {
          latest = readConfigForAdmittedMutation();
          if (latest.clientIntegrations?.["claude-desktop"] === false) return null;
          writtenProfile = latest.claudeCode?.desktopProfile;
          const routed = filterCatalogVisibleModels(fetched, latest).map(model => ({ provider: model.provider, id: model.id, contextWindow: model.contextWindow }));
          const runtime = (ctx.deps.readRuntimePort ?? readRuntimePort)(process.pid);
          return (ctx.deps.writeDesktop3pConfig ?? writeDesktop3pConfig)(runtime?.port ?? latest.port,
            [...desktopVisibleNativeSlugs(latest)], routed, latest.apiKeys?.[0]?.key, "static", writtenProfile, nativeContextLimits(latest));
        });
        if (result === null) return postCommitRefusal(409, "claude-desktop", "desired_state_changed", "Desktop enable was cancelled because desired state changed to off.", { desiredEnabled: false });
        if (!result.written) return postCommitRefusal(500, "claude-desktop", "write_failed", "Claude Desktop apply failed.", { desiredEnabled: latestDesiredEnabled });
        const committed = await settleConfigRoot(configRoot(), () => persistCommittedDesktopGateway(ctx.config, writtenProfile, result.fingerprint)).catch(() => {
          return { ok: false, reason: "unavailable" } as const;
        });
        const stateWarning = committed.ok ? "" : " The committed gateway mode/profile state was not saved.";
        const removed = await removeDesktopFirstPartySettled(loadConfig);
        if (!removed.ok) return postCommitRefusal(500, "claude-desktop", "write_failed", "Gateway applied, but first-party settings cleanup did not complete." + stateWarning, { desiredEnabled: latestDesiredEnabled });
        return jsonResponse({
          ok: true, clientId: "claude-desktop", changed: true, state: "current", desiredEnabled: latestDesiredEnabled,
          ...(!committed.ok ? { reason: "gateway_state_unsaved" } : {}),
          message: [
            "Claude Desktop integration enabled.",
            stateWarning,
            removed.retainedFor === "cli" ? "Shared first-party settings remain for Claude Code CLI." : "",
            pickerCleanupNote(pickerOff),
          ].filter(Boolean).join(" "),
        } satisfies NativeToggleEnvelope);
      });
    } catch {
      return postCommitRefusal(500, "claude-desktop", "write_failed", "Claude Desktop apply failed.", { desiredEnabled });
    }
  })();
  try {
    return await claudeDesktopToggleFlight;
  } catch (error) {
    if (committedDesiredEnabled !== undefined) {
      return postCommitRefusal(500, "claude-desktop", "write_failed",
        error instanceof WindowsSecretAclSettleTimeoutError
          ? "Claude Desktop intent was saved, but configuration cleanup or apply did not complete because config-directory ACL settlement timed out."
          : "Claude Desktop intent was saved, but configuration cleanup or apply did not complete.",
        { desiredEnabled: committedDesiredEnabled,
          ...(error instanceof WindowsSecretAclSettleTimeoutError && resolveClaudeDesktopApplyMode(ctx.config, observeClaudeDesktopMode(ctx.config)) === "first-party"
            ? { diagnostic: { stage: "ca", cause: "ETIMEDOUT" } as const } : {}) });
    }
    if (!(error instanceof WindowsSecretAclSettleTimeoutError)) throw error;
    if (resolveClaudeDesktopApplyMode(ctx.config, observeClaudeDesktopMode(ctx.config)) === "first-party") {
      return jsonResponse({ error: "native integration change failed", code: "native_integration_failed", clientId: "claude-desktop",
        reason: "write_failed", message: "Config-directory ACL settlement timed out. Nothing was written.",
        diagnostic: { stage: "ca", cause: "ETIMEDOUT" } }, 500);
    }
    return refusal(500, "claude-desktop", "write_failed", "Config-directory ACL settlement timed out. Nothing was written.");
  } finally {
    claudeDesktopToggleFlight = null;
  }
}


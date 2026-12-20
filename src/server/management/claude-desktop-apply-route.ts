/**
 * POST /api/claude-desktop/apply.
 */
import { readConfigForAdmittedMutation } from "../../config/persisted-mutation";
import { mirrorDesiredEnabledOntoSnapshot, persistDesktopModeField, persistDesktopProfileField } from "./claude-desktop-config-writers";
import { getConfigDir as configRoot, withConfigDirHardeningSettled as settleConfigRoot } from "../../config/paths";
import { WindowsSecretAclSettleTimeoutError } from "../../lib/windows-secret-acl";
import { ensureManagementClaudeIntercept, interceptStartRefusal } from "./claude-intercept-routes";
import { persistCommittedDesktopGateway } from "../../claude/desktop-gateway-state";
import { nativeContextLimits } from "../../codex/catalog";
import { loadConfig } from "../../config";
import { jsonResponse } from "../auth-cors";
import { buildClaudeDesktopState } from "./shared";
import { readOptionalManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";
import { managementInferencePort } from "./context";
import type { ManagementContext } from "./context";

export async function handleClaudeDesktopApplyRoute(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, syncClaudeAgentDefsBestEffort } = ctx;
    if (url.pathname === "/api/claude-desktop/apply" && req.method === "POST") {
      let committedIntent = false, savedProfile = false, pickerDisabled = false;
      let appliedMode: "first-party" | "gateway" | undefined, appliedPath = "", modeCommitted = false;
      try {
        // #859: the CLI delegates here so the registry is built in the serving
        // process. `mode` selects the Desktop mode: `first-party` (default when the
        // install has no gateway profile) or `gateway`; the legacy gateway shapes
        // (static/hybrid/discovery) still select gateway with that library layout.
        let mode: "static" | "hybrid" | "discovery" = "static";
        let parsed: unknown;
        try {
          parsed = await readOptionalManagementJsonBody(req);
        } catch (error) {
          rethrowManagementBodyTooLarge(error);
          return jsonResponse({ error: "invalid JSON body" }, 400);
        }
        const { resolveClaudeDesktopApplyMode, observeClaudeDesktopMode, applyDesktopFirstParty, withFirstPartySecretsSettled, captureDesktopFirstPartyRollback, rollbackDesktopFirstPartySettled, removeDesktopFirstPartySettled } = await import("../../claude/desktop-first-party");
        const requested = (parsed as { mode?: unknown } | null)?.mode;
        let desktopMode: "first-party" | "gateway" = resolveClaudeDesktopApplyMode(config, observeClaudeDesktopMode(config));
        if (requested !== undefined) {
          if (requested === "static" || requested === "hybrid" || requested === "discovery") {
            mode = requested;
            desktopMode = "gateway";
          } else if (requested === "gateway" || requested === "first-party") {
            desktopMode = requested;
          } else {
            return jsonResponse({ error: "mode must be first-party, gateway, static, hybrid, or discovery" }, 400);
          }
        }
        // #859: a delegated CLI apply carries the profile it just saved — the
        // daemon's own config can be older, and building state from it would
        // apply (and persist) the stale profile over the newer one.
        const bodyProfile = (parsed as { profile?: unknown } | null)?.profile;
        let profileOverride: Parameters<typeof buildClaudeDesktopState>[1];
        if (bodyProfile !== undefined) {
          const { parseDesktopProfile } = await import("../../claude/desktop-profile");
          try {
            profileOverride = parseDesktopProfile(bodyProfile);
          } catch (error) {
            return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 400);
          }
        }
        if (desktopMode === "first-party") {
          const refusal = interceptStartRefusal(ctx);
          if (refusal) return refusal;
          const started = await ensureManagementClaudeIntercept(ctx);
          if (!started.ok) return jsonResponse({ ...started, code: started.reason }, 409);
          const { claudeInterceptProxyPort } = await import("../../claude/intercept/runtime");
          const configured = claudeInterceptProxyPort(config, config.port ?? 10100);
          if (started.state.proxyPort !== configured) return jsonResponse({ ok: false, code: "port_mismatch", bound: started.state.proxyPort, configured }, 409);
          const { setHomeIntegrationEnabled } = await import("../../routing/home-route-capture");
          const desired = await withFirstPartySecretsSettled(configRoot(), () => {
            const result = setHomeIntegrationEnabled("claude-desktop", true);
            if (result.ok) mirrorDesiredEnabledOntoSnapshot(config, "claude-desktop", true);
            return result;
          });
          if (!desired.ok) return "path" in desired ? jsonResponse({ ...desired, code: desired.reason }, 500)
            : jsonResponse({ error: desired.message }, desired.retryable ? 409 : 500);
          committedIntent = true;
          const { pickerPreferenceOn, pickerStatusFor, runPickerTransition } = await import("./claude-desktop-picker-routes");
          // The whole switch runs under the picker lock, in today's order: env first, then gateway cleanup.
          return await runPickerTransition(config, async ops => {
            const { inspectDesktop3pConfigLibrary, removeDesktop3pStandardPivot } = await import("../../claude/desktop-3p");
            let rollback!: ReturnType<typeof captureDesktopFirstPartyRollback>;
            const { getConfigDir } = await import("../../config/paths");
            const applied = await withFirstPartySecretsSettled(getConfigDir(), () => { rollback = captureDesktopFirstPartyRollback(config); return applyDesktopFirstParty(config); });
            if (!applied.ok) {
              const { firstPartyRefusalMessage } = await import("./native-integration-routes");
              return jsonResponse({
                error: firstPartyRefusalMessage(applied.reason, applied.path),
                code: "claude_desktop_first_party_refused",
                reason: applied.reason,
                path: applied.path,
                ...(applied.diagnostic ? { diagnostic: applied.diagnostic } : {}),
              }, applied.reason === "foreign_env" || applied.reason === "intercept_disabled" ? 409 : 500);
            }
            appliedMode = "first-party"; appliedPath = applied.path;
            let gatewayRemoved = false;
            try {
            // Remove the gateway only after the replacement env was written.
            const appliedFingerprint = config.claudeCode?.desktopProfile?.appliedFingerprint ?? null;
            const library = inspectDesktop3pConfigLibrary({ appliedFingerprint });
            if (library.kind === "gateway_ours" || library.kind === "gateway_drifted") {
              let removed: ReturnType<typeof removeDesktop3pStandardPivot>;
              try { removed = await settleConfigRoot(configRoot(), () => (deps.removeDesktop3pStandardPivot ?? removeDesktop3pStandardPivot)({ appliedFingerprint: readConfigForAdmittedMutation().claudeCode?.desktopProfile?.appliedFingerprint ?? null, replaceWhileEnabled: true })); }
              catch (error) {
                removed = { ok: false, changed: false, kind: "write_failed", libraryPath: library.libraryPath,
                  reason: error instanceof WindowsSecretAclSettleTimeoutError ? "acl_settlement_timeout" : "desktop_mutation_failed" };
              }
              if (!removed.ok) {
                const restored = removed.changed || !applied.changed || await rollbackDesktopFirstPartySettled(getConfigDir(), rollback).catch(() => false);
                if (!removed.changed && restored && applied.changed) appliedMode = undefined;
                const modeSaved = !removed.changed || (await persistDesktopModeField(config, "first-party")).ok;
                const warning = [restored ? "" : "first-party settings rollback did not complete",
                  modeSaved ? "" : "first-party is active but its mode marker was not saved"].filter(Boolean).join("; ");
                return jsonResponse({
                  error: removed.kind === "cleanup_incomplete"
                    ? "Claude Desktop now points at standard mode, but gateway credential cleanup is incomplete; the first-party connection remains active."
                    : !restored ? "The gateway profile could not be removed and first-party settings rollback did not complete; the mode switch is incomplete."
                    : "The gateway profile could not be removed safely, so first-party mode was not applied.",
                  code: "claude_desktop_gateway_removal_failed",
                  desiredEnabled: true, saved: removed.changed && modeSaved, applied: removed.changed || !restored || !applied.changed,
                  ...(warning ? { warning } : {}),
                  reason: removed.reason ?? removed.kind,
                  ...(removed.residualPaths ? { residualPaths: removed.residualPaths } : {}),
                }, removed.kind === "cleanup_incomplete" ? 500 : 409);
              }
              gatewayRemoved = removed.changed;
            }
            const modeSaved = await persistDesktopModeField(config, "first-party");
            modeCommitted = modeSaved.ok;
            const { firstPartyAccountRisk } = await import("../../claude/desktop-risk");
            // Picker mode is on by default in first-party; only a committed mode turns it on.
            const picker = modeSaved.ok && pickerPreferenceOn(loadConfig())
              ? await ops.enableLocked({ persist: false, context: "server" })
              : await pickerStatusFor(loadConfig());
            if (modeSaved.ok) await syncClaudeAgentDefsBestEffort();
            return jsonResponse({
              ok: true,
              mode: "first-party",
              saved: modeSaved.ok,
              applied: true,
              changed: applied.changed || gatewayRemoved,
              gatewayRemoved,
              path: applied.path,
              proxyPort: applied.proxyPort,
              caCertPath: applied.env.NODE_EXTRA_CA_CERTS,
              riskWarning: firstPartyAccountRisk(),
              picker,
              ...(modeSaved.ok ? {} : { warning: `First-party env was applied, but the mode marker was not saved (${modeSaved.reason}).` }),
            });
            } catch {
              const retained = gatewayRemoved || modeCommitted;
              const restored = retained || !applied.changed || await rollbackDesktopFirstPartySettled(getConfigDir(), rollback).catch(() => false);
              return jsonResponse({ error: "First-party mode follow-up did not complete", code: "claude_desktop_gateway_removal_failed",
                desiredEnabled: true, saved: modeCommitted, applied: retained || !restored || !applied.changed,
                warning: retained ? "First-party settings remain applied."
                  : restored ? "First-party settings were rolled back; Desktop enable intent remains saved." : "first-party settings rollback did not complete" }, 500);
            }
          });
        }
        const { claudeDesktopIntegrationEnabled } = await import("../../codex/desired-state");
        const { setHomeIntegrationEnabled } = await import("../../routing/home-route-capture");
        const desired = await settleConfigRoot(configRoot(), () => {
            const result = setHomeIntegrationEnabled("claude-desktop", true);
            if (result.ok) mirrorDesiredEnabledOntoSnapshot(config, "claude-desktop", true);
            return result;
          });
        if (!desired.ok) return jsonResponse({ error: desired.message }, desired.retryable ? 409 : 500);
        committedIntent = true;
        // Disk now says ON; the reused server snapshot must agree, or the native
        // GET reports OFF and a later whole-snapshot save undoes this transition.
        const expectedProfile = structuredClone(loadConfig().claudeCode?.desktopProfile);
        const state = await buildClaudeDesktopState(config, profileOverride);
        // `setIntegrationEnabled` above wrote desired ON to DISK; it does not touch
        // this long-lived server snapshot. Saving the snapshot wholesale would carry
        // its stale `clientIntegrations` back over that write and turn the enable
        // action into an immediate self-cancelling OFF — the guard below would then
        // refuse the apply it was asked to perform. Persist ONLY the profile field.
        const profileSaved = await persistDesktopProfileField(config, state.profile, expectedProfile);
        if (!profileSaved.ok) {
          return jsonResponse({
            error: `Claude Desktop profile could not be saved (${profileSaved.reason}); nothing was applied.`,
            saved: false,
            applied: false,
            desiredEnabled: true,
          }, profileSaved.reason === "conflict" ? 409 : 500);
        }
        savedProfile = true;
        const { writeDesktop3pConfig } = await import("../../claude/desktop-3p");
        const { desktopVisibleNativeSlugs } = await import("../../codex/catalog");
        const routed = state.models
          .filter(model => model.available && !model.route.startsWith("native/"))
          .map(model => {
            const slash = model.route.indexOf("/");
            return { provider: model.route.slice(0, slash), id: model.route.slice(slash + 1), contextWindow: model.contextWindow };
          });
        const { runPickerTransition } = await import("./claude-desktop-picker-routes");
        const outcome = await runPickerTransition(config, async ops => {
          // State construction can await catalog work; never write from the stale
          // config captured before that await if another request turned Desktop off.
          let latest = loadConfig();
          if (!claudeDesktopIntegrationEnabled(latest)) {
            return { response: jsonResponse({
              error: "Claude Desktop apply was cancelled because the desired state changed to off.",
              code: "claude_desktop_apply_skipped",
              reason: "desired_state_changed",
              desiredEnabled: false,
              saved: true,
              applied: false,
            }, 409) };
          }
          // Picker mode belongs to first-party: stop terminating claude.ai before the gateway lands.
          const pickerOff = await ops.disableLocked({ persist: false });
          pickerDisabled = true;
          const result = await settleConfigRoot(configRoot(), () => {
            latest = readConfigForAdmittedMutation();
            if (!claudeDesktopIntegrationEnabled(latest) || JSON.stringify(latest.claudeCode?.desktopProfile) !== JSON.stringify(state.profile)) return null;
            return (deps.writeDesktop3pConfig ?? writeDesktop3pConfig)(
            managementInferencePort({ config: latest, deps }),
            [...desktopVisibleNativeSlugs(latest)],
            routed,
            latest.apiKeys?.[0]?.key,
            mode,
            state.profile,
            nativeContextLimits(latest),
          ); });
          if (result === null) return { response: jsonResponse({ error: "Desktop configuration changed during apply", code: "config_changed", saved: true, applied: false }, 409) };
          if (!result.written) return { response: jsonResponse({ error: result.reason ?? "Claude Desktop apply failed", saved: true, path: result.path }, 500) };
          appliedMode = "gateway"; appliedPath = result.path;
          const committed = await settleConfigRoot(configRoot(), () => persistCommittedDesktopGateway(config, state.profile, result.fingerprint)).catch(() => {
            return { ok: false, reason: "unavailable" } as const;
          });
          modeCommitted = committed.ok;
          const modeWarning = committed.ok ? undefined : `Gateway applied, but its mode/profile state was not saved (${committed.reason}).`;
          // The durable marker describes the committed gateway even if old-mode cleanup fails.
          const firstPartyRemoved = await removeDesktopFirstPartySettled(loadConfig);
          if (!firstPartyRemoved.ok) {
            return { response: jsonResponse({
              error: `Claude Code first-party settings cleanup did not complete (${firstPartyRemoved.path}); the gateway was applied.`,
              code: "claude_desktop_first_party_refused", reason: firstPartyRemoved.reason,
              applied: true, saved: committed.ok, mode: "gateway", path: result.path,
              ...(modeWarning ? { warning: modeWarning } : {}),
            }, 500) };
          }
          return { result, committed, modeWarning, pickerOff, firstPartyRemoved };
        });
        if (outcome.response) return outcome.response;
        const { result, committed, modeWarning, pickerOff, firstPartyRemoved } = outcome as Exclude<typeof outcome, { response: Response }>;
        const { claudeDesktopPolicyWarning, getCachedClaudeDesktopPolicy } = await import("../../claude/desktop-policy");
        const policyState = deps.probeClaudeDesktopPolicy
          ? await deps.probeClaudeDesktopPolicy({ platform: deps.platform ?? process.platform })
          : await getCachedClaudeDesktopPolicy({ platform: deps.platform ?? process.platform });
        const policyWarning = claudeDesktopPolicyWarning(policyState);
        const pickerWarning = pickerOff.residual?.length
          ? `Picker mode cleanup is incomplete (${pickerOff.residual.join(", ")}); run ocx claude desktop picker off.`
          : undefined;
        const warning = [modeWarning, policyWarning, pickerWarning,
          firstPartyRemoved.retainedFor === "cli"
            ? "Shared first-party settings remain for Claude Code CLI." : undefined].filter(Boolean).join(" ");
        return jsonResponse({
          ok: true,
          mode: "gateway",
          saved: committed.ok,
          applied: true,
          path: result.path,
          fingerprint: result.fingerprint,
          policyState,
          ...(warning ? { warning } : {}),
        });
      } catch (error) {
        rethrowManagementBodyTooLarge(error);
        if (committedIntent || error instanceof WindowsSecretAclSettleTimeoutError) return jsonResponse({
          error: error instanceof WindowsSecretAclSettleTimeoutError ? "Config-directory ACL settlement timed out" : "Desktop apply did not complete", code: "write_failed",
          ...(error instanceof WindowsSecretAclSettleTimeoutError ? { diagnostic: { stage: "ca", cause: "ETIMEDOUT" } } : {}),
          ...(committedIntent ? { desiredEnabled: true, saved: appliedMode ? modeCommitted : savedProfile, applied: appliedMode !== undefined,
            ...(appliedMode ? { mode: appliedMode, path: appliedPath } : {}),
            warning: `Desktop enable intent${savedProfile ? " and profile were" : " was"} saved; Desktop ${appliedMode ? "was applied but follow-up did not complete" : "was not applied"}.${pickerDisabled ? " Picker disable was already attempted." : ""}` } : {}),
        }, 500);
        return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 400);
      }
    }
  return null;
}

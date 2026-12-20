/**
 * PUT /api/claude-code. Reads stay in claude-code-agent-routes.ts.
 */
import {
  prepareClaudeCodePatch,
} from "./claude-code-settings-patch";
import {
  getConfigDir as configRoot,
  withConfigDirHardeningSettled as settleConfigRoot,
} from "../../config/paths";
import {
  WindowsSecretAclSettleTimeoutError,
} from "../../lib/windows-secret-acl";
import {
  ensureManagementClaudeIntercept,
  interceptStartRefusal,
} from "./claude-intercept-routes";
import {
  captureHomeRouteDefaultsBeforeHomeSwitch,
} from "../../routing/home-route-capture";
import {
  captureConfigTopLevelRollback,
} from "../../config/rebase-provenance";
import {
  ConfigWritePublishedError,
} from "../../config/persist-unlocked";
import {
  anthropicSidecarPatchError,
} from "../../config/schema/anthropic-account-pool";
import {
  adoptPersistedClaudeCode,
  mutatePersistedConfig,
  saveConfigPreservingClaudeCode,
} from "../../config";
import {
  OcxConfig,
} from "../../types";
import {
  visionCandidateRows,
  visionDescriberIsProvablyBlind,
  visionDescriberRejection,
} from "./vision-sidecar-options";
import {
  webSearchCandidateRows,
  webSearchModelIsRejected,
  webSearchModelRejection,
  sidecarSettingsAfterPatch,
  type WebSearchBackend,
} from "./web-search-sidecar-options";
import {
  jsonResponse,
} from "../auth-cors";
import {
  applySystemEnvToggle,
} from "../system-env";
import {
  readManagementJsonBody,
  rethrowManagementBodyTooLarge,
} from "./body";
import { type ManagementContext } from "./context";

export async function handleClaudeCodePutRoute(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, syncClaudeAgentDefsBestEffort } = ctx;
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

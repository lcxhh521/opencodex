/**
 * Claude Code settings routes. Agent settings keeps the other surfaces.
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
  interceptStatus,
} from "./claude-intercept-routes";
import {
  captureHomeRouteDefaultsBeforeHomeSwitch,
} from "../../routing/home-route-capture";
import {
  catalogModelSlug,
  filterCatalogVisibleModels,
  nativeContextLimits,
} from "../../codex/catalog";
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
  hasRoutedSlug,
} from "../../providers/slug-codec";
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
  sidecarAnthropicPoolOptions,
  sidecarSettingsAfterPatch,
  sidecarOptionsAuth,
  type WebSearchBackend,
} from "./web-search-sidecar-options";
import {
  inheritedAnthropicInstance,
} from "../../sidecar/auth";
import {
  jsonResponse,
} from "../auth-cors";
import {
  applySystemEnvToggle,
} from "../system-env";
import {
  fetchInitializedModels as fetchAllModels,
} from "./shared";
import {
  readManagementJsonBody,
  rethrowManagementBodyTooLarge,
} from "./body";
import { type ManagementContext } from "./context";

export async function handleClaudeCodeAgentRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, syncClaudeAgentDefsBestEffort } = ctx;
  // Claude Code inbound settings (GUI Claude ON toggle and Claude page).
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

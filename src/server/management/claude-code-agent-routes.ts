/**
 * Claude Code settings routes. Agent settings keeps the other surfaces.
 */
import {
  interceptStatus,
} from "./claude-intercept-routes";
import {
  catalogModelSlug,
  filterCatalogVisibleModels,
  nativeContextLimits,
} from "../../codex/catalog";
import {
  hasRoutedSlug,
} from "../../providers/slug-codec";
import {
  sidecarAnthropicPoolOptions,
  sidecarOptionsAuth,
} from "./web-search-sidecar-options";
import {
  inheritedAnthropicInstance,
} from "../../sidecar/auth";
import {
  jsonResponse,
} from "../auth-cors";
import {
  fetchInitializedModels as fetchAllModels,
} from "./shared";
import {
  readManagementJsonBody,
  rethrowManagementBodyTooLarge,
} from "./body";
import { type ManagementContext } from "./context";
import { handleClaudeCodePutRoute } from "./claude-code-put-route";

export async function handleClaudeCodeAgentRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps } = ctx;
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
  {
    const claudeCodePut = await handleClaudeCodePutRoute(ctx);
    if (claudeCodePut) return claudeCodePut;
  }
  return null;
}

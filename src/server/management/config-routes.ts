import { autoSpeedSettings } from "../../config/schema/auto-speed";
import { readConfigForAdmittedMutation } from "../../config/persisted-mutation";
import { getConfigDir as configRoot, withConfigDirHardeningSettled as settleConfigRoot } from "../../config/paths";
import { WindowsSecretAclSettleTimeoutError } from "../../lib/windows-secret-acl";
import { getMainAccountExternalUsageWarning } from "../../codex/main-account-external-usage";
import { getObservedMainQuotaIdentityKey } from "../../codex/main-account-cache";
import { mainHardLockOverridesSnapshot } from "./main-hard-lock-unlock-route";
import { MAX_COMPACTION_ADDITIONAL_INSTRUCTIONS } from "../../config/schema/leaf-validators";
import { routedCompactionPrompt } from "../../responses/compaction";
import { captureConfigTopLevelRollback } from "../../config/rebase-provenance";
import { getReplayRefusalRetryable } from "../../lib/upstream-retry";
import { isCodexReserveEnabled } from "../../config/reserve-capability";
import { readConfigDiagnostics } from "../../config/diagnostics";
import type { IntegrationClientId } from "../../integrations/registry";
import { isDeepStrictEqual } from "node:util";
import { nativeContextLimits } from "../../codex/catalog";
import { describeCodexDesktopSwitches, observedCodexDesktopSwitchApply } from "../../codex/desktop-switches";
import { codexAutoStartEnabled, loadConfig, saveConfigPreservingClaudeCode } from "../../config";
import { captureDesktopAppliedMarker, commitDesktopAppliedMarker } from "../../claude/desktop-applied-marker";
import { isDefaultShadowSourceModels, shadowSourceModelOptions, shadowSourceModels } from "../../lib/shadow-call";
import { getMainAccountHardLockStatus, isMainAccountHardLockEnabled } from "../../codex/main-account-hard-lock";
import { codexAccountPickerEnabled } from "../../codex/account-namespaces";
import { siblingOfLivePort } from "../../codex/sibling-start";
import { handleSidecarSettingsRoutes } from "./sidecar-settings-routes";
import { handleSettingsPutRoute } from "./settings-put-route";
import { recoverySnapshot } from "./settings-recovery-snapshot";
import { providerHasStoredApiKey } from "../../providers/api-keys";
import type { OcxConfig } from "../../types";
import {
  normalizeShadowCallSourceModels,
  shadowCallFollowConversationError,
  shadowCallSourceModelsError,
  shadowCallTargetError,
} from "./shadow-call-validation";
import { autoReviewOverrideConfigError } from "../../config/provider-validation";
import { ConfigWritePublishedError } from "../../config/persist-unlocked";
import { jsonResponse, safeConfigDTO } from "../auth-cors";
import { withProviderCatalogCapabilityDTO } from "./provider-capability-config";
import { getCachedStartupHealth, getStartupHealthSnapshot, invalidateStartupHealthCache } from "../startup-health-cache";
import { runWindowsTrayAction } from "../windows-tray-control";
import { runStartupInstallAction, type StartupInstallAction } from "../startup-action-control";
import { displayCodexRuntimePath, effortClampAppliesToRuntime, getCodexRuntimeSnapshot, liveRemovedEfforts, loadLastEffortClamp } from "../../codex/runtime";
import { isPlainRecord, fetchAllModels } from "./shared";
import type { ManagementContext } from "./context";
import { readManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";

export function quotaAutoRefreshSettings(config: OcxConfig) {
  return Object.fromEntries(Object.entries(config.codexQuotaAutoRefresh ?? {}).map(([id, setting]) => [
    id,
    { fiveHour: setting.fiveHour === true, weekly: setting.weekly === true },
  ]));
}

/** The complete shadow-call settings body shared by GET and a successful PUT. */
function shadowCallSettingsResponse(config: OcxConfig) {
  const sci = config.shadowCallIntercept ?? {};
  return {
    enabled: sci.enabled === true,
    model: sci.model ?? "",
    sourceModels: shadowSourceModels(sci.sourceModels),
    sourceModelOptions: shadowSourceModelOptions(sci.sourceModels),
    followConversation: { ...sci.followConversation },
  };
}

/** One client's outcome from a fan-out sync. Absent from the list means "left alone". */
interface ClientIntegrationSyncOutcome {
  readonly client: "grok" | "claude-desktop" | IntegrationClientId;
  readonly ok: boolean;
  readonly changed?: boolean;
  readonly reason?: string;
  readonly profileId?: number;
}

/** Only the Desktop write's own applied markers may change during a background projection. */
function clientProjectionConfig(config: OcxConfig): OcxConfig {
  const snapshot = structuredClone(config);
  const profile = snapshot.claudeCode?.desktopProfile;
  if (profile) {
    delete profile.appliedFingerprint;
    delete profile.appliedAt;
  }
  return snapshot;
}

/**
 * Re-inject native clients that are switched ON and every file integration whose
 * OpenCodex ownership record is the operator's durable opt-in.
 *
 * Only Codex used to run here, so a catalog change reached Codex and nothing else: a Grok
 * fence or a written Desktop profile kept the context windows it was created with until the
 * next `ocx start`. The startup path already gates each client on its own toggle
 * (`src/cli/index.ts`), and this is that same fan-out for the on-demand command.
 *
 * File integrations use the catalog-refresh coordinator so owned blocks are
 * updated without claiming unowned files. Aside remains on its multi-profile
 * server-owned path inside that coordinator.
 *
 * A client that is OFF or never connected is omitted from the result rather than reported as skipped — the
 * caller has to be able to tell "not touched" from "tried and failed". A client that fails
 * does not fail the sync: Codex is the one that matters for routing, and a broken Grok file
 * should surface as a warning, not as a 500 on a command that did its main job.
 */
export async function syncEnabledClientIntegrations(
  port: number | undefined,
  config: OcxConfig,
  deps: Pick<ManagementContext["deps"],
    "fetchAllModels" | "refreshOwnedCatalogIntegrations" | "writeDesktop3pConfig"> = {},
  options: { unattended?: { isCurrent: () => boolean } } = {},
): Promise<ClientIntegrationSyncOutcome[]> {
  // A sibling instance passes its OWN port here; the Grok fence and the Desktop gateway profile
  // stay on the live owner's (`src/codex/sibling-start.ts`).
  if (port === undefined || siblingOfLivePort() !== null) return [];
  const projectionConfig = options.unattended ? clientProjectionConfig(config) : undefined;
  const { claudeDesktopIntegrationEnabled, grokIntegrationEnabled, localClientSyncAllowed } = await import("../../codex/desired-state");
  const out: ClientIntegrationSyncOutcome[] = [];
  const unattended = options.unattended;
  const admit = () => {
    if (!unattended!.isCurrent()) return false;
    const fresh = loadConfig();
    return localClientSyncAllowed(fresh) && isDeepStrictEqual(clientProjectionConfig(fresh), projectionConfig);
  };
  const stale = () => unattended !== undefined && !admit();
  if (stale()) return out;
  const grok = unattended ? await import("../../grok/inject") : undefined;

  if (grokIntegrationEnabled(config) && (!grok || grok.grokManagedBlockPresent())) {
    try {
      const { syncGrokConfig } = await import("../../grok/sync");
      if (stale()) return out;
      const grokDeps = grok ? {
        fetchAllModels: deps.fetchAllModels ?? (await import("../management-api")).fetchAllModels,
        injectGrokConfig: ((...args: Parameters<typeof grok.injectGrokConfig>) =>
          admit() && grokIntegrationEnabled(loadConfig()) && grok.grokManagedBlockPresent()
            ? grok.injectGrokConfig(...args)
            : { ok: true, changed: false, message: "Grok refresh skipped" }),
      } : undefined;
      const r = unattended
        ? await syncGrokConfig(port, config, {
          ...config.hostname ? { hostname: config.hostname } : {},
          refreshOnly: { admit },
        }, grokDeps)
        : await syncGrokConfig(port, config, config.hostname ? { hostname: config.hostname } : {}, grokDeps);
      out.push(r.ok
        ? { client: "grok", ok: true, changed: r.changed === true }
        : { client: "grok", ok: false, reason: r.message });
    } catch (error) {
      out.push({ client: "grok", ok: false, reason: error instanceof Error ? error.message : String(error) });
    }
  }

  if (stale()) return out;
  const { observeClaudeDesktopMode, resolveClaudeDesktopMode } = await import("../../claude/desktop-first-party");
  // A first-party Desktop must never get a gateway profile written and selected by a sync.
  if (claudeDesktopIntegrationEnabled(config) && resolveClaudeDesktopMode(config, observeClaudeDesktopMode(config)) !== "first-party"
    && (!unattended || !!config.claudeCode?.desktopProfile?.appliedFingerprint)) {
    try {
      const { writeDesktop3pConfig } = await import("../../claude/desktop-3p");
      const { desktopVisibleNativeSlugs, filterCatalogVisibleModels } = await import("../../codex/catalog");
      const models = await (deps.fetchAllModels ?? fetchAllModels)(config);
      // Serialized with Desktop mode transitions (picker lock): a first-party switch cannot interleave.
      const { runPickerTransition } = await import("./claude-desktop-picker-routes");
      await runPickerTransition(config, () => settleConfigRoot(configRoot(), () => {
        // Discovery admits a concurrent OFF or settings edit. Re-read outside C:
        // the writer facade owns L and its final desired-state check under L→C.
        const latest = readConfigForAdmittedMutation();
        // Discovery awaited: the mode may have changed meanwhile. Re-resolve on the fresh read,
        // immediately before the writer, so a first-party switch during fetchAllModels still wins.
        if (stale()) return;
        if (claudeDesktopIntegrationEnabled(latest) && resolveClaudeDesktopMode(latest, observeClaudeDesktopMode(latest)) !== "first-party"
          && (!unattended || !!latest.claudeCode?.desktopProfile?.appliedFingerprint)) {
          const routed = filterCatalogVisibleModels(models, latest)
            .map(model => ({ provider: model.provider, id: model.id, contextWindow: model.contextWindow }));
          const writtenProfile = latest.claudeCode?.desktopProfile;
          const markerBaseline = captureDesktopAppliedMarker(writtenProfile);
          // Keep the attended writer's argument count unchanged, including its lock test seam.
          const writeArgs: Parameters<typeof writeDesktop3pConfig> = [
            port,
            [...desktopVisibleNativeSlugs(latest)],
            routed,
            latest.apiKeys?.[0]?.key,
            "static",
            writtenProfile,
            nativeContextLimits(latest),
          ];
          if (unattended) {
            writeArgs[7] = undefined;
            writeArgs[8] = { appliedFingerprint: writtenProfile!.appliedFingerprint!, admit };
          }
          const r = (deps.writeDesktop3pConfig ?? writeDesktop3pConfig)(...writeArgs);
          if (unattended && r.reason === "desktop_refresh_only_skipped") return;
          if (!r.written || !r.fingerprint) {
            out.push({ client: "claude-desktop", ok: false, reason: r.reason ?? "Claude Desktop write failed" });
          } else {
            const marked = commitDesktopAppliedMarker(markerBaseline, r.fingerprint);
            out.push(marked.status === "unavailable"
              ? { client: "claude-desktop", ok: false, reason: "Claude Desktop applied marker was not saved (" + marked.reason + ")" }
              : marked.value === false
              ? { client: "claude-desktop", ok: false, reason: "Claude Desktop desired profile changed during sync; applied marker skipped" }
              : { client: "claude-desktop", ok: true, changed: true });
          }
        }
      }));
    } catch (error) {
      out.push({ client: "claude-desktop", ok: false, reason: error instanceof Error ? error.message : String(error) });
    }
  }

  if (stale()) return out;
  const { catalogRefreshClientIds, refreshOwnedCatalogIntegrations } = await import("../../integrations/catalog-refresh");
  const refreshOwned = deps.refreshOwnedCatalogIntegrations ?? refreshOwnedCatalogIntegrations;
  out.push(...await refreshOwned({
    models: async () => {
      const { loadExportModels } = await import("./model-rows");
      return loadExportModels(config);
    },
    config,
    port,
  }, catalogRefreshClientIds(unattended ? "unattended" : "serverSync"),
  ...unattended ? [{ refreshOnly: true, admit }] as const : []));

  return out;
}


/** Serve validated settings and publish catalog-affecting changes after persistence. */
export async function handleConfigRoutes(ctx: ManagementContext): Promise<Response | null> {
  try { return await handleConfigRoutesImpl(ctx); }
  catch (error) {
    if (!(error instanceof WindowsSecretAclSettleTimeoutError)) throw error;
    return jsonResponse({ error: "Could not save settings", code: "write_failed", diagnostic: { stage: "ca", cause: "ETIMEDOUT" } }, 500);
  }
}

async function handleConfigRoutesImpl(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, convergeCodexCatalog } = ctx;
  const readStartupHealth = deps.getCachedStartupHealth ?? getCachedStartupHealth;
  // Settings only seed the dashboard chip; /api/startup-health owns the bounded fresh read.
  // Waiting on the Windows service-manager probe here held settings reads and saves open
  // for up to 15s, including the admin-token check. An injected reader stays authoritative.
  const readStartupHealthSnapshot = deps.getCachedStartupHealth ?? getStartupHealthSnapshot;
  if (url.pathname === "/api/config" && req.method === "GET") {
    const dto = safeConfigDTO(config) as { providers: Record<string, Record<string, unknown>> };
    for (const [name, provider] of Object.entries(config.providers)) {
      const publicProvider = dto.providers[name];
      if (publicProvider) publicProvider.hasApiKey = providerHasStoredApiKey(provider);
    }
    return jsonResponse(withProviderCatalogCapabilityDTO(dto, config));
  }

  if (url.pathname === "/api/config" && req.method === "PUT") {
    return jsonResponse({ error: "Full config PUT is disabled. Use /api/providers POST for provider changes." }, 405);
  }

  if (url.pathname === "/api/settings" && req.method === "GET") {
    let resolved: ReturnType<typeof getCodexRuntimeSnapshot>;
    try {
      // Full alternative discovery so newerAvailable warnings work, served stale-while-
      // revalidate: the sync resolver ran `codex --version` per candidate on this request and
      // froze the whole proxy for ~0.6s every memo expiry while the dashboard polled here.
      resolved = getCodexRuntimeSnapshot();
    } catch {
      resolved = {
        runtime: { command: "codex", version: null, source: "fallback" },
        failures: [],
      };
    }
    const lastClamp = loadLastEffortClamp();
    const clampActive = effortClampAppliesToRuntime(lastClamp, resolved.runtime);
    const warningParts: string[] = [];
    if (resolved.replacedConfigured) {
      warningParts.push(
        `Preferred Codex runtime is unavailable; using ${displayCodexRuntimePath(resolved.runtime.command)} instead.`,
      );
    } else if (
      resolved.runtime.source === "fallback"
      && resolved.failures.length > 0
      && !resolved.runtime.version
    ) {
      warningParts.push("No validated Codex runtime found; falling back to `codex`.");
    }
    if (clampActive) {
      const clampVersion = lastClamp?.runtimeVersion ?? resolved.runtime.version ?? "an older binary";
      warningParts.push(
        `Some reasoning effort options were hidden because OpenCodex used Codex ${clampVersion}.${resolved.newerAvailable ? " A newer Codex installation is available." : ""}`,
      );
    } else if (resolved.newerAvailable) {
      warningParts.push(
        `OpenCodex is using an older Codex binary (${resolved.runtime.version ?? "unknown"}). A newer Codex installation is available.`,
      );
    }
    return jsonResponse({
      // The dashboard renders request-log timestamps. Without this it formats them in the
      // BROWSER's zone, so a KST proxy viewed from a UTC browser reports every request nine
      // hours off (#725). Carried on settings rather than /api/logs because that route's
      // array response has four consumers that would have to change with it.
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      codexAutoStart: codexAutoStartEnabled(config),
      replayRefusalRetryable: getReplayRefusalRetryable(),
      port: config.port,
      hostname: config.hostname ?? "127.0.0.1",
      streamMode: config.streamMode ?? "auto",
      appOwnedMemoryBudgetMb: config.appOwnedMemoryBudgetMb ?? 256,
      codexAccountPickerEnabled: codexAccountPickerEnabled(config),
      codexQuotaAutoRefresh: quotaAutoRefreshSettings(config),
      // Absent means off, same convention: the GUI renders a plain switch without
      // needing to know that `undefined` and `false` mean the same thing here.
      ultraFastTier: config.ultraFastTier === true,
      ultraFastAccountIds: config.ultraFastAccountIds ?? null,
      ultraFastAccountIdsInvalid: (readConfigDiagnostics({ passive: true }).warnings ?? []).some(w => w.startsWith("ultraFastAccountIds")),
      autoSpeed: autoSpeedSettings(config),
      // Absent means on by default: the GUI renders a switch enabled unless explicit false.
      fastRows: config.fastRows !== false,
      codexMainAccountHardLock: isMainAccountHardLockEnabled(config),
      // Absent means off: the fallback is an extension of the lock, so the GUI renders
      // the extended fields empty unless an explicit section exists.
      codexMainAccountHardLockFallback: config.codexMainAccountHardLockFallback ?? null,
      mainAccountHardLock: { ...getMainAccountHardLockStatus(config),
        configIssues: (readConfigDiagnostics({ passive: true }).warnings ?? []).filter(w => w.startsWith("codexMainAccountHardLock")),
        overrides: mainHardLockOverridesSnapshot(config),
        externalUsage: getMainAccountExternalUsageWarning(getObservedMainQuotaIdentityKey()) },
      // Absent means the historical auto-open, so the GUI can render the toggle
      // without having to know that `undefined` and `true` mean the same thing.
      oauthOpenBrowser: config.oauthOpenBrowser !== false,
      showCodexCredits: config.showCodexCredits === true,
      // Absent means off (today's Design B injection), so the GUI/CLI render a plain switch.
      codexDesktopAuthless: config.codexDesktopAuthless === true,
      // Luna Reserve's own switch (#4961); before its one-time seed it still reads the legacy flag.
      codexReserveEnabled: isCodexReserveEnabled(config),
      // Absent keeps Design B remote compaction; true selects the dedicated provider identity.
      codexClientCompaction: config.codexClientCompaction === true,
      codexDesktopSwitches: describeCodexDesktopSwitches(config, await observedCodexDesktopSwitchApply()),
      compactionRouting: config.compactionRouting ?? null,
      compactionAdditionalInstructions: typeof config.compactionAdditionalInstructions === "string" && config.compactionAdditionalInstructions.trim()
        ? config.compactionAdditionalInstructions.replace(/\r\n?/g, "\n")
        : null,
      routedCompactionPromptDefaults: {
        standard: routedCompactionPrompt(false),
        preservePrefix: routedCompactionPrompt(true),
        maxAdditionalInstructionsLength: MAX_COMPACTION_ADDITIONAL_INSTRUCTIONS,
      },
      ...recoverySnapshot(config),
      reasoningRetention: config.reasoningRetention ?? null,
      // Absent means both phases keep their existing routes; the GUI renders that as "Off".
      memoryModels: config.memoryModels ?? null,
      startupHealth: await readStartupHealthSnapshot(config),
      codexRuntime: {
        path: displayCodexRuntimePath(resolved.runtime.command),
        version: resolved.runtime.version,
        source: resolved.runtime.source,
        newerAvailable: resolved.newerAvailable
          ? {
            path: displayCodexRuntimePath(resolved.newerAvailable.command),
            version: resolved.newerAvailable.version,
          }
          : null,
        catalogClamp: {
          active: clampActive,
          removedEfforts: clampActive ? [...liveRemovedEfforts(lastClamp)] : [],
          runtimeVersion: clampActive ? (lastClamp?.runtimeVersion ?? null) : null,
        },
        warning: warningParts.length > 0 ? warningParts.join(" ") : null,
      },
    });
  }

  if (url.pathname === "/api/startup-health" && req.method === "GET") {
    return jsonResponse(await readStartupHealth(config));
  }

  if (url.pathname === "/api/startup-action" && req.method === "POST") {
    let body: { action?: unknown; repair?: unknown };
    try { body = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    if (!body || !["install-service", "install-shim"].includes(String(body.action))) {
      return jsonResponse({ error: "action must be install-service or install-shim" }, 400);
    }
    if (body.repair !== undefined && typeof body.repair !== "boolean") {
      return jsonResponse({ error: "repair must be a boolean when provided" }, 400);
    }
    try {
      const action = body.action as StartupInstallAction;
      const repair = body.repair === true;
      const result = await (deps.runStartupInstallAction ?? runStartupInstallAction)(action, { repair });
      invalidateStartupHealthCache();
      return jsonResponse({ ok: true, action, repair, message: result.message });
    } catch (error) {
      return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  }

  if (url.pathname === "/api/windows-tray" && req.method === "GET") {
    if (process.platform !== "win32") return jsonResponse({ supported: false, installed: false, running: false, stale: false, summary: `unsupported on ${process.platform}` });
    try {
      return jsonResponse(await runWindowsTrayAction("status"));
    } catch (error) {
      return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  }

  if (url.pathname === "/api/windows-tray" && req.method === "POST") {
    let body: { action?: unknown };
    try { body = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    if (!body || !["install", "start", "stop", "uninstall"].includes(String(body.action))) {
      return jsonResponse({ error: "action must be install, start, stop, or uninstall" }, 400);
    }
    if (process.platform !== "win32") return jsonResponse({ error: "Windows tray is only supported on Windows" }, 400);
    try {
      const status = await runWindowsTrayAction(body.action as "install" | "start" | "stop" | "uninstall");
      return jsonResponse({ ok: true, status });
    } catch (error) {
      return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  }

  {
    const settingsRoute = await handleSettingsPutRoute(ctx);
    if (settingsRoute) return settingsRoute;
  }

  if (url.pathname === "/api/diagnostics/project-config" && req.method === "GET") {
    const { getCachedProjectConfigDiagnostics } = await import("../../codex/project-config-warnings");
    const { warnings, grouped } = getCachedProjectConfigDiagnostics();
    return jsonResponse({ warnings, grouped });
  }

  if (url.pathname === "/api/sync" && req.method === "POST") {
    const { syncModelsToCodex } = await import("../../codex/sync");
    const { attachStaleAppServerHint } = await import("../../codex/app-server-processes");
    const [{ readRuntimePort }, { loadConfig }] = await Promise.all([
      import("../../config/process-state"),
      import("../../config"),
    ]);
    // Never use the server-captured startup object for a durable integration
    // decision. A toggle may have persisted while this process was gathering.
    const runtime = readRuntimePort(process.pid);
    const config = loadConfig();
    const result = await syncModelsToCodex(runtime?.port, config, null);
    // A sync used to stop here, so a Grok fence or a Desktop profile kept whatever
    // context windows it was written with while the Codex catalog moved on. The
    // startup path already fans out to every enabled client; this is the same fan-out
    // for the on-demand command. Codex goes first because the others read its catalog.
    const integrations = result.status === "refused"
      ? []
      : await syncEnabledClientIntegrations(runtime?.port, config, deps);
    const status = result.status === "refused" ? 409 : (result.status === "skipped" || result.ok ? 200 : 500);
    return jsonResponse({
      ...attachStaleAppServerHint(result),
      ...(integrations.length > 0 ? { integrations } : {}),
      ...(result.ok ? {} : { error: result.message }),
    }, status);
  }

  if (url.pathname === "/api/update/check" && req.method === "GET") {
    const { normalizeUpdateChannel } = await import("../../update/job");
    const { packageRefresh } = await import("../../update/refresh-scheduler");
    const rawTag = url.searchParams.get("tag");
    if (rawTag && rawTag !== "latest" && rawTag !== "preview") {
      return jsonResponse({ error: "tag must be latest or preview" }, 400);
    }
    return jsonResponse(await (deps.checkPackageUpdate ?? packageRefresh.check)(normalizeUpdateChannel(rawTag)));
  }

  if (url.pathname === "/api/update/run" && req.method === "POST") {
    const { normalizeUpdateChannel, startUpdateJob, UpdateJobError, spawnGuiUpdateWorker } = await import("../../update/job");
    let body: { tag?: unknown; restart?: unknown };
    try { body = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    if (body.tag !== undefined && body.tag !== "latest" && body.tag !== "preview") {
      return jsonResponse({ error: "tag must be latest or preview" }, 400);
    }
    if (body.restart !== undefined && typeof body.restart !== "boolean") {
      return jsonResponse({ error: "restart boolean is required" }, 400);
    }
    try {
      const channel = normalizeUpdateChannel(body.tag as string | undefined);
      const { packageRefresh } = await import("../../update/refresh-scheduler");
      const checked = await (deps.checkPackageUpdate ?? packageRefresh.check)(channel);
      // Resolve the systemd-scope launcher before spawning: the first request
      // would otherwise run up to four sequential five-second probes inside
      // spawnSync on the shared event loop.
      const { resolveSystemdRunAsync, dashboardRestartRefusal } = await import("../../update/worker-launch");
      const systemdRun = process.platform === "linux" && process.env.INVOCATION_ID
        ? await resolveSystemdRunAsync()
        : undefined;
      const restart = body.restart !== false;
      // Refuse before any package mutation, with or without restart: the update stops the proxy
      // first, so a worker that dies with the service cgroup, or a restart aimed at a unit that
      // does not own this proxy, leaves the dashboard down (#7967).
      // Only an update that would actually run is refused; an unavailable update or a source
      // checkout keeps its own refusal from startUpdateJob.
      if (checked.canUpdate) {
        const { TASK } = await import("../../service/state");
        const refusal = (deps.dashboardRestartRefusal ?? dashboardRestartRefusal)({ systemdRun, unitName: TASK });
        if (refusal) return jsonResponse({ error: refusal, code: "update_restart_unsupervised" }, 409);
      }
      return jsonResponse({ ok: true, job: startUpdateJob(channel, restart, {
        checkForUpdateFn: () => checked,
        spawnWorkerFn: (jobId, runChannel, runRestart) =>
          spawnGuiUpdateWorker(jobId, runChannel, runRestart, { resolveSystemdRun: () => systemdRun }),
      }) });
    } catch (err) {
      if (err instanceof UpdateJobError) {
        return jsonResponse({ error: err.message, code: err.code }, err.status);
      }
      return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  }

  if (url.pathname === "/api/update/status" && req.method === "GET") {
    const { readUpdateJobForStatus } = await import("../../update/job");
    const job = readUpdateJobForStatus(url.searchParams.get("jobId"));
    if (!job) return jsonResponse({ error: "update job not found" }, 404);
    return jsonResponse({ ok: true, job });
  }


  const sidecarRoute = await handleSidecarSettingsRoutes(ctx);
  if (sidecarRoute) return sidecarRoute;

  if (url.pathname === "/api/shadow-call-settings" && req.method === "GET") {
    return jsonResponse(shadowCallSettingsResponse(config));
  }

  if (url.pathname === "/api/shadow-call-settings" && req.method === "PUT") {
    let raw: unknown;
    try { raw = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    if (!isPlainRecord(raw)) return jsonResponse({ error: "body must be a JSON object" }, 400);
    const body = raw as { enabled?: unknown; model?: unknown; sourceModels?: unknown; followConversation?: unknown };
    if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
      return jsonResponse({ error: "enabled must be a boolean" }, 400);
    }
    if (body.model !== undefined && typeof body.model !== "string") {
      return jsonResponse({ error: "model must be a string" }, 400);
    }
    const refusal = await settleConfigRoot(configRoot(), () => {
      const sourceModelsError = body.sourceModels === undefined ? null : shadowCallSourceModelsError(body.sourceModels);
      if (sourceModelsError) {
        return jsonResponse({ error: sourceModelsError, code: "shadow_call_source_invalid" }, 400);
      }
      // null clears the map; an object replaces it whole (#9096).
      const followConversationError = body.followConversation === undefined || body.followConversation === null
        ? null : shadowCallFollowConversationError(config, body.followConversation);
      if (followConversationError) {
        return jsonResponse({ error: followConversationError, code: "shadow_call_follow_invalid" }, 400);
      }
      const nextSourceModels = body.sourceModels === undefined
        ? undefined
        : normalizeShadowCallSourceModels(body.sourceModels as string[]);
      const candidateModel = typeof body.model === "string"
        ? body.model
        : body.enabled === true || body.sourceModels !== undefined
          ? config.shadowCallIntercept?.model
          : undefined;
      const targetError = shadowCallTargetError(config, candidateModel, nextSourceModels ?? config.shadowCallIntercept?.sourceModels);
      if (targetError) {
        return jsonResponse({ error: targetError, code: "shadow_call_target_invalid" }, 400);
      }
      const rollback = captureConfigTopLevelRollback(config, ["shadowCallIntercept"]);
      try {
        config.shadowCallIntercept = { ...config.shadowCallIntercept };
        if (typeof body.enabled === "boolean") config.shadowCallIntercept.enabled = body.enabled;
        if (typeof body.model === "string") {
          if (body.model === "") delete config.shadowCallIntercept.model;
          else config.shadowCallIntercept.model = body.model;
        }
        if (nextSourceModels) {
          // Drop a list that merely restates the built-in set, so future client
          // versions can move the defaults without pinning them here.
          if (isDefaultShadowSourceModels(nextSourceModels)) delete config.shadowCallIntercept.sourceModels;
          else config.shadowCallIntercept.sourceModels = nextSourceModels;
        }
        if (body.followConversation !== undefined) {
          const followConversation = (body.followConversation ?? {}) as Record<string, string>;
          if (Object.keys(followConversation).length === 0) delete config.shadowCallIntercept.followConversation;
          else config.shadowCallIntercept.followConversation = { ...followConversation };
        }
        (deps.saveConfigPreservingClaudeCode ?? saveConfigPreservingClaudeCode)(config);
      } catch (error) {
        if (!(error instanceof ConfigWritePublishedError)) rollback();
        throw error;
      }
      return null;
    });
    if (refusal) return refusal;
    return jsonResponse({ ok: true, ...shadowCallSettingsResponse(config) });
  }

  if (url.pathname === "/api/auto-review-settings" && req.method === "GET") {
    const override = config.autoReviewOverride ?? {};
    return jsonResponse({ enabled: override.enabled === true, model: override.model?.trim() ?? "" });
  }

  // #9489: the reviewer each synced catalog row resolves to and the setting that supplies it,
  // computed by the catalog writer's own resolution. Read-only; the selectors are catalog slugs.
  if (url.pathname === "/api/auto-review-settings/effective" && req.method === "GET") {
    const [{ readCurrentCodexCatalog }, { describeAutoReviewModels }] = await Promise.all([
      import("../../codex/catalog/bundled"),
      import("../../codex/catalog/auto-review"),
    ]);
    const rows = describeAutoReviewModels(readCurrentCodexCatalog()?.models, config);
    return jsonResponse({ rows, selectors: rows.map(row => row.slug) });
  }

  if (url.pathname === "/api/auto-review-settings" && req.method === "PUT") {
    let raw: unknown;
    try { raw = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    if (!isPlainRecord(raw)) return jsonResponse({ error: "body must be a JSON object" }, 400);
    const body = raw as { enabled?: unknown; model?: unknown };
    const shapeError = autoReviewOverrideConfigError(body, "body");
    if (shapeError) return jsonResponse({ error: shapeError }, 400);
    await settleConfigRoot(configRoot(), () => {
      const rollback = captureConfigTopLevelRollback(config, ["autoReviewOverride"]);
      try {
        config.autoReviewOverride = { ...config.autoReviewOverride };
        if (typeof body.enabled === "boolean") config.autoReviewOverride.enabled = body.enabled;
        if (typeof body.model === "string") {
          const trimmed = body.model.trim();
          if (trimmed === "") delete config.autoReviewOverride.model;
          else config.autoReviewOverride.model = trimmed;
        }
        (deps.saveConfigPreservingClaudeCode ?? saveConfigPreservingClaudeCode)(config);
      } catch (error) {
        if (!(error instanceof ConfigWritePublishedError)) rollback();
        throw error;
      }
    });
    // The catalog carries the reviewer stamps, so the new selector has to reach it now; the
    // disposition travels in the body like every other catalog-affecting route.
    const catalogRefresh = await convergeCodexCatalog();
    const override = config.autoReviewOverride ?? {};
    return jsonResponse({ ok: true, enabled: override.enabled === true, model: override.model ?? "", catalogRefresh });
  }
  return null;
}

#!/usr/bin/env bun
import "./agy-delegation-env";
import "../lib/process-holder-native";
import { serviceStayOutExitCode } from "../service/windows-wrapper-exit";
import { isSupervisedServiceChild, serviceChildOwnershipDecisionForClassifiedChild } from "../service/service-child-ownership";
import { withoutSupervisorMarkers } from "../lib/supervisor-markers";
import { raiseWindowsProxyPriority } from "../service/windows-process-priority";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { currentServingCommand, deferServiceChildToNewerRuntime, markDelegatedServiceReady, recordServingRuntime } from "../config/serving-runtimes";
import { packageVersion } from "../lib/package-version";
import { codexHomeIsAbsent } from "../codex/codex-home-owner";
import { getCodexHome } from "../codex/paths";
import { admitUpdateRestartChild } from "./update-restart-child";
import { HEALTH_SENTINEL_STANDALONE_ARG, startServiceHealthSentinel } from "../service/health-sentinel-launch";
import { UpdateRestartRequired } from "./update-restart-candidate";
import { restartFromCurrentInstallation } from "./update-restart";
import { releaseStaleServiceOwner, finishUpdateRestartFailure } from "./stale-proxy-takeover";
import { findGuiDist } from "../server/gui-static";
import { inspectGuiBundleFreshness, staleGuiBundleLines } from "../server/gui-freshness";
// Best-effort recovery for runtime execution and spawned children if launched
// from an unlinked/deleted working directory (runs after hoisted ESM module imports).
try {
  process.cwd();
} catch {
  try {
    process.chdir(homedir());
  } catch {
    /* best-effort */
  }
}
import {
  currentExternalCodexModelProvider,
  restoreNativeCodex,
  restoreNativeCodexAsync,
  shouldInjectApiAuthHeader,
} from "../codex/inject";
// Straight from the owning modules rather than the facade: these are teardown-reporting
// helpers, not part of the injection surface, and `inject.ts` sits under a size cap that
// exists to stop it collecting exactly this kind of passthrough.
import { readOcxProviderTableBlock } from "../codex/inject/remove";
import { stripGrokConfig } from "../grok/inject";
import {
  completeUpdateTeardownHandover,
  forgetUpdateTeardownHandover,
} from "../update/teardown-handover";
import {
  describeHistoryJobFailure,
  resolveCodexHistoryJobTarget,
  runCodexHistoryJob,
} from "../codex/history-job";
import { findCrossHomeOwner, markCrossHomeSibling, markLiveHomeSibling } from "./cross-home-owner";
import { clientStartupRefusalMessage, inspectClientRotationRecoveryGate, readClientConnectionState } from "../client/state";
import {
  codexAutoStartEnabled,
  getConfigDir,
  loadConfig,
  saveConfig,
} from "../config";
import {
  isLikelyOcxProcess,
  readPid,
  readPidFileValue,
  readRuntimePort,
  removePid,
  removePidIfValueIs,
  removeRuntimePort,
  removeRuntimePortIfPidIs,
  writePid,
  writeRuntimePort,
} from "../config/process-state";
import { describeTrackedRuntimeTarget } from "../config/tracked-runtime-inspection";
import { collectStatus, detectMissingCodexCatalogPath, hubStatusLines, missingCodexCatalogLines, remoteHubBannerLine, remoteHubStatusLines, runtimeSupervisorLine, statusDeadProxyLines, statusProxyUp, statusUnusedProxyLines } from "./status";
import { stopUninstallProxy } from "./uninstall-stop";
import { captureUninstallEndpointProof, endpointsToProve, respawnWindowRequired, sharedTeardownAuthorized, uninstallServiceRemoval, type UninstallObservation } from "./uninstall-plan";
import { runStatusCommand } from "./status-command";
import { parseStartOptions, StartArgsError } from "./start-args";

import {
  discoverStableProxyForRestart,
  recheckRestartFailedStart, reobserveRestartReplacement,
  restartStartOutcome,
  waitForProxyReplacement,
  runTrayProxyStart,
  type ProxyRestartIo, type ProxyRestartLive,
  type ProxyRestartStartOutcome,
} from "./tray-proxy";
import { duplicateRuntimeMessage, runDesktopAwareProxyRestart } from "./desktop-runtime-guidance";
import { deferSupervisedRestart, reportRestartFailure, type RestartSupervisor } from "./restart-failure";
import { requestBoundSystemRestart } from "./system-restart-client";
import { installCrashGuards } from "../lib/crash-guard";
import { SpendLedgerOwnerError } from "../lib/spend-ledger-owner";
import { redactUrlForLog } from "../lib/redact";
import { dispatchCommand, decideBusyPreferredPort, decideStartExitTeardown, decideStartWithLiveOwner, startupLeftCodexNativeLine } from "./dispatch";
import { probeOwnerPastRestartParent, takeRestartHandoffMarkers } from "./restart-handoff";
import { AuxiliaryListenerBindError, findAvailablePort, isAddrInUse, PortUnavailableError, shouldPersistSelectedPort, waitForPortAvailable } from "../server/ports";
import {
  findLiveProxy,
  probeEndpointLiveness,
  probeHostname,
  probePortOwner,
  START_OWNERSHIP_LIVENESS,
  type LiveProxy,
} from "../server/proxy-liveness";
import { createReadinessGate } from "../server/readiness";
import { isApiAuthRequired } from "../server/auth-cors";
import { runReady, type ReadyArgs } from "./ready";
import { runResolve, type ResolveArgs, type ResolveJson } from "./resolve";
import {
  runApprovedStop,
  type GuardedStopSnapshot,
  type StopApproval,
} from "./stop-approval";
import { handleStopUnlocked, reportRetainedCodexProviderTable } from "./stop-unlocked";
import {
  inspectGuardedTarget,
  stopServiceForUninstall,
  verifyUninstallStopWindow,
  windowsPartAFailureMessage,
  windowsPartAReceiptRecord,
  windowsPartBOwnsPortWait,
} from "./stop-windows-checked";
import { runCli } from "./root";
import {
  isProcessAlive,
  stopProxy,
} from "../lib/process-control";
import { startupDataPlaneToken } from "../lib/service-secrets";
import {
  assertNotAdminToken,
  diagnoseService,
  serviceCommand,
  serviceEnvironmentOwnedHere,
  serviceStartableFromTray,
  serviceStatePaths,
  uninstallServiceDetailed,
} from "../service";
import { completeWindowsServiceStopReceipt } from "../service/cli-windows-stop";
import { acquireOwnershipMutationLease } from "../service/ownership-mutation-lease.mjs";
import { injectSystemEnv, reconcileShellHook, revertSystemEnv, uninstallShellHook } from "../server/system-env";
import { startTokenGuardian } from "../oauth/token-guardian";
import { startHistoryMigrationGuardian } from "../codex/history-migration-guardian";
import { maybeShowStarPrompt } from "./star-prompt";
import { scheduleCatalogPrewarm } from "./catalog-prewarm";
import { maybeShowUpdatePrompt } from "../update/notify";
import {
  bindAndPublishStartOwnership,
  StartOwnershipRollbackUncertainError,
} from "./start-ownership-publication";
import { syncModelsToCodex } from "../codex/sync";
import {
  localClientSkipReason,
  shouldSyncGrokOnStart,
  syncCodexOnStartIfEnabled,
} from "../codex/desired-state";
import {
  honorSiblingMarker,
  markSiblingStart,
  siblingOfLivePort,
  siblingRuntimeField,
  withoutSiblingMarker,
} from "../codex/sibling-start";
import { consumeSiblingHandoff } from "../codex/sibling-handoff";
import {
  reconcileClientStartupBeforeReady,
  syncCodexBeforeCatalogObservation,
  syncClaudeAgentDefsAtProxyStartup,
} from "./claude-agent-startup-sync";
import {
  grokSyncFailureMessage,
  reconcileEnsureDesiredIntegrations,
} from "./ensure-desired-integrations";
import { ENSURE_READY_TIMEOUT_MS, ensureKeepWaiting, waitForLiveProxy } from "./ensure-readiness";
import { productionDesktopColdStartDeps, runDesktopColdStart } from "./ensure-desktop-cold-start";
import { refreshOwnedCatalogIntegrations } from "../integrations/catalog-refresh";
import { loadExportModels } from "../server/management/model-rows";
import { removeOwnedConfigAfterDesktopCleanup } from "./uninstall-client-state";
import { uninstallPrivilegeRefusal } from "../lib/config-ownership";
import { withProcessRuntimeProvenance } from "../lib/bun-runtime";
import { startArgv } from "../lib/self-launch-argv";
import { initializeNodeLauncherContext } from "./launcher-context";
import { preserveConnectedClientRoutingOnExit } from "./stop-restore";
import { stopRestoreWriteGuard } from "./stop-restore-guard";
import { startConnectedClientWithOwnershipFence } from "./client-start-fence";
import { recoverStartJournalAfterOwnerRecheck, recoverStartStateUnderOwnershipLease } from "./start-owner-fence";
import { handledSignalExitCode } from "../lib/handled-signal-exit";
import { createLocalAttestationSecret } from "../lib/local-management-attestation";
import { MEMORY_DRAIN_RESTART_MS, REPLACEMENT_READY_TIMEOUT_MS, RESTART_REOBSERVE_RESERVE_MS } from "../lib/system-restart-contract";
import { startServiceLogging } from "../service/logging";

/**
 * A failed shell-hook reconcile is not cosmetic: a stale hook keeps sourcing
 * `claude-env.sh` from every new interactive shell, pointing at a proxy or a CLI that may no
 * longer exist. `reconcileShellHook` already reports `state: "failed"`, but both call sites
 * discarded it, so the one outcome the user has to act on was the one they never saw.
 */
function reportShellHookFailure(result: { state: "installed" | "absent" | "failed"; reason?: string }): void {
  if (result.state !== "failed") return;
  console.warn(`   Claude shell hook not reconciled${result.reason ? `: ${result.reason}` : ""}`);
  console.warn("   Check ~/.zshrc for the '# opencodex claude-env hook' block.");
}

async function refreshOwnedRaycastCatalog(
  config: ReturnType<typeof loadConfig>,
  port: number,
): Promise<void> {
  try {
    const outcomes = await refreshOwnedCatalogIntegrations({
      models: () => loadExportModels(config),
      config,
      port,
    }, ["raycast"]);
    for (const outcome of outcomes) {
      if (!outcome.ok) {
        console.error(`⚠️  Raycast integration was not refreshed: ${outcome.reason}`);
      }
    }
  } catch (error) {
    console.error(`⚠️  Raycast integration was not refreshed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

if (process.argv[2] === "__foreground-service-advisory") process.exit(await (await import("../service/foreground-advisory-process")).runForegroundAdvisoryEntrypoint());
if (process.argv[2] === "__update-orchestrated-identity") process.exit(await (await import("../update/orchestrated-identity-probe-entry")).runIdentityProbe(process.argv.slice(2)));
if (process.argv[2] === "start" && process.env.OCX_SERVICE) startServiceLogging(join(getConfigDir(), "service.log"));
const updateRestartChild = admitUpdateRestartChild(process.argv.slice(2));
initializeNodeLauncherContext();
// The compiled executable is also the capture-only MCP server's launcher.
// Handle this private entrypoint before CLI preflight or command dispatch.
if (process.argv[2] === "__keyring-load-check") { console.log(JSON.stringify((await import("../lib/keyring-native")).inspectKeyringBinding())); process.exit(0); }
if (process.argv[2] === HEALTH_SENTINEL_STANDALONE_ARG) process.exit(await (await import("../service/health-sentinel-main")).runHealthSentinelProcess());

// The compiled executable also launches the isolated MCP servers.
// Handle these private entrypoints before CLI preflight or command dispatch.
if (process.argv[2] === "__codebuddy-mcp" || process.argv[2] === "__qoder-mcp") {
  if (process.argv[2] === "__codebuddy-mcp") {
    const { runCodeBuddyMcpServer } = await import("../adapters/codebuddy/mcp-server");
    await runCodeBuddyMcpServer(process.argv[3] ?? "");
  } else {
    const { runCodingAgentMcpServer } = await import("../adapters/coding-agent/mcp-server");
    await runCodingAgentMcpServer(process.argv[3] ?? "");
  }
  await new Promise<never>(() => {});
}

// Head: version/help early exits, `ready` pre-parse (exit 64 before any
// preflight), and the bounded Codex-shim auto-restore preflight live in
// src/cli/root.ts (Phase 1 of the CLI deepening). runCli exits for
// version/help and returns the dispatchable head otherwise; the switch below
// owns command dispatch.
const head = await runCli(process.argv.slice(2));
const args = head.args;
const command = head.command;

function parseStartCliOptions(): ReturnType<typeof parseStartOptions> {
  try {
    return parseStartOptions(args.slice(1));
  } catch (error) {
    console.error(error instanceof StartArgsError ? error.message : String(error));
    process.exit(1);
  }
}

async function waitForProxy(timeoutMs = 8_000, keepWaiting?: () => boolean): Promise<LiveProxy | null> {
  // Runtime-state-first with identity: finds the proxy even when it started on a
  // fallback port, and never mistakes a foreign 200 for our proxy.
  return waitForLiveProxy({ find: findLiveProxy, timeoutMs, keepWaiting });
}

class StartCommandExit extends Error {
  constructor(readonly exitCode: number) {
    super(`start command exited with code ${exitCode}`);
    this.name = "StartCommandExit";
  }
}

async function chooseListenPort(
  requestedPort?: number,
  options: { sibling?: boolean } = {},
): Promise<number> {
  const config = loadConfig();
  const preferred = requestedPort ?? config.port ?? 10100;
  const hardPin = requestedPort !== undefined && requestedPort > 0;
  // Only an EXPLICITLY ported listener reserves a port. The companion form (`{enabled:true}`
  // with no port) deliberately shares the public port on 127.0.0.1, so treating it as a
  // reservation — via `effectiveLoopbackListenerPort` — would refuse every start on a
  // one-port hub and hop the public listener onto an ephemeral port (#4236).
  const reservedLoopbackPort = config.unauthenticatedLoopbackListener?.enabled
    ? config.unauthenticatedLoopbackListener.port
    : undefined;
  // Before the reclaim path, not after (#1102). Asking for the port the loopback listener is
  // configured to bind is a configuration mistake, and reclaim would spend up to 60 seconds
  // waiting for a socket to free before reporting "port is busy" — the wrong diagnosis for a
  // collision the config can state outright.
  if (reservedLoopbackPort !== undefined && preferred === reservedLoopbackPort) {
    throw new Error(
      `Port ${preferred} is reserved for unauthenticatedLoopbackListener; choose a different proxy port.`,
    );
  }
  await (await import("./auxiliary-listener-preflight")).assertAuxiliaryListenerPortsAvailable(config);
  // Soft start: brief prefer-retry then ephemeral hop.
  // Explicit `--port` (service wrappers / update restart): wait for the pinned port
  // to free without killing any listener (healthy ocx / foreign). Never hop.
  if (hardPin && preferred > 0) {
    const { reclaimListenPort } = await import("../server/port-reclaim");
    await reclaimListenPort(preferred, config.hostname ?? "127.0.0.1", {
      // Ghost LISTEN rows with a dead PID can outlive the process for a while.
      // SetTcpEntry(DELETE_TCB) needs elevation (often returns 317), so the only
      // reliable non-admin recovery is to wait for the OS to release the TCB.
      timeoutMs: 60_000,
      intervalMs: 100,
      scanIntervalMs: 500,
      killOcxHolders: false,
      dropTcpRows: true,
    });
  }
  try {
    const selected = await findAvailablePort(preferred, config.hostname ?? "127.0.0.1", {
      // After reclaim, keep probing briefly — ghost rows sometimes clear between
      // the reclaim deadline and the final listen. Still never hop off `--port`.
      preferRetryMs: hardPin ? 5_000 : 750,
      preferRetryIntervalMs: 50,
      allowEphemeralFallback: !hardPin,
      // Never hand the public listener the port the loopback listener is configured to
      // bind (#1102). Without this, `--port <loopback port>` binds the public listener
      // first and the loopback bind then fails, rolling back a startup that was only
      // ever a config collision.
      ...(reservedLoopbackPort !== undefined ? { reservedPort: reservedLoopbackPort } : {}),
    });
    if (selected !== preferred) {
      // The hop used to be automatic, and that is how a bare `start` beside a healthy
      // proxy produced a second one (#5004): nothing on this path ever asked who held the
      // preferred port. Ask the holder itself — not this home's pid/runtime bookkeeping,
      // which is exactly what was wrong when the duplicate happened — and give the
      // question a budget that cannot mistake one lost probe for an empty port.
      const holder = preferred > 0 && !hardPin
        ? await probePortOwner(preferred, { hostname: config.hostname }, START_OWNERSHIP_LIVENESS)
        : null;
      const decision = decideBusyPreferredPort({
        preferredPort: preferred,
        selectedPort: selected,
        hardPin,
        holderIsOpencodex: holder !== null,
        ocxService: process.env.OCX_SERVICE,
      });
      if (decision === "service-stay-out") {
        // Signal intentional stay-out to wrappers that support the exit protocol.
        console.log(`Proxy already running (PID ${holder?.pid ?? "unknown"}, port ${preferred}); service wrapper staying out of the way.`);
        throw new StartCommandExit(serviceStayOutExitCode());
      }
      if (decision === "refuse-live-proxy") {
        console.error(duplicateRuntimeMessage(holder?.pid, preferred));
        throw new StartCommandExit(1);
      }
      if (decision === "refuse-unidentified-holder") {
        console.error(`❌ Port ${preferred} is busy and its holder did not identify as opencodex.`);
        console.error("   Starting on another port would leave Codex pointed at a proxy you did not ask for.");
        console.error("   Stop whatever holds that port, or start on a free one with 'ocx start --port <port>'.");
        throw new StartCommandExit(1);
      }
      if (preferred > 0) {
        console.log(`⚠️  Port ${preferred} is busy; starting opencodex on ${selected}.`);
      }
    }
    if (shouldPersistSelectedPort(config.port, selected, preferred, options)) {
      config.port = selected;
      saveConfig(config);
    }
    return selected;
  } catch (err) {
    if (err instanceof PortUnavailableError) {
      console.error(`❌ ${err.message}`);
      console.error("   Stop whatever holds that port, or change config.port, then retry.");
      throw new StartCommandExit(1);
    }
    throw err;
  }
}

async function findProxyOwnerBeforeJournalRecovery(
  options: { probeConfiguredPort?: boolean; deferPidCleanup?: boolean } = {},
): Promise<{ live: LiveProxy | null; pidSnapshot: number | null }> {
  const pidSnapshot = readPidFileValue();
  const hasRuntimeOwner = readRuntimePort() !== null;
  const shouldProbe = pidSnapshot !== null || hasRuntimeOwner || options.probeConfiguredPort === true;
  // A negative answer lets the caller walk past a proxy it was supposed to find and
  // deletes this home's stale pid record. Start and ensure defer that write to the
  // lease-held owner recheck; journal recovery follows cross-home discovery.
  // One 750ms probe is not enough evidence for that (#5004) — a transport
  // failure is indistinguishable from an empty port, and the reported Windows duplicate
  // came from exactly that answer on a proxy the previous command had just found healthy.
  const live = shouldProbe ? await findLiveProxy(START_OWNERSHIP_LIVENESS) : null;
  if (live) return { live, pidSnapshot };

  if (!options.deferPidCleanup) removePidIfValueIs(pidSnapshot);
  return { live: null, pidSnapshot };
}

async function handleStart(options: { block?: boolean } = {}) {
  forgetUpdateTeardownHandover(); // #7423: a recovery start must not pass the marker to its update workers
  updateRestartChild?.check();
  // A supervised service child defers to a foreign recorded owner before doing
  // anything else. 'ocx service start' refuses this activation path already, but
  // the process managers below it — the Windows boot wrapper's restart loop and
  // the launchd/systemd units — spawn 'start' directly, which let an npm service
  // resurrect beside a desktop-owned runtime. The stay-out exit is the wrapper's
  // intentional-stop protocol, so a refusal does not read as a crash to respawn.
  const supervisedServiceChild = isSupervisedServiceChild(process.env);
  const childOwnership = serviceChildOwnershipDecisionForClassifiedChild(supervisedServiceChild);
  if (childOwnership.kind === "stay-out") {
    console.error("❌ " + childOwnership.refusal);
    process.exit(serviceStayOutExitCode());
  }
  // Native (WinSW) service mode has no batch wrapper to read the service token file into
  // the environment, and a FOREGROUND `ocx start` has no wrapper at all — so the app loads
  // the token here, before the server binds, with the same precedence the launchd plist and
  // the systemd unit use when they cat the file into the environment. Without the second
  // source, `ocx start` refused to bind a non-loopback hostname (assertServerAuthConfig)
  // that the installed service on the same machine was serving happily (#4236). The server
  // auth path reads OPENCODEX_API_AUTH_TOKEN from the environment.
  const serviceToken = startupDataPlaneToken(process.env, {
    authRequired: isApiAuthRequired(loadConfig()),
  });
  if (serviceToken) process.env.OPENCODEX_API_AUTH_TOKEN = serviceToken;
  // The service wrapper (and WinSW via OCX_API_TOKEN_FILE) can still export a colliding
  // token that install now refuses to write. Refuse it here too, before bind, so an
  // already-broken file cannot fence /api/* closed at boot (#2696).
  const present = process.env.OPENCODEX_API_AUTH_TOKEN?.trim();
  if (present) assertNotAdminToken(present);
  const startOpts = parseStartCliOptions();
  if (startOpts.socks5 !== undefined || startOpts.socks5Off) {
    const proxyConfig = loadConfig();
    if (startOpts.socks5Off) {
      if (proxyConfig.proxy && !/^socks5h?:\/\//i.test(proxyConfig.proxy.trim())) {
        console.error("Cannot use --socks5-off: config.proxy is not a SOCKS5 URL; it was left unchanged.");
        process.exit(1);
      }
      if (proxyConfig.proxy) {
        delete proxyConfig.proxy;
        saveConfig(proxyConfig);
        console.log("Cleared config.proxy (outbound SOCKS5 proxy off).");
      }
    } else {
      proxyConfig.proxy = startOpts.socks5!;
      saveConfig(proxyConfig);
      console.log(`Outbound SOCKS5: ${redactUrlForLog(startOpts.socks5!)} (saved to config.proxy)`);
    }
  }
  const requestedPort = startOpts.port;
  // Probe the configured port even without state files: a fallback sibling can remove them.
  // Consume a sibling replacement's handoff before probing, even if its owner is momentarily down.
  let siblingStart = honorSiblingMarker(process.env, consumeSiblingHandoff) !== null;
  // A restart replacement waits out its draining parent instead of refusing it, and bounds its handoff log (restart-handoff.ts).
  const restartParent = { restartParentPid: takeRestartHandoffMarkers(process.env), requestedPort, ocxService: process.env.OCX_SERVICE };
  const owner = await probeOwnerPastRestartParent(() => findProxyOwnerBeforeJournalRecovery({ probeConfiguredPort: true, deferPidCleanup: true }), restartParent);
  owner.live = await releaseStaleServiceOwner(owner.live, { ...restartParent, supervised: supervisedServiceChild }); // stale-proxy-takeover.ts
  if (!owner.live) siblingStart = await recoverStartStateUnderOwnershipLease({
    supervised: supervisedServiceChild,
    acquireLease: () => acquireOwnershipMutationLease(serviceStatePaths()),
    decide: () => serviceChildOwnershipDecisionForClassifiedChild(supervisedServiceChild),
    stayOut: refusal => { console.error("❌ " + refusal); process.exit(serviceStayOutExitCode()); },
    recover: () => recoverStartJournalAfterOwnerRecheck(owner, siblingStart),
  });
  if (owner.live) {
    // Rationale and the full decision table live on `decideStartWithLiveOwner`.
    const decision = decideStartWithLiveOwner({
      livePort: owner.live.port,
      livePid: owner.live.pid, ...restartParent,
    });
    if (decision === "service-stay-out") {
      // A live owner is an intentional stay-out, not an unexpected child exit.
      console.log(`Proxy already running (PID ${owner.live.pid ?? owner.pidSnapshot ?? "unknown"}, port ${owner.live.port}); service wrapper staying out of the way.`);
      process.exit(serviceStayOutExitCode());
    }
    if (decision === "refuse" || decision === "await-parent") {
      console.error(duplicateRuntimeMessage(owner.live.pid ?? owner.pidSnapshot, owner.live.port));
      process.exit(1);
    }
    // Sibling path. The new instance takes over this home's ocx.pid / runtime-port.json while
    // it runs, and nothing else: Codex, Grok, Claude and the system env keep pointing at the
    // live proxy for this process's whole lifetime, its exit and `ocx stop` included, so the
    // mark goes down before any client write (`src/codex/sibling-start.ts`). Nor may it persist
    // its port into config.port: the configured-port proxy still owns this home, and a later
    // `ocx service` reads config.port to bake the service (a probe on 10198 pinned it there).
    siblingStart = true;
    markSiblingStart(owner.live.port);
    console.warn(
      `Proxy already running on port ${owner.live.port}; requested a second instance on port ${requestedPort}. `
      + `Startup continues only for an independent OPENCODEX_HOME; one state directory has one spend-ledger writer.`,
    );
  }

  updateRestartChild?.check();
  const clientState = readClientConnectionState();
  if (clientState.kind === "invalid" || clientState.kind === "mismatched") {
    throw new Error(`client startup refused: ${clientState.reason}`);
  }
  const rotationGate = inspectClientRotationRecoveryGate(clientState);
  if (clientState.kind === "connected") {
    if (rotationGate.kind === "recovery-required" || rotationGate.kind === "unsafe") {
      throw new Error(clientStartupRefusalMessage(rotationGate.reason));
    }
    await startConnectedClientWithOwnershipFence({ connection: clientState.value, siblingStart, supervisedServiceChild, requestedPort, block: options.block });
    return;
  }

  // Managed service children may defer before binding (serving-runtimes.ts).
  const deferredExit = await deferServiceChildToNewerRuntime({ sibling: siblingStart, env: process.env, selfVersion: packageVersion(), selfCommand: currentServingCommand(), port: requestedPort });
  if (deferredExit !== null) process.exit(deferredExit);

  // Interactive-only update prompt. Must run BEFORE we bind a port / write a
  // PID: choosing "Update now" installs globally and exits, so we never want a
  // live daemon holding resources while it overwrites its own binary. Never from a
  // sibling: replacing the global package makes the live proxy drain and restart.
  if (!siblingStart) await maybeShowUpdatePrompt();
  const { readClientStopProcessStart } = await import("../client/stop-teardown-owner");

  type StartServerModule = typeof import("../server");
  type BoundStart = {
    server: ReturnType<StartServerModule["startServer"]>;
    serverModule: StartServerModule;
    port: number;
    readinessGate: ReturnType<typeof createReadinessGate>;
    localAttestationSecret: string;
    config: ReturnType<typeof loadConfig>;
  };
  let boundStart: BoundStart;
  try {
    boundStart = await bindAndPublishStartOwnership({
      acquireLease: () => acquireOwnershipMutationLease(serviceStatePaths()),
      bind: async () => {
        const leasedChildOwnership = serviceChildOwnershipDecisionForClassifiedChild(supervisedServiceChild);
        if (leasedChildOwnership.kind === "stay-out") {
          console.error("❌ " + leasedChildOwnership.refusal);
          throw new StartCommandExit(serviceStayOutExitCode());
        }
        // Recovery rechecked liveness under its lease. This fence owns the bind decision: an
        // updater may have stopped the old runtime and acquired this lease for replacement.
        const fencedLive = await findLiveProxy(START_OWNERSHIP_LIVENESS);
        if (fencedLive) {
          const decision = decideStartWithLiveOwner({
            livePort: fencedLive.port,
            livePid: fencedLive.pid, restartParentPid: restartParent.restartParentPid,
            requestedPort,
            ocxService: process.env.OCX_SERVICE,
          });
          if (decision === "service-stay-out") {
            console.log(`Proxy already running (PID ${fencedLive.pid ?? "unknown"}, port ${fencedLive.port}); service wrapper staying out of the way.`);
            throw new StartCommandExit(serviceStayOutExitCode());
          }
          if (decision === "refuse" || decision === "await-parent") {
            console.error(`⚠️  Proxy appeared before bind (PID ${fencedLive.pid ?? "unknown"}, port ${fencedLive.port}). Use 'ocx stop' first.`);
            throw new StartCommandExit(1);
          }
          siblingStart = true;
          markSiblingStart(fencedLive.port);
        }
        if (!fencedLive && !siblingStart) siblingStart = await markCrossHomeSibling();

        // Port selection is check-then-bind. The lease prevents every cooperating start or
        // updater from turning that check into a different ownership decision.
        let port = await chooseListenPort(requestedPort, { sibling: siblingStart });
        raiseWindowsProxyPriority();
        const serverModule = await import("../server");
        const readinessGate = createReadinessGate();
        const localAttestationSecret = createLocalAttestationSecret();
        const config = loadConfig();
        await (await import("../plugins/loader")).loadAndReportOcxPlugins();
        let server: ReturnType<typeof serverModule.startServer>;
        for (let attempt = 0; ; attempt++) {
          try {
            if (updateRestartChild && siblingStart) throw new Error("update_restart_sibling_refused");
            updateRestartChild?.check(port, loadConfig().hostname ?? "");
            server = serverModule.startServer(port, { localAttestationSecret, readinessGate });
            if (updateRestartChild) {
              try { updateRestartChild.check(port, server.hostname); }
              catch (error) {
                try { await server.stop(true); }
                catch (rollback) { throw new StartOwnershipRollbackUncertainError([error, rollback]); }
                throw error;
              }
            }
            break;
          } catch (err) {
            try { await serverModule.waitForFailedStartRollback(err); }
            catch (rollbackError) {
              throw new StartOwnershipRollbackUncertainError([err, rollbackError]);
            }
            if (err instanceof SpendLedgerOwnerError) {
              console.error(`❌ ${err.message}`);
              throw new StartCommandExit(1);
            }
            if (err instanceof AuxiliaryListenerBindError || !isAddrInUse(err) || attempt >= 2) throw err;
            if (requestedPort !== undefined) {
              console.log(`⚠️  Port ${port} was taken while starting; waiting to retry the same port...`);
              const hostname = config.hostname ?? "127.0.0.1";
              const freed = await waitForPortAvailable(port, hostname, { timeoutMs: 3_000, intervalMs: 50 });
              if (!freed) {
                console.error(`❌ Port ${port} stayed busy; refusing to hop to an ephemeral port.`);
                throw new StartCommandExit(1);
              }
              continue;
            }
            console.log(`⚠️  Port ${port} was taken while starting; picking another...`);
            port = await chooseListenPort(requestedPort, { sibling: siblingStart });
          }
        }
        return { server, serverModule, port, readinessGate, localAttestationSecret, config };
      },
      writePid: () => { updateRestartChild?.check(); writePid(process.pid); },
      writeRuntime: bound => { updateRestartChild?.check(bound.port, bound.config.hostname ?? ""); writeRuntimePort({
        pid: process.pid,
        port: bound.port,
        hostname: bound.server.hostname,
        attestationSecret: bound.localAttestationSecret,
        startTime: readClientStopProcessStart(process.pid),
        command: currentServingCommand(),
        ...siblingRuntimeField(),
      }); updateRestartChild?.complete(); },
      stopBound: bound => bound.server.stop(true),
      removeRuntime: () => removeRuntimePortIfPidIs(process.pid),
      removePid: () => removePidIfValueIs(process.pid),
    });
  } catch (error) {
    if (error instanceof StartCommandExit) { process.exitCode = error.exitCode; return; }
    throw error;
  }

  const { server, serverModule, port, readinessGate, config } = boundStart;
  const { drainAndShutdown, isRecyclingForExit, noteExplicitShutdownRequested } = serverModule;
  markDelegatedServiceReady();
  // Register the relaunch command the service-child deferral consults on a later takeover.
  recordServingRuntime({ command: currentServingCommand(), version: packageVersion(), servedAt: new Date().toISOString() });
  // Records are visible now; background work may observe this runtime without a gap.
  scheduleCatalogPrewarm();
  installCrashGuards();
  let healthSentinel: ReturnType<typeof startServiceHealthSentinel> = null; // opt-in #6671, started once ready
  // No pre-emptive snapshot here. `injectCodexConfig` journals the exact bytes it
  // is about to transform; snapshotting earlier only captured a baseline that could
  // already be stale by the time injection ran (#477).

  // Background proactive token refresh. No-op unless config.tokenGuardian.enabled; timer is unref'd
  // so it never keeps the process alive on its own. Stopped in syncCleanup so no refresh fires mid-drain.
  const guardian = startTokenGuardian();
  // Design B upgrade path: keep retrying the one-time opencodex→openai history migration in the
  // background — the first `ocx start` after an update usually races the Codex app's DB lock.
  // Loopback-only (legacy mode still forward-tags) and respects syncResumeHistory opt-out.
  let historyGuardian: ReturnType<typeof startHistoryMigrationGuardian> | undefined;
  let routingHealer: { stop(): void } | undefined; // routing-healer.ts; stopped first in syncCleanup
  let catalogHealer: { stop(): void } | undefined;

  let stopForegroundAdvisory: ((sync?: boolean) => void) | undefined;
  let cleaned = false;
  let cleanupSucceeded = true;
  const syncCleanup = () => {
    if (cleaned) return cleanupSucceeded;
    cleaned = true;
    stopForegroundAdvisory?.(true);
    try { catalogHealer?.stop(); } catch { /* best-effort */ }
    try { routingHealer?.stop(); } catch { /* best-effort */ }
    try { guardian.stop(); } catch { /* best-effort */ }
    try { historyGuardian?.stop(); } catch { /* best-effort */ }
    try { healthSentinel?.stop(); } catch { /* best-effort */ }
    // Dashboard drain-and-restart (#563) must not tear down injection: the replacement
    // process expects Codex/Grok/env fences to still be in place. A sibling owns none of them.
    const teardown = preserveConnectedClientRoutingOnExit(decideStartExitTeardown({ sibling: siblingStart, recycling: isRecyclingForExit(), ocxService: process.env.OCX_SERVICE }));
    const restoreGuard = stopRestoreWriteGuard();
    if (teardown.revertSystemEnv) {
      try { revertSystemEnv(); } catch { /* best-effort */ }
    }
    removePid(process.pid);
    removeRuntimePort(process.pid);
    if (teardown.restoreNativeCodex) {
      try {
        if (!codexHomeIsAbsent(getCodexHome())) {
          const restored = restoreNativeCodex({ withWriteGuard: restoreGuard.run });
          if (!restored.success) {
            cleanupSucceeded = false;
            console.error(`⚠️  Native Codex restore failed during shutdown: ${restored.message}`);
          }
        }
      } catch (error) {
        if (restoreGuard.boundary() !== "hub-owned") {
          cleanupSucceeded = false;
          console.error(`⚠️  Native Codex restore failed during shutdown: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    // Same ownership rule as `ocx stop`: if the installed service belongs to another home, the
    // Grok fence is shared state we must not remove — that service keeps running and would be
    // left pointing nowhere. This guard also covers signal-driven exits, which is the path that
    // would otherwise bypass handleStop's gate entirely.
    if (teardown.stripGrokConfig && serviceEnvironmentOwnedHere()) {
      try { restoreGuard.run(() => stripGrokConfig()); }
      catch { if (restoreGuard.boundary() !== "hub-owned") cleanupSucceeded = false; }
    }
    return cleanupSucceeded;
  };

  let shuttingDown = false;
  let shutdownStartedAt = 0;
  // Terminal Ctrl-C delivers SIGINT to the whole foreground group AND the launcher
  // forwards its own — two signals land within milliseconds. Treat a duplicate inside
  // this window as the same Ctrl-C (one graceful drain); a deliberate later press
  // escalates to an immediate force-exit ("gradual kill").
  const FORCE_AFTER_MS = 500;
  const shutdown = (signal?: NodeJS.Signals) => {
    const now = Date.now();
    if (shuttingDown) {
      if (now - shutdownStartedAt < FORCE_AFTER_MS) return; // near-simultaneous duplicate — ignore
      console.log("\n⏹  Force shutdown (second signal).");
      try { syncCleanup(); } catch { /* best-effort */ }
      process.exit(130);
    }
    shuttingDown = true; stopForegroundAdvisory?.();
    shutdownStartedAt = now;
    noteExplicitShutdownRequested(); // an automatic package restart must not hand off after this
    console.log("\n🛑 Shutting down opencodex proxy...");
    void (async () => {
      let shutdownSucceeded = false;
      try {
        shutdownSucceeded = await drainAndShutdown(server, config.shutdownTimeoutMs ?? 5000, () => { syncCleanup(); return undefined; });
      } finally {
        const restored = syncCleanup(); // idempotent (cleaned-guard); also re-run by process.on("exit")
        process.exit(restored && shutdownSucceeded ? handledSignalExitCode(signal) : 1);
      }
    })();
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  // The launcher (bin/ocx.mjs) forwards SIGHUP too (e.g. terminal close); handle it
  // gracefully here so it drains + cleans up instead of a default immediate kill.
  process.on("SIGHUP", shutdown);
  process.on("exit", syncCleanup);

  // System-wide env injection AFTER signal handlers are registered (crash safety:
  // syncCleanup reverts even if injection itself or subsequent startup steps fail).
  const systemEnv = await injectSystemEnv(port, config).catch(() => ({ injected: false }));
  // The hook is useful only for an installed Claude Code CLI. Reconcile instead of
  // appending unconditionally so stale OpenCodex-owned hooks are removed as well. A sibling
  // skips it: reconciling to "not injected" would uninstall the live owner's ~/.zshrc hook.
  if (!siblingStart) reportShellHookFailure(reconcileShellHook(systemEnv.injected));
  await maybeShowStarPrompt(); // once-only Yes/No GitHub-star prompt on first interactive start
  // Codex sync owns the ready/failed verdict, but its successful transition is
  // deferred until the best-effort Claude roster and Desktop registry settle. This
  // keeps /readyz closed across startup initialization without making an optional
  // Claude integration failure prevent the proxy from starting.
  const catalogHealerModule = siblingStart ? null : await import("../codex/catalog-self-heal");
  const startupSync = await reconcileClientStartupBeforeReady(
    readinessGate,
    gate => syncCodexBeforeCatalogObservation(gate,
      forwarding => syncCodexOnStartIfEnabled(port, config, undefined, forwarding),
      () => {
        if (catalogHealerModule && !siblingStart && !cleaned) catalogHealer = catalogHealerModule.startCodexCatalogSelfHeal({ port });
      }),
    () => systemEnv.injected
      ? Promise.resolve(null)
      : syncClaudeAgentDefsAtProxyStartup(config, port),
    async () => {
      // Shared with the Claude Code CLI picker, which awaits this same build (desktop-3p-startup.ts).
      const { initDesktop3pRegistry } = await import("../claude/desktop-3p-startup");
      await initDesktop3pRegistry(config);
    },
  );
  if (!startupSync.ran) console.log(startupLeftCodexNativeLine(localClientSkipReason(config), server.port ?? port));
  // #7423: routing an update kept in place for this proxy is ours once the startup sync published.
  if (!siblingStart && startupSync.published) completeUpdateTeardownHandover(pid => isProcessAlive(pid) && isLikelyOcxProcess(pid));
  await refreshOwnedRaycastCatalog(config, port);
  if (!cleaned && !shuttingDown) healthSentinel = startServiceHealthSentinel(config); // after startup reconciliation; never mid-boot or mid-drain
  // #1046: one warning per startup, after BOTH writes. The server's cache
  // invalidation happens first and the catalog sync second, so the mtime is only
  // final here — and neither write site warns on its own, or a boot that hits
  // both would warn twice.
  const { consumeStartupCacheInvalidationWrite } = await import("../server");
  if (consumeStartupCacheInvalidationWrite() || startupSync.catalogWritten || startupSync.cacheSynced) {
    const { warnIfStaleCodexAppServersAfterStartupWrite } = await import("../codex/app-server-processes");
    warnIfStaleCodexAppServersAfterStartupWrite({ log: console });
  }
  if (!siblingStart && !currentExternalCodexModelProvider() && !shouldInjectApiAuthHeader(config) && config.syncResumeHistory !== false) {
    historyGuardian = startHistoryMigrationGuardian();
  }
  const routingHealerModule = siblingStart ? null : await import("../codex/routing-healer");
  if (routingHealerModule && !cleaned) routingHealer = routingHealerModule.startCodexRoutingHealer({ port, config }); // `cleaned` read once the import settled
  // Grok Build auto-registration: additive fenced block in ~/.grok/config.toml so an installed
  // grok CLI can pick opencodex-routed models without manual config. No-op when ~/.grok is
  // absent or the bind is non-loopback; removed again by stop/eject/uninstall/shutdown.
  // Deliberately a SIBLING of the Desktop-3P block above: nesting it there meant a catalog
  // failure skipped the fence entirely, even though syncGrokConfig handles that case itself.
  //
  // Gated on the persisted switch: without this, turning Grok off lasted exactly
  // one restart, because the toggle removed the fence and start wrote it back.
  if (shouldSyncGrokOnStart(config)) try {
    const { syncGrokConfig } = await import("../grok/sync");
    const r = await syncGrokConfig(port, config, {
      ...(config.hostname ? { hostname: config.hostname } : {}),
      admit: () => !shuttingDown && !cleaned && shouldSyncGrokOnStart(loadConfig()),
    });
    if (r.changed) console.log("   + Grok Build config updated (~/.grok/config.toml)");
    else if (!r.ok) console.error(`⚠️  ${r.message}`);
  } catch (err) {
    // Best-effort: grok integration must never block startup. But swallowing the error
    // silently is how a stale fence survives unnoticed — ~/.grok/config.toml keeps
    // pointing at whatever port the LAST successful sync wrote, and if that listener is
    // gone every grok turn retries against a refused connection with nothing in our log
    // to explain it. Name the failure and the one command that repairs it.
    console.error(`⚠️  ${grokSyncFailureMessage(err)}`);
  }
  console.log("Client startup work complete.");
  stopForegroundAdvisory = (await import("../service/foreground-advisory-process")).maybeStartForegroundAdvisory({ cleaned, shuttingDown, siblingStart, ownerLive: Boolean(owner.live), supervisedServiceChild, restartParentPid: restartParent.restartParentPid, stderrIsTTY: process.stderr?.isTTY }, line => console.warn(line));
  if (options.block ?? true) {
    setInterval(() => {}, 60_000);
    await new Promise<void>(() => {});
  }
}

function detachedStartEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = withoutSupervisorMarkers(withoutSiblingMarker(process.env));
  // Detached ensure/tray children own routing and restore it on exit. Drop OCX_SERVICE
  // and the supervisor markers together so only the service wrapper claims supervision.
  delete env.OCX_SERVICE;
  return withProcessRuntimeProvenance(env);
}

async function handleEnsure(options: { existingIsSuccess?: boolean; forceStart?: boolean; onSpawn?: (child: ReturnType<typeof spawn>) => void } = {}): Promise<boolean> {
  const owner = await findProxyOwnerBeforeJournalRecovery({ probeConfiguredPort: true, deferPidCleanup: true });
  if (!owner.live) await recoverStartStateUnderOwnershipLease({
    supervised: false,
    acquireLease: () => acquireOwnershipMutationLease(serviceStatePaths()),
    decide: () => ({ kind: "proceed" }),
    stayOut: () => { throw new Error("ordinary ensure has no service stay-out decision"); },
    recover: () => recoverStartJournalAfterOwnerRecheck(owner),
  });
  // A later ensure can find this home's sibling alive; the other port still owns shared clients.
  if (owner.live) await markLiveHomeSibling(owner.live);
  const config = loadConfig();
  if (!options.forceStart && !codexAutoStartEnabled(config)) {
    console.log("Codex autostart is disabled.");
    return false;
  }
  let live = owner.live;
  if (!live) {
    // OpenCodex Desktop owns or runs this proxy: wait for it or start it, never a competing CLI proxy (#6971).
    const desktopStart = await runDesktopColdStart(productionDesktopColdStartDeps(timeoutMs => waitForProxy(timeoutMs)));
    if (desktopStart.kind === "failed") { console.error(`❌ ${desktopStart.message}`); process.exitCode = 1; return false; }
    // Also for restart: the proxy was absent and Desktop started it, so the live tail below applies.
    if (desktopStart.kind === "live") live = desktopStart.live;
  }
  if (live) {
    if (options.existingIsSuccess === false && live === owner.live) {
      console.error("Proxy appeared while restart was confirming absence; no start was attempted.");
      return false;
    }
      const synced = await syncModelsToCodex(live.port).catch(e => {
        console.error(`⚠️  Model sync skipped: ${e instanceof Error ? e.message : String(e)}`);
        return null;
      });
      if (synced?.status === "skipped") {
        console.log(startupLeftCodexNativeLine(synced.skippedReason ?? "desired_disabled"));
      }
      // Do not refresh Raycast from saved config here: live bind/admission and
      // secondary-listener settings may differ. Explicit sync or server startup
      // owns catalog refresh; ensure must not overwrite a working destination.
      // Ensure env file exists for already-running proxy (may have been deleted or pre-dates this feature).
      const systemEnv = await injectSystemEnv(live.port, config).catch(() => ({ injected: false }));
      if (siblingOfLivePort() === null) reportShellHookFailure(reconcileShellHook(systemEnv.injected));
      if (!systemEnv.injected) await syncClaudeAgentDefsAtProxyStartup(config, live.port);
      // Refresh the Grok Build fence too (same contract as start). Keep the observed
      // bind scope for admission and its responding address for the destination.
      // The reconciler re-reads immediately before each client-file mutation;
      // config.hostname may have drifted from the running proxy's bind scope.
      if (siblingOfLivePort() === null) await reconcileEnsureDesiredIntegrations(
        live.port,
        { kind: "live", hostname: live.hostname, probeHostname: live.probeHostname },
      );
      console.log(`✅ Proxy running on port ${live.port}`);
      return true;
    }

  const pinPort = config.port ?? 10100;
  const child = spawn(process.execPath, startArgv(pinPort > 0 ? pinPort : undefined), {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: detachedStartEnvironment(),
  });
  options.onSpawn?.(child);
  const spawnedAt = Date.now();
  let childExited = false;
  child.once("exit", () => { childExited = true; });
  child.unref();

  // A cold start can outlast 8 s on a busy Windows host; see ensure-readiness.ts.
  const port = (await waitForProxy(ENSURE_READY_TIMEOUT_MS, ensureKeepWaiting(spawnedAt, () => childExited)))?.port;
  if (!port) {
    console.error("❌ Proxy did not become healthy after starting.");
    process.exitCode = 1;
    return false;
  }
  // Deterministic fence guarantee when the durable switch is ON: the spawned child
  // injects late in its own startup, but this parent returns as soon as /healthz
  // responds — align here too so `ocx ensure` never returns with a stale ON/OFF mismatch.
  // Persisted state is loaded inside each mutation after waitForProxy, so a
  // toggle while the child starts wins over the pre-spawn snapshot.
  if (siblingOfLivePort() === null) await reconcileEnsureDesiredIntegrations(port, { kind: "spawned" });
  // Always sync the LIVE port: after a fallback-port start, config.port still names the
  // busy preferred port — syncing that would point Codex at a dead listener.
  const synced = await syncModelsToCodex(port).catch(e => {
    console.error(`⚠️  Model sync skipped: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  });
  if (synced?.status === "skipped") {
    console.log(startupLeftCodexNativeLine(synced.skippedReason ?? "desired_disabled"));
  }
  // The child performs Raycast refresh with its actual startup config. The
  // parent's pre-spawn snapshot is not authoritative for a client-file write.
  // The child opens /healthz before its best-effort roster reconcile. Await the same idempotent
  // operation in the parent so `ocx ensure` cannot report success while stale ocx-*.md files are
  // still observable. Always use the live port, including fallback-port starts.
  await syncClaudeAgentDefsAtProxyStartup(config, port);
  console.log(`✅ Proxy running on port ${port}`);
  return true;
}

/** Fixed tray action: start the proxy without depending on codexAutoStart. */
async function handleTrayProxyStart(existingIsSuccess = true): Promise<boolean> {
  const ok = await runTrayProxyStart({
    findLive: findLiveProxy,
    existingIsSuccess,
    diagnoseService: () => {
      const service = diagnoseService();
      return { installed: service.installed, startable: serviceStartableFromTray(service), summary: service.summary };
    },
    startService: () => serviceCommand("start"),
    startDirect: () => {
      const config = loadConfig();
      const port = (config.port ?? 10100) > 0 ? (config.port ?? 10100) : 10100;
      const child = spawn(process.execPath, startArgv(port), {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        env: detachedStartEnvironment(),
      });
      child.unref();
    },
    // serviceCommand("start") already spends up to 20s confirming the supervised child. Slow Windows hosts
    // can still be publishing native-main state after that first window, so keep one shared follow-up
    // budget instead of returning a false failure while Task Scheduler is still starting the approved child.
    waitForProxy: () => waitForProxy(40_000),
    info: message => console.log(message),
    error: message => console.error(message),
  });
  // serviceCommand("start") can set exitCode=1 after its own 20s probe, while the coordinator's bounded
  // follow-up observes the same service become live. The final observed state owns this command result.
  process.exitCode = ok ? 0 : 1;
  return ok;
}

const PROXY_RESTART_OBSERVE_MS = MEMORY_DRAIN_RESTART_MS + REPLACEMENT_READY_TIMEOUT_MS + 15_000;
/** Reserve confirmation time within the shared restart deadline. */
async function handleProxyRestart(
  startWhenStopped: (recoveringLiveRestart: boolean) => Promise<ProxyRestartStartOutcome>, onSupervised?: (supervisor: RestartSupervisor) => void, bindIo: (io: ProxyRestartIo, deadlineAt: number) => ProxyRestartIo = io => io,
): Promise<boolean> {
  const deadlineAt = Date.now() + PROXY_RESTART_OBSERVE_MS;
  const result = await runDesktopAwareProxyRestart({ ...bindIo({
    findLive: () => discoverStableProxyForRestart({
      findLive: () => findLiveProxy({ deadlineAt, attempts: 2, acceptPackageTreeFenced: true }),
      expired: () => Date.now() >= deadlineAt,
    }),
    startWhenStopped,
    requestInPlaceRestart: previous => requestBoundSystemRestart(previous, deadlineAt),
    waitForReplacement: previous => waitForProxyReplacement(previous, deadlineAt - RESTART_REOBSERVE_RESERVE_MS, end => findLiveProxy({ deadlineAt: end })),
    reobserveAfterReplacement: previous => reobserveRestartReplacement(previous, deadlineAt, end =>
      discoverStableProxyForRestart({
        findLive: () => findLiveProxy({ deadlineAt: end, attempts: 2, acceptPackageTreeFenced: true }),
        waitBetweenChecks: () => Bun.sleep(250),
        expired: () => Date.now() >= end,
      })),
    recheckAfterFailedStart: () => recheckRestartFailedStart(end => discoverStableProxyForRestart({
      findLive: () => findLiveProxy({ deadlineAt: end, attempts: 2, acceptPackageTreeFenced: true }), expired: () => Date.now() >= end,
    })),
  }, deadlineAt) });
  if (!result.ok && result.phase === "request" && result.error instanceof UpdateRestartRequired) {
    const candidate = result.error.candidate();
    console.log(`🔄 Running proxy ${candidate.target.version} is older than this CLI (${candidate.cliVersion}); restarting it from the current installation...`);
    const update = await restartFromCurrentInstallation(candidate, deadlineAt, detachedStartEnvironment());
    if (update.ok) console.log(`✅ Proxy updated to ${update.live.version} (PID ${update.live.pid}).`);
    else return await finishUpdateRestartFailure(update, () => serviceCommand("restart"));
    process.exitCode = update.ok ? 0 : 1;
    return update.ok;
  }
  if (onSupervised && deferSupervisedRestart(result, onSupervised)) return false;
  if (!result.ok) reportRestartFailure(result);
  process.exitCode = result.ok ? 0 : 1;
  return result.ok;
}
async function handleTrayProxyRestart(): Promise<void> {
  // A service start has no child handle here; its failed result is ambiguous.
  await handleProxyRestart(async () => (await handleTrayProxyStart(false))
    ? { status: "started" }
    : { status: "failed", launch: "unknown" });
}
async function handleRestartStartWhenStopped(recoveringLiveRestart = false): Promise<ProxyRestartStartOutcome> {
  if (!recoveringLiveRestart && !codexAutoStartEnabled(loadConfig())) {
    console.log("Codex autostart is disabled; no proxy was started.");
    return { status: "skipped" };
  }
  let child: ReturnType<typeof spawn> | null = null;
  try {
    const started = await handleEnsure({ existingIsSuccess: false, forceStart: recoveringLiveRestart, onSpawn: spawned => { child = spawned; } });
    return restartStartOutcome(started, child);
  } catch (error) {
    return restartStartOutcome(false, child, error);
  }
}
async function handleStop(approval?: StopApproval) {
  const lease = acquireOwnershipMutationLease(serviceStatePaths());
  let finishConnectedStop: (() => Promise<void>) | undefined;
  const stop = (snapshot?: GuardedStopSnapshot) => handleStopUnlocked(snapshot, finish => { finishConnectedStop = finish; });
  try {
    if (!approval) return await stop();
    return await runApprovedStop(
      approval,
      async () => {
        const lines: string[] = [];
        const code = await runResolve({ json: true }, {
          stdout: { log: line => { lines.push(line); } },
          stderr: { error: () => {} },
        });
        if (code !== 0 || lines.length !== 1) return null;
        try { return JSON.parse(lines[0]!) as ResolveJson; }
        catch { return null; }
      },
      describeTrackedRuntimeTarget,
      () => inspectGuardedTarget(approval.pid, approval.port),
      stop,
    );
  }
  finally { try { await finishConnectedStop?.(); } finally { lease.release(); } }
}

async function handleUninstall() {
  // Before every teardown step: an elevated run must not act on a home another account can change.
  const privilegeRefusal = uninstallPrivilegeRefusal(getConfigDir());
  if (privilegeRefusal) { console.error(`❌ ${privilegeRefusal}`); process.exit(1); }
  /** Definitive "nothing is answering" on every endpoint this home could serve, captured before the stop. */
  const proxyEndpointProvenDown = captureUninstallEndpointProof(() => endpointsToProve(readRuntimePort(), loadConfig()), probeEndpointLiveness);
  const failures: string[] = [];

  const runStep = async (label: string, step: () => void | boolean | Promise<void | boolean>) => {
    try {
      const changed = await step();
      if (changed === false) console.log(`- ${label}: not installed`);
      else console.log(`✅ ${label}`);
    } catch (err) {
      failures.push(label);
      console.error(`⚠️  ${label} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  // Consume the DETAILED outcome. The boolean helper returns false for "not installed",
  // "refused to stop" and "state could not be read" alike, so this step used to print
  // "not installed" for a manager that might still be running and then tear down shared
  // config underneath it (#3008).
  // The authorization rule lives in `uninstall-plan` so it can be exercised for every
  // failure permutation by calling it, rather than by reading this function's source.
  const observed: UninstallObservation = {
    serviceStop: null,
    proxyProvenDown: false,
    serviceRemoval: null,
    respawnWindowVerified: false,
  };
  // The receipt an uninstall's Windows proxy stop claimed; discharged only after Part B
  // and the shared restore succeeded, kept for recovery otherwise (#7771, #3008).
  let uninstallStopNonce: string | undefined;
  await runStep("service stopped", async () => {
    const outcome = await stopServiceForUninstall();
    observed.serviceStop = outcome;
    if (outcome === "absent") return false;
    if (outcome === "failed") {
      throw new Error(windowsPartAFailureMessage() ?? "the installed service manager did not stop; it may respawn the proxy");
    }
    if (outcome === "state-unknown") {
      throw new Error(windowsPartAFailureMessage() ?? "the service state could not be verified. Check 'ocx service status' for details");
    }
    return true;
  });

  await runStep("proxy stopped", async () => {
    // #7771 / #3008: on Windows this claims the teardown receipt before the child stop and
    // forbids the forced fallback when Part A did not prove the manager stopped, so shared
    // client config is never restored under a wrapper that can relaunch the proxy.
    const result = await stopUninstallProxy({
      platform: process.platform,
      serviceStop: observed.serviceStop,
      readPid,
      findLiveProxy,
      endpointProvenDown: proxyEndpointProvenDown,
      partARecord: windowsPartAReceiptRecord,
      stop: (target, io) => stopProxy(target, io),
      removeTracked: pid => {
        removePid(pid);
        removeRuntimePort(pid);
      },
      portWaitOwned: windowsPartBOwnsPortWait,
    });
    uninstallStopNonce = result.nonce;
    observed.proxyProvenDown = result.provenDown;
    return result.changed;
  });

  await runStep("service removed", () => {
    // Windows only: a Part A that failed (or could not read the state, or left a wrapper
    // that can still respawn) leaves a manager this uninstall cannot account for. Deleting
    // its registration would remove the evidence without stopping the wrapper, and
    // `ocx service uninstall` refuses in the same states. The failure stays recorded so the
    // shared teardown below stays blocked.
    const outcome = uninstallServiceRemoval(observed, uninstallServiceDetailed);
    observed.serviceRemoval = outcome;
    // "absent" and "removed" are both fine; a failure is not, and it used to look like
    // absence on darwin and linux.
    if (outcome === "failed") throw new Error("the installed service could not be removed");
    return outcome === "removed";
  });

  // Only Task Scheduler can respawn through a surviving wrapper, and removing the
  // registration does not prove the running one died. Poll the same window `ocx stop` does
  // before shared config is allowed down (#764, #3008).
  if (respawnWindowRequired(observed)) {
    await runStep("respawn window verified", async () => {
      await verifyUninstallStopWindow(); // Windows: Part B (#7771); otherwise the legacy re-poll.
      // A null from that poll is not proof either: its identity probe returns null on a
      // timeout, so a respawned-but-unresponsive proxy looks the same as none. Require the
      // tri-state probe to say dead on every candidate before calling the window verified.
      if (!await proxyEndpointProvenDown()) {
        throw new Error("no survivor answered after the service was removed, but the endpoint could not be confirmed down either; confirm nothing is serving, then rerun");
      }
      observed.respawnWindowVerified = true;
      return true;
    });
  }

  if (process.platform === "win32") {
    await runStep("Windows tray removed", async () => {
      const { getWindowsTrayStatus, uninstallWindowsTray } = await import("../tray/windows");
      const tray = getWindowsTrayStatus();
      if (!tray.installed && !tray.stale && !tray.running) return false;
      uninstallWindowsTray();
    });
  }

  // Shared client config comes down only once nothing that could still be serving is
  // unaccounted for. Restoring it under a live, still-managed proxy leaves both pointing
  // at each other — the same failure `ocx stop` refuses (#3008).
  if (sharedTeardownAuthorized(observed)) {
    await runStep("native Codex restored", async () => {
      const r = await restoreNativeCodexAsync();
      if (!r.success) throw new Error(r.message);
      if (r.retainedCodexProviderTable) {
        reportRetainedCodexProviderTable(r.retainedCodexProviderTable);
      }
    });

    await runStep("Grok Build config restored", () => {
      const r = stripGrokConfig();
      if (!r.ok) throw new Error(r.message);
      return r.changed;
    });
  } else {
    failures.push("native Codex restored", "Grok Build config restored");
    console.error("⚠️  Skipping shared teardown (native Codex restore, Grok config): a service or proxy could not be proven stopped.");
    console.error("   Resolve the failures above and rerun 'ocx uninstall' — service removal and local state cleanup are also unfinished.");
    console.error("   'ocx restore' is an interim step if you need native routing back before then.");
  }

  // The obligation the proxy stop deferred is discharged only now: Part B and the shared
  // restore both succeeded. Otherwise the receipt stays for the next stop to finish.
  if (uninstallStopNonce && failures.length === 0) {
    completeWindowsServiceStopReceipt(uninstallStopNonce);
  }

  await runStep("system env vars reverted", () => {
    const r = revertSystemEnv();
    if (!r.reverted && r.reason !== "no tracking file" && r.reason !== "not macOS") throw new Error(r.reason ?? "revert failed");
  });

  await runStep("shell hook removed", () => {
    const r = uninstallShellHook();
    if (!r.removed && r.reason !== "not installed" && r.reason !== "not macOS") throw new Error(r.reason ?? "remove failed");
  });

  try {
    const { uninstallCodexShimAsync } = await import("../codex/shim");
    const r = await uninstallCodexShimAsync();
    if (r.refused) { failures.push("Codex autostart shim removed"); console.error(`⚠️  Codex autostart shim removed failed: ${r.message}`); }
    else console.log(r.removed ? "✅ Codex autostart shim removed" : "- Codex autostart shim removed: not installed");
  } catch (err) {
    failures.push("Codex autostart shim removed");
    console.error(`⚠️  Codex autostart shim removed failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (failures.length === 0) {
    await runStep("opencodex config removed", async () => {
      const result = await removeOwnedConfigAfterDesktopCleanup(observed);
      if (result.status === "absent") return false;
      if (result.status === "removed") return true;
      const residual = result.residualPaths.length > 0
        ? ` Residual path(s): ${result.residualPaths.join(", ")}`
        : "";
      throw new Error(`${result.status} uninstall: ${result.reason ?? "config state was not removed"}.${residual}`);
    });
  } else {
    console.error("Leaving opencodex config/backups in place so the failed restore step can be retried.");
  }

  if (failures.length > 0) {
    console.error(`\nUninstall finished with ${failures.length} failed step(s): ${failures.join(", ")}`);
    process.exit(1);
  }
  console.log("\n✅ opencodex local state removed. Remove the package with: npm uninstall -g @bitkyc08/opencodex");
}

async function handleRecoverHistory() {
  if (args[1] === "--ocx-compaction") {
    const threadId = args[2];
    if (args.length !== 4 || !threadId || args[3] !== "--yes") {
      console.error("Usage: ocx recover-history --ocx-compaction <thread-id> --yes");
      console.error("This rewrites one rollout after saving a private byte-for-byte backup. Close that Codex thread before retrying.");
      process.exit(1);
    }
    console.error("WARNING: this converts OpenCodeX-owned ocx1 compaction state into a plain summary for native Codex replay.");
    try {
      const { recoverOcxCompactionHistory } = await import("../codex/ocx-compaction-history");
      const result = recoverOcxCompactionHistory({ threadId });
      if (result.replaced === 0) {
        console.log(`Thread ${threadId} has no repairable ocx1 compaction history; no files changed.`);
        return;
      }
      console.log(`Recovered ${result.replaced} ocx1 compaction item(s) in thread ${threadId}.`);
      console.log(`Backup: ${result.backupPath}`);
      return;
    } catch (error) {
      console.error(`Recovery failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
  }
  if (args[1] !== "--legacy-openai") {
    console.error("Usage: ocx recover-history (--legacy-openai | --ocx-compaction <thread-id>) --yes");
    console.error("This force-relabels every user-message opencodex row to OpenAI, including legitimate dedicated-provider history. Back up first and use it only for pre-backup legacy recovery.");
    process.exit(1);
  }
  console.error("WARNING: this force-relabels every user-message opencodex row to OpenAI, normalizes exec to cli, and includes legitimate dedicated-provider history.");
  if (args.length !== 3 || args[2] !== "--yes") {
    console.error("Re-run with explicit confirmation: ocx recover-history --legacy-openai --yes");
    process.exit(1);
  }
  // Manifest-independent legacy ejection, serialized like every other history
  // mutation. It is a separate operation from generic restore precisely because
  // it must not read, consume or replace the backup manifest.
  const outcome = await runCodexHistoryJob({
    ...resolveCodexHistoryJobTarget(),
    operation: "recover-legacy-openai",
  });
  const r = outcome.kind === "converged"
    ? { rows: outcome.rows, files: outcome.files, failed: undefined }
    : { rows: 0, files: 0, failed: true as const };
  if (r.failed) {
    console.error(
      `⚠️  Recovery SKIPPED: ${describeHistoryJobFailure(outcome, "recover-legacy")}`,
    );
    process.exit(1);
  }
  console.log(`Recovered ${r.rows} legacy thread(s) to openai (${r.files} rollout file(s) updated).`);
}

/**
 * `ocx ready` — arguments are pre-parsed above (before
 * maybeAutoRestoreCodexShim) so invalid usage exits 64 before any global
 * preflight. This handler only runs the dependency-injected runner in ./ready
 * and exits with the returned code; it performs no parsing and no I/O of its
 * own. The full behavior is unit-testable without spawning a subprocess.
 */
async function handleReady(args: ReadyArgs): Promise<number> {
  return runReady(args);
}

/**
 * `ocx resolve` — argument parsing already happened in src/cli/root.ts (before any
 * preflight side effect), so this handler only runs the runner and returns its exit code.
 */
async function handleResolve(args: ResolveArgs): Promise<number> {
  return runResolve(args);
}

process.exit(await dispatchCommand(head, {
  args,
  command,
  head,
  loadConfig,
  findLiveProxy,
  probeHostname,
  waitForProxy,
  startArgv,
  spawnDetached: argv => {
    const child = spawn(process.execPath, argv, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: withProcessRuntimeProvenance(withoutSupervisorMarkers(withoutSiblingMarker(process.env))),
    });
    child.unref();
  },
  handleStart,
  handleStop,
  handleResolve,
  handleEnsure,
  handleTrayProxyStart,
  handleTrayProxyRestart,
  handleRestartStartWhenStopped,
  handleProxyRestart,
  handleUninstall,
  handleStatus: () => runStatusCommand(args),
  handleRecoverHistory,
  handleReady,
  serviceCommand,
}));

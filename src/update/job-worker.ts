/**
 * The dashboard update worker.
 *
 * job.ts re-exports it and still owns the job file and command helpers.
 */
import { probeSpawn, probeSpawnSync } from "./mutation-guard.mjs";
import { atomicWriteFile, getConfigDir, loadConfig } from "../config";
import { readPid, readRuntimePort, verifyPidIdentity } from "../config/process-state";
import { createUpdateServiceHomePolicy, inspectUpdateServiceHome, type UpdateServiceHomeInspector } from "./service-home-authority";
import { runUpdateRestartWithOwnershipLease, type ServiceOwnershipResolution } from "./restart-ownership";
import {
  type Channel, type Installer,
  PKG,
  checkUpdatePackageIntegrity,
  currentVersion,
  defaultUpdateTag,
  detectInstall,
  latestVersion,
  updateCommand,
  updateCommandStr,
  resolveCurrentPnpmGlobalOwner,
  resolvePnpmActiveLauncher,
} from "./index";
import type { PnpmGlobalOwner } from "./pnpm-global-install.mjs";
import { planWindowsTrayUpdate } from "./tray-update-plan.mjs";
import { DASHBOARD_STOP_ARG, dashboardStopFailureMessage, dashboardTimeoutFailureMessage, GUI_UPDATE_FAILURE_NEXT_STEP, readDashboardProxyDown, readDashboardProxyRestored, readDashboardStopReason } from "./update-failure-guidance.mjs";
import type { StopServiceReason } from "../cli/stop-report";
import {
  npmCachePreflightFailureMessage,
  runNpmCachePreflight,
  type NpmCachePreflightReason,
} from "./npm-cache-preflight.mjs";
import { prepareWorkerUpdateHome, packageOnlyUpdateSucceeded } from "./job-update-home";
import { defaultWorkerTrayHandoff } from "./job-update-tray";
import type { UpdateMutationAuthorizer } from "./mutation-guard.mjs";
import { withoutUpdateTeardownHandover, withUpdateTeardownHandover } from "./teardown-handover";
import { sanitizePersistedUpdateJob, withheldSummary } from "./job-text";
import { checkForUpdate } from "./job-check";
import { finishGuiUpdateRestart, type RestartIo } from "./job-restart";
import { UPDATE_TIMEOUT_MS } from "./job";
import { nodeBin, packageLauncherPath, prepareUpdateJob, readUpdateJob, runLoggedCommand, updateExecutionCommand, updateJob, writeJob, type UpdateJobState } from './job';

export interface GuiUpdateWorkerIo {
  spawnUpdateFn?: typeof import("node:child_process").spawnSync;
  cachePreflightFn?: () => { ok: boolean; reason: string };
  /** Force the resolved update target. A source checkout otherwise aborts before the update branch. */
  checkForUpdateFn?: (channel: Channel) => ReturnType<typeof checkForUpdate>;
  /** Bypass the registry integrity probe, which runs before the cache gate and needs network. */
  integrityFn?: (version: string | null) => ReturnType<typeof checkUpdatePackageIntegrity>;
  /** Override pnpm ownership discovery for an isolated worker test. */
  resolvePnpmOwnerFn?: () => ReturnType<typeof resolveCurrentPnpmGlobalOwner>;
  /** Resolve the launcher only after the pnpm update has verified its active group and shims. */
  resolvePnpmActiveLauncherFn?: (owner: PnpmGlobalOwner) => string | null;
  /** Restart seams used by focused worker tests; the verified launcher is always injected. */
  restartIo?: RestartIo;
  resolveOwnershipFn?: () => ServiceOwnershipResolution; // Defaults to the shared service install state.
  serviceHomeAuthorityFn?: UpdateServiceHomeInspector;
  launcherSupportsUpdateHomeFn?: (launcher: string, node: string) => boolean;
  platform?: NodeJS.Platform; // Exercise the default Windows handoff without changing the host platform.
  /** Isolated tray handoff plan for focused worker tests (default: the win32 tray handoff). */
  trayHandoffFn?: (capturePlan?: Parameters<typeof defaultWorkerTrayHandoff>[0], authorizeMutation?: UpdateMutationAuthorizer) => ReturnType<typeof planWindowsTrayUpdate> | Promise<ReturnType<typeof planWindowsTrayUpdate>>;
  /** Isolated tray command runner for focused worker tests (default: runLoggedCommand). */
  trayCommandFn?: GuiUpdateWorkerIo["runCommandFn"];
  runCommandFn?: (
    job: UpdateJobState,
    bin: string,
    args: string[],
    timeout: number,
    env?: NodeJS.ProcessEnv,
  ) => { status: number | null; signal: NodeJS.Signals | null; timedOut?: boolean; stopReason?: StopServiceReason | null; proxyDown?: "service" | "direct" | null; proxyRestored?: "service" | null };
}
export async function runGuiUpdateWorker(
  jobId: string,
  channel: Channel,
  restart: boolean,
  io: GuiUpdateWorkerIo = {},
): Promise<void> {
  let job = readUpdateJob(jobId);
  const check = (io.checkForUpdateFn ?? checkForUpdate)(channel);
  const now = new Date().toISOString();
  // Capture the live listen target BEFORE the update command runs: the stop-first update
  // flow clears pid/runtime state, so this is the last moment the real port is knowable.
  // Only trust runtime-port.json when its pid matches the live pidfile process.
  const rt = readRuntimePort();
  const livePid = readPid();
  const preUpdateConfig = loadConfig();
  const runtimeTrusted = !!(rt && livePid && rt.pid === livePid);
  const configPort = typeof preUpdateConfig.port === "number" && preUpdateConfig.port > 0
    ? preUpdateConfig.port
    : 10100;
  const captured = {
    port: runtimeTrusted ? rt.port : configPort,
    hostname: (runtimeTrusted ? rt.hostname : undefined) ?? preUpdateConfig.hostname ?? "127.0.0.1",
    ...(runtimeTrusted && livePid ? { oldPid: livePid } : {}),
  };
  let trayWasInstalled = false;
  let trayWasRunning = false;
  let activeLauncher = packageLauncherPath();
  let activeLauncherVerified = true;
  let pnpmOwner: PnpmGlobalOwner | undefined;
  let workerAuthorizeMutation: UpdateMutationAuthorizer = () => false;
  const trayRun = (args: string[], timeout: number) => {
    if (!workerAuthorizeMutation(args[1] === "start" ? "own-tray" : "tray")) return { status: 1, signal: null };
    return io.trayCommandFn ? io.trayCommandFn(job!, process.execPath, [activeLauncher, ...args], timeout)
      : runLoggedCommand(job!, process.execPath, [activeLauncher, ...args], timeout, undefined, workerAuthorizeMutation, args[1] === "start" ? "own-tray" : "tray");
  };
  if (!job) {
    job = {
      id: jobId,
      status: "running",
      startedAt: now,
      updatedAt: now,
      currentVersion: check.currentVersion,
      latestVersion: check.latestVersion,
      channel: check.channel,
      installer: check.installer,
      restart,
      command: check.command,
      releaseNotesUrl: check.releaseNotesUrl,
      log: [],
    };
    writeJob(job);
  }
  try {
    if (!check.canUpdate) {
      throw new Error(check.reason ?? "No update is available");
    }

    if (check.installer === "pnpm") {
      const ownerResult = (io.resolvePnpmOwnerFn ?? resolveCurrentPnpmGlobalOwner)();
      if (!ownerResult.ok) throw new Error(`Could not identify pnpm's owning global installation: ${ownerResult.reason}`);
      pnpmOwner = ownerResult.owner;
    }

    // Pre-flight integrity metadata check (same lanes as the CLI): anomalous registry
    // metadata for a resolved version fails the job BEFORE anything is spawned or the
    // proxy is stopped; transient registry failure degrades to a logged skip.
    const integrity = io.integrityFn
      ? io.integrityFn(check.latestVersion)
      : checkUpdatePackageIntegrity(check.latestVersion, probeSpawnSync, check.installer, pnpmOwner);
    if (integrity.ok === false) {
      updateJob(job, { status: "failed", error: integrity.reason });
      return;
    }
    const integrityLine = integrity.ok === "skipped"
      ? `Integrity pre-flight skipped: ${integrity.reason}. Proceeding best-effort.`
      : `Verified ${PKG}@${check.latestVersion} integrity metadata ${integrity.integrity.slice(0, 24)}…`;

    const cmd = updateExecutionCommand(check.installer, channel, undefined, check.latestVersion);
    job = updateJob(job, {
      currentVersion: check.currentVersion,
      latestVersion: check.latestVersion,
      installer: check.installer,
      command: cmd.display,
    }, integrityLine);

    if (check.installer === "npm") {
      const cachePreflight = (io.cachePreflightFn ?? runNpmCachePreflight)();
      if (!cachePreflight.ok) {
        updateJob(job, {
          status: "failed",
          error: npmCachePreflightFailureMessage(cachePreflight.reason as NpmCachePreflightReason),
        }, "Update aborted before stopping the proxy because the npm cache pre-flight failed.");
        return;
      }
    }

    let homeRefusal: string | undefined;
    const homePolicy = prepareWorkerUpdateHome(cmd, check.installer, activeLauncher, nodeBin(), channel,
      message => { homeRefusal = message; job = updateJob(job!, {}, message); }, io.serviceHomeAuthorityFn, io.launcherSupportsUpdateHomeFn);
    if (!homePolicy) { updateJob(job, { status: "failed", restarted: false, error: homeRefusal }); return; }
    workerAuthorizeMutation = homePolicy.authorizeMutation;
    job = updateJob(job, { command: cmd.display });
    const refuseWorkerHome = () => {
      if (trayWasRunning && activeLauncherVerified && homePolicy.authorizeMutation("own-tray")) trayRun(["tray", "start"], 15_000);
      updateJob(job!, { status: "failed", restarted: false, error: homeRefusal });
    };
    if (!homePolicy.packageOnly && (io.trayHandoffFn || (io.platform ?? process.platform) === "win32")) {
      try {
        if (!homePolicy.authorizeMutation("tray")) { refuseWorkerHome(); return; }
        const trayPlan = await (io.trayHandoffFn ?? defaultWorkerTrayHandoff)(plan => { trayWasInstalled = plan.refreshAfterReplacement; trayWasRunning = plan.restoreOnFailure; }, homePolicy.authorizeMutation);
        trayWasInstalled = trayPlan.refreshAfterReplacement;
        trayWasRunning = trayPlan.restoreOnFailure;
      } catch (error) {
        if (trayWasRunning && activeLauncherVerified && homePolicy.authorizeMutation("own-tray")) { try { trayRun(["tray", "start"], 15_000); } catch { /* preserve the handoff failure */ } }
        updateJob(job, {
          status: "failed", restarted: false,
          error: homeRefusal ?? `Could not stop the Windows tray; aborting before package replacement: ${withheldSummary(error)}`,
        });
        return;
      }
    }
    /* [Decision Log]
    - 목적: GUI 요청 처리 프로세스가 자신이 실행 중인 패키지를 직접 덮어쓰지 않도록 업데이트를 별도 worker에서 수행한다.
    - 대안 분석: (1) 서버에서 runUpdate 직접 호출: process.exit/stdio/실행 파일 교체 위험. (2) GUI에서 CLI 명령 안내만 제공: 자동 업데이트 UX 부족. (3) 숨은 worker가 Node launcher/Bun 전역 명령을 실행: 상태 추적과 안전한 재시작이 가능.
    - 선택 근거: 현재 CLI의 package-manager self-update 우회를 재사용하면서도 GUI 서버 요청 생명주기와 설치 작업을 분리할 수 있어 가장 안정적이다.
    */
    // #7423: this job restarts the proxy itself, so the update's stop hands Codex routing
    // and the routed catalog to the replacement instead of restoring native Codex for the
    // seconds in between. Without a restart the stop restores, even under an inherited marker.
    const updateEnv = restart ? withUpdateTeardownHandover(process.env) : withoutUpdateTeardownHandover(process.env);
    // Raw package-manager lanes cannot carry the baseline argv; the parent rechecks it at the boundary.
    if (!homePolicy.authorizeMutation("package")) { refuseWorkerHome(); return; }
    const result = (io.runCommandFn ?? runLoggedCommand)(job, cmd.bin, cmd.args, UPDATE_TIMEOUT_MS, updateEnv, homePolicy.authorizeMutation, "package", io);
    if (packageOnlyUpdateSucceeded(cmd, result.status, homePolicy.packageOnly)) {
      homePolicy.check({ kind: "unknown" });
      if (!homePolicy.authorizeMutation("package-publish")) { refuseWorkerHome(); return; }
      writeJob(prepareUpdateJob(job, { status: "succeeded", restarted: false }, "Update installed. Restart the proxy manually after checking 'ocx service status'."), homePolicy.authorizeMutation, "package-publish");
      return;
    }
    if (result.status !== 0) {
      if (check.installer === "pnpm") {
        const verifiedLauncher = pnpmOwner
          ? (io.resolvePnpmActiveLauncherFn ?? resolvePnpmActiveLauncher)(pnpmOwner)
          : null;
        if (verifiedLauncher) activeLauncher = verifiedLauncher;
        else activeLauncherVerified = false;
      }
      if (trayWasRunning && activeLauncherVerified && homePolicy.authorizeMutation("own-tray")) trayRun(["tray", "start"], 15_000);
      updateJob(job, {
        status: "failed",
        exitCode: result.status,
        signal: result.signal,
        error: result.timedOut ? dashboardTimeoutFailureMessage(UPDATE_TIMEOUT_MS) : dashboardStopFailureMessage(result.stopReason, result.proxyDown, result.proxyRestored)
          || `update command failed (${result.status ?? "?"}). ${GUI_UPDATE_FAILURE_NEXT_STEP}`,
      });
      return;
    }

    if (check.installer === "pnpm") {
      const verifiedLauncher = (io.resolvePnpmActiveLauncherFn ?? resolvePnpmActiveLauncher)(pnpmOwner!);
      if (!verifiedLauncher) throw new Error("pnpm update succeeded but no verified active launcher remains");
      activeLauncher = verifiedLauncher;
    }

    // Authority gates every post-replacement control action; refusal may only restore the
    // own tray stopped before replacement, never install/refresh a new artifact.
    if (!homePolicy.authorizeMutation("runtime")) { refuseWorkerHome(); return; }
    if (trayWasInstalled) {
      const trayArgs = planWindowsTrayUpdate({ installed: trayWasInstalled, running: trayWasRunning }).installArgs;
      if (!homePolicy.authorizeMutation("tray")) { refuseWorkerHome(); return; }
      const tray = trayRun(trayArgs, 20_000);
      if (tray.status !== 0) {
        updateJob(job, {}, "Windows tray refresh failed; run 'ocx tray install'.");
        if (trayWasRunning && homePolicy.authorizeMutation("own-tray")) trayRun(["tray", "start"], 15_000);
      }
    }
    if (restart) {
      const outcome = await runUpdateRestartWithOwnershipLease(io.resolveOwnershipFn, async lease => {
        job = updateJob(job!, { status: "restarting" }, "Update installed. Restarting proxy...");
        return finishGuiUpdateRestart(job!, captured, check.installer, {
          ...io.restartIo,
          serviceHomeAuthorityFn: io.restartIo?.serviceHomeAuthorityFn ?? io.serviceHomeAuthorityFn, serviceHomeBaseline: homePolicy.initial,
          releaseForServiceManagerFn: lease.releaseForServiceManager,
          reacquireForDirectStartFn: lease.reacquireForDirectStart,
          packageLauncherPathFn: () => activeLauncher,
        });
      });
      if (outcome.kind === "veto") { if (!homePolicy.authorizeMutation("publish")) { refuseWorkerHome(); return; } writeJob(prepareUpdateJob(job, { status: "succeeded", restarted: false }, outcome.notice), homePolicy.authorizeMutation, "publish"); return; }
      if (!outcome.value) return;
      if (!homePolicy.authorizeMutation("publish")) { refuseWorkerHome(); return; }
      writeJob(prepareUpdateJob(job, { status: "succeeded", restarted: true }, "Restart requested and proxy is healthy."), homePolicy.authorizeMutation, "publish");
      return;
    }
    if (!homePolicy.authorizeMutation("publish")) { refuseWorkerHome(); return; }
    writeJob(prepareUpdateJob(job, { status: "succeeded", restarted: false }, "Update installed. Restart the proxy to use the new version."), homePolicy.authorizeMutation, "publish");
  } catch (err) {
    if (check.installer === "pnpm") activeLauncherVerified = false;
    if (trayWasRunning && activeLauncherVerified && workerAuthorizeMutation("own-tray")) trayRun(["tray", "start"], 15_000);
    updateJob(job, {
      status: "failed",
      error: withheldSummary(err),
    });
  }
}

import { guardedRun, guardedSpawnSync, materializeMutationData } from "./mutation-guard.mjs";
import type { ChildProcess } from "node:child_process";
import { probeSpawn, probeSpawnSync } from "./mutation-guard.mjs";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { atomicWriteFile, getConfigDir, loadConfig } from "../config";
import { readPid, readRuntimePort, verifyPidIdentity } from "../config/process-state";
import { isProcessAlive } from "../lib/process-control";
import { selfLaunchArgv } from "../lib/self-launch-argv";
import { buildWindowsElevatedArgumentList,
  resolveTrustedWindowsPowerShellExe,
} from "../lib/windows-elevation";
import { listListenPids, scanListenPids, type ListenPidScan } from "../server/port-reclaim";
import { guardedReclaimListenPort as reclaimListenPort } from "./guarded-port-reclaim";
import { guardedKillProxy, guardedRemovePid, guardedRemoveRuntimePort, guardedDropWindowsTcp, guardedPublishJob, type KillProxy } from "./guarded-runtime-ops";
import {
  isHealthzVersion,
  isOpencodexHealthz,
  probeHostname,
  proxyIdentityAt,
  type HealthzIdentity,
} from "../server/proxy-liveness";
import { isServiceInstalled, isServiceViable } from "../service";
import { stopWindowsServiceForRestart, WINDOWS_SERVICE_STOP_ABORT } from "./job-windows-restart";
import { createUpdateServiceHomePolicy, inspectUpdateServiceHome, type UpdateServiceHomeInspector } from "./service-home-authority";
import { runUpdateRestartWithOwnershipLease, type ServiceOwnershipResolution } from "./restart-ownership";
import { restartServiceManagerAfterUpdate, unsettledManagerRestartFailure, unsupervisedRestartFailure, type ManagerRestartFn } from "./job-supervised-restart";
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
import type { UpdateCheckResult } from "./check-types";
export type { UpdateCheckDeps, UpdateCheckResult } from "./check-types";
import type { PnpmGlobalOwner } from "./pnpm-global-install.mjs";
import { isRealBunBinary } from "../lib/bun-binary-validator.mjs";
import { planWindowsTrayUpdate } from "./tray-update-plan.mjs";
import { DASHBOARD_STOP_ARG, dashboardStopFailureMessage, dashboardTimeoutFailureMessage, GUI_UPDATE_FAILURE_NEXT_STEP, readDashboardProxyDown, readDashboardProxyRestored, readDashboardStopReason } from "./update-failure-guidance.mjs";
import type { StopServiceReason } from "../cli/stop-report";
import {
  npmCachePreflightFailureMessage,
  runNpmCachePreflight,
  type NpmCachePreflightReason,
} from "./npm-cache-preflight.mjs";
import { guiUpdateWorkerCommand } from "./worker-launch";
import { prepareWorkerUpdateHome, packageOnlyUpdateSucceeded } from "./job-update-home";
import { defaultWorkerTrayHandoff } from "./job-update-tray";
import { spawnWorkerPinnedStart } from "./job-pinned-start";
import type { UpdateMutationAuthorizer } from "./mutation-guard.mjs";
import { spawnBindProbe, strictBindProbeScript } from "./bind-probe";
import { withoutUpdateTeardownHandover, withUpdateTeardownHandover } from "./teardown-handover";
import type { WorkerLaunchContext } from "./worker-launch";
import { sanitizePersistedUpdateJob, withheldSummary } from "./job-text";
import { summarizeCommandOutput } from "./job-command-summary";
export { summarizeCommandOutput };
import { checkForUpdate } from "./job-check";
export { checkForUpdate };
import { spawnGuiUpdateWorker, startUpdateJob } from "./job-admission";
export { spawnGuiUpdateWorker, startUpdateJob };
import { finishGuiUpdateRestart, type RestartIo } from './job-restart';
export {
  SERVICE_RECOVERY_HEALTH_MS,
  confirmRestartAfterUpdateForTests,
  npmSelfUpdateRestartEvidence,
  packageManagerSelfUpdateRestartEvidence,
  finishGuiUpdateRestart,
  restartAfterUpdateForTests,
  type RestartIo,
  type RestartProxyIdentity,
} from './job-restart';
const UPDATE_JOB_FILENAME = "update-job.json";
export const UPDATE_TIMEOUT_MS = 480_000; // in launcher order: 75 s stop, 180 s install, 10 s tree join, one 150 s repair, 60 s status read (#9273)
export const RESTART_TIMEOUT_MS = 60_000;
// A Windows `service repair` can spend up to 45s in its own serving probe after
// Task Scheduler/ACL work. The generic 60s child ceiling can kill that valid repair
// and launch a competing foreground proxy. Keep this below the update worker's
// ceiling while covering the measured probe plus bounded Windows setup work.
export const WINDOWS_SERVICE_REPAIR_TIMEOUT_MS = 150_000;
export const RESTART_HEALTH_TIMEOUT_MS = 30_000;
export const RESTART_STABILITY_WINDOW_MS = 15_000;
/** Legacy active records did not persist a worker PID, so age is their only safe recovery signal. */
export const UPDATE_JOB_LEGACY_STALE_MS = 10 * 60_000;
/** How long update restart waits for the captured port to become bindable after stop. */
export const RESTART_PORT_RECLAIM_MS = 30_000;

export type UpdateJobStatus = "running" | "restarting" | "succeeded" | "failed";

export interface UpdateJobState {
  id: string;
  status: UpdateJobStatus;
  startedAt: string;
  updatedAt: string;
  currentVersion: string;
  latestVersion: string | null;
  channel: Channel;
  installer: Installer;
  restart: boolean;
  command: string;
  releaseNotesUrl: string;
  log: string[];
  pid?: number;
  error?: string;
  exitCode?: number | null;
  signal?: string | null;
  restarted?: boolean;
}

export class UpdateJobError extends Error {
  constructor(message: string, readonly status = 400, readonly code = "update_error") {
    super(message);
  }
}

export interface UpdateWorkerProcess {
  pid?: number;
  unref(): void;
  once(event: "error", listener: (error: Error) => void): unknown;
}

export interface StartUpdateJobDeps {
  checkForUpdateFn: (channel: Channel) => UpdateCheckResult;
  spawnWorkerFn: (jobId: string, channel: Channel, restart: boolean) => UpdateWorkerProcess;
  isProcessAliveFn: (pid: number) => boolean;
  nowMs: () => number;
}

export function nodeBin(): string {
  return process.platform === "win32" ? "node.exe" : "node";
}

export function usesNodeLauncher(installer: Installer): boolean {
  return installer === "npm" || installer === "pnpm";
}

/**
 * Live global package Bun — not the npm rename tree the update worker may still
 * be executing from (`@bitkyc08/.opencodex-*`). Reject the tiny postinstall
 * stub so probes fall back to the worker runtime instead of failing forever.
 */
function livePackageBunPath(): string | null {
  const launcher = packageLauncherPath();
  const root = join(dirname(launcher), "..");
  for (const name of ["bun.exe", "bun"]) {
    const candidate = join(root, "node_modules", "bun", "bin", name);
    if (isRealBunBinary(candidate)) return candidate;
  }
  return null;
}

/**
 * Port is free for post-update `ocx start` only when the runtime that will
 * actually execute the start can bind. Prefer live package Bun; fall back to the
 * worker runtime. Do not require a separate `node` binary (Bun-only installs).
 */
async function strictRuntimePortAvailable(port: number, hostname = "127.0.0.1"): Promise<boolean> {
  const script = strictBindProbeScript(port, hostname);
  const bun = livePackageBunPath();
  if (bun) return spawnBindProbe(bun, script);
  return spawnBindProbe(process.execPath, script);
}

/** Wait for no LISTEN owners plus a bindable port. Dead PIDs retain ghost TCBs;
 * SetTcpEntry needs elevation (rc 317 otherwise), so wait them out. */
export async function waitForGhostListenClear(
  port: number,
  hostname: string,
  listPids: (port: number) => number[],
  timeoutMs: number,
  sleep: (ms: number) => Promise<void>,
  aliveFn: (pid: number) => boolean = isProcessAlive,
  authorizeMutation: (kind: "runtime") => boolean = () => true,
): Promise<{ ok: boolean; accessDenied: boolean }> {
  const deadline = Date.now() + timeoutMs;
  let accessDenied = false;
  while (Date.now() < deadline) {
    const holders = listPids(port).filter(pid => pid !== process.pid);
    const liveHolders = holders.filter(pid => aliveFn(pid));
    // Never SetTcpEntry while a live process still owns the port (foreign or ocx).
    if (process.platform === "win32" && liveHolders.length === 0) {
      if (!authorizeMutation("runtime")) return { ok: false, accessDenied };
      try {
        const drop = guardedDropWindowsTcp(authorizeMutation, port);
        if (drop.accessDenied > 0) accessDenied = true;
      } catch { /* best-effort */ }
    }
    if (holders.length === 0 && await strictRuntimePortAvailable(port, hostname)) {
      return { ok: true, accessDenied };
    }
    await sleep(500);
  }
  return { ok: false, accessDenied };
}
export function packageLauncherPath(): string {
  // The launcher is <pkg-root>/bin/ocx.mjs. After `npm install -g`, import.meta.url
  // can still point at npm's renamed temp tree — prefer the live package path then.
  const fromMeta = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "bin", "ocx.mjs");
  if (!/[\\/]\.opencodex-/i.test(fromMeta) && existsSync(fromMeta)) return fromMeta;
  const live = fromMeta.replace(/[\\/]@bitkyc08[\\/]\.opencodex-[^\\/]+/i, `${sep}@bitkyc08${sep}opencodex`);
  if (live !== fromMeta && existsSync(live)) return live;
  return fromMeta;
}

function formatCommand(bin: string, args: string[]): string {
  return `${bin} ${args.join(" ")}`;
}

export function manualSourceCommand(): string {
  return "git pull && bun install && bun run build:gui";
}

export function normalizeUpdateChannel(raw: string | null | undefined, current = currentVersion()): Channel {
  return raw === "latest" || raw === "preview" ? raw : defaultUpdateTag(current);
}

export function updateJobPath(): string {
  return join(getConfigDir(), UPDATE_JOB_FILENAME);
}

function ensureJobDir(): void {
  const dir = getConfigDir();
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
}







export function writeJob(job: UpdateJobState, authorizeMutation: UpdateMutationAuthorizer = () => false,
  kind: "publish" | "package-publish" = "publish"): void {
  ensureJobDir();
  const data = materializeMutationData(job);
  const target = updateJobPath(), text = `${JSON.stringify(sanitizePersistedUpdateJob(data), null, 2)}\n`;
  if (data.status === "succeeded") guardedPublishJob(authorizeMutation, kind, target, text);
  else atomicWriteFile(target, text);
}

export function readUpdateJob(jobId?: string | null): UpdateJobState | null {
  try {
    const parsed = JSON.parse(readFileSync(updateJobPath(), "utf8")) as UpdateJobState;
    if (jobId && parsed.id !== jobId) return null;
    if (!parsed || typeof parsed.id !== "string" || typeof parsed.status !== "string") return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Log lines are composed by this module, so brand them here rather than at nineteen call sites.
 *
 * The one thing a caller must never do is interpolate external text into a log line — an
 * `Error.message`, a vendor stream, a path we were handed. Those go through
 * `withheldSummary()`, which produces a branded description WITHOUT the text itself.
 */
export function updateJob(job: UpdateJobState, patch: Partial<UpdateJobState>, logLine?: string): UpdateJobState {
  const next = prepareUpdateJob(job, patch, logLine); writeJob(next); return next;
}
/** A Windows service that could not be proven stopped aborts the restart (#7771). */
export function windowsServiceStopAborted(job: UpdateJobState): false {
  updateJob(job, { status: "failed", restarted: false, error: WINDOWS_SERVICE_STOP_ABORT }, WINDOWS_SERVICE_STOP_ABORT); return false;
}
export function prepareUpdateJob(job: UpdateJobState, patch: Partial<UpdateJobState>, logLine?: string): UpdateJobState {
  const current = readUpdateJob(job.id) ?? job;
  const next = {
    ...current,
    ...patch,
    updatedAt: new Date().toISOString(),
    log: logLine ? [...current.log, logLine] : current.log,
  };
  return next;
}

export function updateExecutionCommand(
  installer: Installer,
  channel: Channel,
  launcher = packageLauncherPath(),
  resolvedVersion?: string | null,
): { bin: string; args: string[]; display: string } {
  if (usesNodeLauncher(installer)) {
    const bin = nodeBin();
    const args = [launcher, "update", "--tag", channel];
    // The Node launcher self-update re-resolves the tag at its own time — a residual
    // divergence window this path cannot close (documented, not claimed immutable).
    // Both npm and pnpm use it so package files are never replaced by the running Bun
    // process; the launcher then selects the manager-native update implementation.
    return { bin, args, display: formatCommand(bin, args) };
  }
  if (installer === "bun") {
    const command = updateCommand(installer, channel, resolvedVersion);
    const bin = process.platform === "win32" ? process.execPath : command.bin;
    const { args } = command;
    return { bin, args, display: updateCommandStr(installer, channel, resolvedVersion) };
  }
  return { bin: "sh", args: ["-lc", manualSourceCommand()], display: manualSourceCommand() };
}

export function restartCommand(
  serviceInstalled: boolean,
  installer: Installer,
  launcher = packageLauncherPath(),
  port?: number,
  serviceArgs?: string[],
): { mode: "service" | "proxy"; bin: string; args: string[]; display: string } {
  const mode = serviceInstalled ? "service" : "proxy";
  const pinPort = !serviceInstalled && typeof port === "number" && Number.isFinite(port) && port > 0;
  const startArgs = pinPort
    ? [launcher, "start", "--port", String(Math.trunc(port))]
    : [launcher, "start"];
  // Default to repair, which reuses a healthy registration and re-registers only a stale one.
  const svcArgs = serviceInstalled ? [launcher, ...(serviceArgs ?? ["service", "repair"])] : startArgs;
  if (usesNodeLauncher(installer)) {
    const bin = nodeBin();
    const args = svcArgs;
    return { mode, bin, args, display: formatCommand(bin, args) };
  }
  // bun/source installs restart via the runtime executable + package launcher (real
  // .exe files), not `ocx.cmd` — shell-less `.cmd` spawn throws EINVAL on Windows
  // (CVE-2024-27980 hardening), the same class the npm path avoids.
  const bin = process.execPath;
  const args = svcArgs;
  return { mode, bin, args, display: formatCommand(bin, args) };
}

/**
 * [Decision Log]
 * - Purpose: recover dashboard updates after a detached worker dies without unlocking concurrent live updates.
 * - Existing constraints: legacy records have no PID, while a healthy update may legitimately run for minutes.
 * - Alternatives considered: clear every active record by age, or require operators to delete the file manually.
 * - Chosen approach: trust PID liveness first and use a conservative age limit only for legacy no-PID records.
 * - Why: age-only recovery can start two installers, while never recovering leaves the dashboard permanently blocked.
 * - Impact: live PID records remain locked regardless of age; dead PIDs recover immediately; legacy records recover after ten minutes.
 */
export function staleActiveUpdateJobReason(
  job: Pick<UpdateJobState, "status" | "pid" | "updatedAt">,
  now = Date.now(),
  isAlive: (pid: number) => boolean = isProcessAlive,
): string | null {
  if (job.status !== "running" && job.status !== "restarting") return null;
  if (typeof job.pid === "number" && Number.isSafeInteger(job.pid) && job.pid > 0) {
    return isAlive(job.pid) ? null : `update worker PID ${job.pid} is no longer running`;
  }
  const updatedAt = Date.parse(job.updatedAt);
  if (Number.isFinite(updatedAt) && now - updatedAt >= UPDATE_JOB_LEGACY_STALE_MS) {
    return "legacy active update record has no worker PID and exceeded the stale window";
  }
  return null;
}

/**
 * Status view of an active record whose worker is gone (#7967). A worker killed with its service
 * cgroup never writes a terminal state, so the persisted record stays `running`. The view reports
 * it as `failed` with the reason so the dashboard stops waiting, without writing: the persisted
 * record is settled only by the next run's existing stale recovery, which holds the start path,
 * so a status poll can never overwrite a job another process started meanwhile.
 */
export function readUpdateJobForStatus(
  jobId?: string | null,
  now = Date.now(),
  isAlive: (pid: number) => boolean = isProcessAlive,
): UpdateJobState | null {
  const job = readUpdateJob(jobId);
  if (!job) return null;
  const reason = staleActiveUpdateJobReason(job, now, isAlive);
  if (!reason) return job;
  const line = `Update worker stopped before finishing: ${reason}.`;
  return { ...job, status: "failed", error: line, exitCode: null, log: [...job.log, line] };
}
export function runLoggedCommand(
  job: UpdateJobState,
  bin: string,
  args: string[],
  timeout: number,
  env?: NodeJS.ProcessEnv,
  authorizeMutation: UpdateMutationAuthorizer = () => false,
  kind: Parameters<UpdateMutationAuthorizer>[0] = "runtime",
  io?: Pick<GuiUpdateWorkerIo, "platform" | "spawnUpdateFn">,
): { status: number | null; signal: NodeJS.Signals | null; timedOut: boolean; stopReason?: StopServiceReason | null; proxyDown?: "service" | "direct" | null; proxyRestored?: "service" | null } {
  job = updateJob(job, {}, `$ ${formatCommand(bin, args)}`);
  if (!authorizeMutation(kind)) return { status: 1, signal: null, timedOut: false };
  const captureStop = kind === "package" && (io?.platform ?? process.platform) === "win32"
    && usesNodeLauncher(job.installer) && args.at(-1) === "--update-worker-result" && !args.includes("--update-package-only");
  const token = captureStop ? crypto.randomUUID().replaceAll("-", "") : null;
  const spawnArgs = token ? [...args, DASHBOARD_STOP_ARG + token] : args;
  const result = guardedSpawnSync(authorizeMutation, kind, bin, spawnArgs, {
    encoding: "utf8",
    timeout,
    windowsHide: true,
    ...(env ? { env } : {}),
  }, io?.spawnUpdateFn);
  const stdout = typeof result.stdout === "string" ? result.stdout.trim() : "";
  const stderr = typeof result.stderr === "string" ? result.stderr.trim() : "";
  const summary = summarizeCommandOutput(stdout, stderr, result.status, result.signal);
  if (summary) updateJob(job, {}, summary);
  return {
    status: result.status,
    signal: result.signal,
    timedOut: (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT",
    stopReason: readDashboardStopReason(token, result), proxyDown: readDashboardProxyDown(token, result), proxyRestored: readDashboardProxyRestored(token, result),
  };
}

/** Clear wrappers, stale state and verified ocx listeners before a pinned spawn. */
export function preparePortForPinnedStart(
  job: UpdateJobState, port: number,
  listPids: (port: number) => number[], aliveFn: (pid: number) => boolean,
  verifyOcx: (pid: number) => number | null = verifyPidIdentity,
  stopServiceWrappers: () => void = () => {},
  authorizeMutation: (kind: "runtime") => boolean = () => true,
): false | void {
  if (!authorizeMutation("runtime")) return false;
  stopServiceWrappers();
  const pid = readPid();
  if (pid) {
    updateJob(job, {}, `Clearing pre-start proxy PID ${pid} before pinned start.`);
    if (!authorizeMutation("runtime")) return false;
    try { guardedKillProxy(authorizeMutation, "runtime", pid); } catch { /* best-effort */ }
  }
  if (!authorizeMutation("runtime")) return false;
  guardedRemovePid(authorizeMutation, pid ?? undefined);
  if (!authorizeMutation("runtime")) return false;
  guardedRemoveRuntimePort(authorizeMutation);
  for (const holder of listPids(port)) {
    if (holder === process.pid || !aliveFn(holder)) continue;
    if (verifyOcx(holder) !== holder) {
      updateJob(
        job,
        {},
        `Leaving foreign listen holder PID ${holder} on port ${port}; refusing collateral kill.`,
      );
      continue;
    }
    updateJob(job, {}, `Stopping live ocx listen holder PID ${holder} on port ${port} before pinned start.`);
    if (!authorizeMutation("runtime")) return false;
    try { guardedKillProxy(authorizeMutation, "runtime", holder); } catch { /* best-effort */ }
  }
  // Match reclaimListenPort: never SetTcpEntry while a live holder remains.
  const liveRemain = listPids(port).filter(pid => pid !== process.pid && aliveFn(pid));
  if (process.platform === "win32" && liveRemain.length === 0) {
    if (!authorizeMutation("runtime")) return false;
    try { guardedDropWindowsTcp(authorizeMutation, port); } catch { /* best-effort */ }
  }
}

export function spawnDetachedStart(job: UpdateJobState, installer: Installer, port: number | undefined,
  launcher: string, authorizeMutation: UpdateMutationAuthorizer): ChildProcess {
  if (!authorizeMutation("runtime")) throw new Error("Automatic update restart refused; check 'ocx service status'.");
  return spawnWorkerPinnedStart(restartCommand(false, installer, launcher, port), authorizeMutation,
    line => updateJob(job, {}, line), withheldSummary);
}
import { runGuiUpdateWorker, type GuiUpdateWorkerIo } from './job-worker';
export { runGuiUpdateWorker, type GuiUpdateWorkerIo };

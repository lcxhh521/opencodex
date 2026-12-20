/**
 * Restart the proxy after a package update and confirm it is serving.
 *
 * job.ts re-exports the test seams and still runs the update worker.
 */
import type { ChildProcess } from "node:child_process";
import { loadConfig } from "../config";
import { readPid, verifyPidIdentity } from "../config/process-state";
import { isProcessAlive } from "../lib/process-control";
import { listListenPids, scanListenPids, type ListenPidScan } from "../server/port-reclaim";
import { guardedReclaimListenPort as reclaimListenPort } from "./guarded-port-reclaim";
import { guardedKillProxy, type KillProxy } from "./guarded-runtime-ops";
import { isHealthzVersion, isOpencodexHealthz, probeHostname, proxyIdentityAt, type HealthzIdentity } from "../server/proxy-liveness";
import { isServiceInstalled, isServiceViable } from "../service";
import { stopWindowsServiceForRestart } from "./job-windows-restart";
import { createUpdateServiceHomePolicy, inspectUpdateServiceHome, type UpdateServiceHomeInspector } from "./service-home-authority";
import { type ServiceOwnershipResolution } from "./restart-ownership";
import { restartServiceManagerAfterUpdate, unsettledManagerRestartFailure, unsupervisedRestartFailure, type ManagerRestartFn } from "./job-supervised-restart";
import type { UpdateMutationAuthorizer } from "./mutation-guard.mjs";
import {
  RESTART_HEALTH_TIMEOUT_MS,
  RESTART_PORT_RECLAIM_MS,
  RESTART_STABILITY_WINDOW_MS,
  RESTART_TIMEOUT_MS,
  WINDOWS_SERVICE_REPAIR_TIMEOUT_MS,
  usesNodeLauncher,
} from "./job";
import type { Installer } from './index';
import {
  packageLauncherPath,
  preparePortForPinnedStart,
  prepareUpdateJob,
  restartCommand,
  runLoggedCommand,
  spawnDetachedStart,
  updateJob,
  waitForGhostListenClear,
  windowsServiceStopAborted,
  writeJob,
  type UpdateJobState,
} from './job';

export interface RestartProxyIdentity {
  pid: number | null;
  version?: string;
}

/** Test seam: the wait/spawn pair is injectable so the restart path is verifiable. */
export interface RestartIo {
  waitForPort?: typeof reclaimListenPort;
  spawnStart?: (job: UpdateJobState, installer: Installer, port?: number, launcher?: string) => void;
  /** The package launcher verified after a pnpm group switch or rollback. */
  packageLauncherPathFn?: () => string;
  /** Exercise pinned-start retries without spawning, reclaiming, or killing real processes. */
  spawnDetachedStartFn?: typeof spawnDetachedStart;
  preparePortForPinnedStartFn?: typeof preparePortForPinnedStart;
  waitForGhostListenClearFn?: typeof waitForGhostListenClear;
  killProxyFn?: KillProxy;
  serviceInstalledFn?: () => boolean;
  serviceHomeAuthorityFn?: UpdateServiceHomeInspector;
  serviceHomeBaseline?: ReturnType<UpdateServiceHomeInspector>; // Worker delegation pins its original authority.
  /** Windows service stop before a restart; an explicit false aborts the restart (#7771). */
  stopServiceWrappersFn?: (authorizeMutation: UpdateMutationAuthorizer) => boolean | void | Promise<boolean | void>;
  readPidFn?: typeof readPid;
  /**
   * After a service reinstall exits 0, only trust the service path when this is true.
   * Defaults to {@link isServiceViable} — installed-but-stale assets must fall through
   * to a direct proxy start so dashboard updates never leave /healthz dead.
   */
  serviceViableFn?: () => boolean;
  /**
   * Free the ownership-mutation lease before a service-manager-mediated start that
   * cannot join it (#5760); wired by runUpdateRestartWithOwnershipLease.
   */
  releaseForServiceManagerFn?: () => void;
  /** Re-acquire the lease for the direct-start fallthrough, then re-run the veto; a notice stops the restart. */
  reacquireForDirectStartFn?: () => { readonly notice: string; readonly failed: boolean } | null;
  restartServiceManagerFn?: ManagerRestartFn; // launchd/systemd restart before a managed direct fallback (#7043)
  probeProxy?: (port: number, hostname?: string) => Promise<boolean>;
  /** Richer /healthz read for update-correlated restart evidence (pid + version). */
  probeProxyIdentity?: (port: number, hostname?: string) => Promise<RestartProxyIdentity | null>;
  /** Override the /healthz appearance window (default {@link RESTART_HEALTH_TIMEOUT_MS}). */
  healthTimeoutMs?: number;
  /**
   * Override the window for deciding whether a service-managed restart actually
   * served (default {@link SERVICE_RECOVERY_HEALTH_MS}). Distinct from
   * {@link healthTimeoutMs}, which is the FINAL /healthz appearance window consumed
   * by awaitRestartedProxyHealthy: this one only chooses whether to ALSO attempt a
   * direct start, so coupling them would let a test tightening one silently retune
   * the other.
   */
  serviceHealthTimeoutMs?: number;
  sleepMs?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Test seam — defaults to process.platform so the Windows-only branch is reachable off Windows. */
  platform?: NodeJS.Platform;
  /** Service-mode install/reinstall command (defaults to spawnSync via runLoggedCommand). */
  runService?: (
    job: UpdateJobState,
    bin: string,
    args: string[],
    timeoutMs: number,
  ) => { status: number | null; signal?: NodeJS.Signals | null; timedOut?: boolean };
  /** Override the explicit restart path (used by finishGuiUpdateRestart tests). */
  restartAfterUpdateFn?: (
    job: UpdateJobState,
    captured?: { port: number; hostname: string; oldPid?: number },
    io?: RestartIo,
  ) => Promise<false | void | "unsupervised">;
  /**
   * PIDs currently LISTENing on the captured port. Used to widen the post-update
   * kill allowlist beyond the pre-update PID (Windows often leaves a respawned
   * ocx child that would otherwise be treated as a protected listener).
   */
  listListenPidsFn?: (port: number) => number[];
  /**
   * Full listen-PID scan (ok/fail). When omitted, {@link scanListenPids} is used
   * so a probe failure is not mistaken for "no listeners".
   */
  scanListenPidsFn?: (port: number) => ListenPidScan;
  /** Identity check for listeners discovered via {@link listListenPidsFn}. */
  verifyOcxFn?: (pid: number) => number | null;
  /** Liveness check when deciding whether a reclaim timeout still has live holders. */
  isAliveFn?: (pid: number) => boolean;
}

/**
 * Health window for deciding whether a service-managed restart served, before
 * falling back to a direct start. Deliberately shorter than the final verdict
 * window: being wrong here costs one extra start attempt; being wrong the other way
 * leaves the user with no proxy at all.
 *
 * It runs AFTER the child's own 20s install probe, so a reinstall that exits 0 but
 * never serves spends up to 45s before the fallback — inside the 60s restart budget.
 */
export const SERVICE_RECOVERY_HEALTH_MS = 25_000;

/**
 * Whether the reinstalled service actually produced a listener on the captured target.
 *
 * Not a duplicate of the child's own check: since WP2 the child asserts the port on
 * macOS/Linux, but Windows still reports success from registration alone, a flapping
 * supervisor can satisfy a single probe, and the child may be a CLI older than that
 * change. `isServiceViable()` cannot see any of those — it reads registration state.
 */
async function serviceRestartServed(
  job: UpdateJobState,
  port: number,
  hostname: string,
  io: RestartIo = {},
): Promise<boolean> {
  const probe = io.probeProxy ?? (async (p: number, h?: string) => (
    !!(await proxyIdentityAt(p, { hostname: h }))
  ));
  const sleep = io.sleepMs ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
  const now = io.now ?? (() => Date.now());
  const deadline = now() + (io.serviceHealthTimeoutMs ?? SERVICE_RECOVERY_HEALTH_MS);
  for (;;) {
    if (await probe(port, hostname)) {
      updateJob(job, {}, `Service-managed proxy answered on ${hostname}:${port}.`);
      return true;
    }
    if (now() >= deadline) return false;
    await sleep(500);
  }
}

async function restartAfterUpdate(
  job: UpdateJobState,
  captured?: { port: number; hostname: string; oldPid?: number },
  io: RestartIo = {},
): Promise<false | void | "unsupervised"> {
  const homePolicy = createUpdateServiceHomePolicy(io.serviceHomeAuthorityFn ?? inspectUpdateServiceHome,
    refusal => { updateJob(job, { status: "failed", restarted: false, error: refusal }, refusal); }, false, io.serviceHomeBaseline);
  if (!homePolicy.check(io.serviceHomeBaseline ? undefined : homePolicy.initial)) return false;
  const serviceInstalled = homePolicy.initial.kind === "same" && (io.serviceInstalledFn ?? isServiceInstalled)();
  const config = loadConfig();
  // Stop-first update already cleared pid/runtime state, so the pre-update capture is
  // the authoritative port to wait on; config is only the cold-start fallback.
  const port = captured?.port ?? config.port ?? 10100;
  const hostname = captured?.hostname ?? config.hostname ?? "127.0.0.1";
  const oldPid = typeof captured?.oldPid === "number" && captured.oldPid > 0
    ? captured.oldPid
    : undefined;
  let svcArgs: string[] | undefined;
  if (serviceInstalled) {
    try {
      const { serviceReinstallArgs } = await import("../service");
      svcArgs = serviceReinstallArgs();
    } catch { /* fallback to default service install */ }
  }
  const launcher = io.packageLauncherPathFn?.() ?? packageLauncherPath();
  const cmd = restartCommand(serviceInstalled, job.installer, launcher, port, svcArgs);
  const waitFn = io.waitForPort ?? reclaimListenPort;
  const listPids = io.listListenPidsFn ?? listListenPids;
  const verifyOcx = io.verifyOcxFn ?? verifyPidIdentity;
  const aliveFn = io.isAliveFn ?? isProcessAlive;
  // Pre-update PID plus live ocx listeners on the captured port: a self-update can
  // leave a respawned child whose protected status would block reclaim and the start.
  const reclaimKillAllowlist = (): number[] => {
    const allow = new Set<number>();
    if (oldPid != null) allow.add(oldPid);
    for (const pid of listPids(port)) {
      if (pid === process.pid) continue;
      if (verifyOcx(pid) === pid) allow.add(pid);
    }
    return [...allow];
  };
  // A reclaim denial stays latched across preparation and this job's waits.
  let reclaimDenied = false;
  const reclaimGate = () => {
    try { reclaimDenied ||= !homePolicy.authorizeMutation("runtime"); } catch { reclaimDenied = true; }
    return !reclaimDenied;
  };
  const reclaimOptsFor = (onlyKillPids: number[]) => ({
    timeoutMs: RESTART_PORT_RECLAIM_MS,
    intervalMs: 100,
    scanIntervalMs: 500,
    killOcxHolders: true,
    // Scheduler wrappers mint new ocx PIDs during the wait — kill every ocx
    // listener, not only the pre-wait snapshot; foreign claimants stay protected.
    killAllOcxOnPort: true,
    onlyKillPids,
    mayMutateFn: reclaimGate, // the wait's awaits can span a home change; gate each kill/drop
  });
  if (serviceInstalled) {
    if (!homePolicy.authorizeMutation("runtime")) return false; // a home change during the service-args import refuses before stop/reclaim
    // schtasks /end often leaves the hidden wrapper alive; its :loop respawns
    // `ocx start` and races reclaim, so end wrappers before the socket.
    if (homePolicy.authorizeMutation("service") && await (io.stopServiceWrappersFn ?? stopWindowsServiceForRestart)(homePolicy.authorizeMutation) === false) return windowsServiceStopAborted(job);
    const preServiceAllow = reclaimKillAllowlist();
    const freed = await waitFn(port, hostname, reclaimOptsFor(preServiceAllow));
    if (!freed && !reclaimGate()) return false; // a latched denial already refused the job
    let skipServiceInstall = false;
    // `service repair` reuses the live task and refreshes stale definitions via its
    // guarded path; only a caller still passing install argv keeps the old skip.
    const refreshRegisters = (svcArgs ?? []).includes("install");
    if ((io.platform ?? process.platform) === "win32" && process.env.OCX_SERVICE === "1" && refreshRegisters) {
      updateJob(job, {}, "Skipping service re-registration from the non-elevated update worker; falling back to a direct proxy start.");
      skipServiceInstall = true;
    }
    if (!freed && !skipServiceInstall) {
      updateJob(
        job,
        {},
        `Port ${port} still busy after ${Math.trunc(RESTART_PORT_RECLAIM_MS / 1000)}s; refusing to hop — reinstall may fail until the port is free.`
          + ` ${formatPortHolders(port, listPids, verifyOcx, preServiceAllow)}`,
      );
      const liveScan: ListenPidScan = io.scanListenPidsFn
        ? io.scanListenPidsFn(port)
        : io.listListenPidsFn
          // Test seam: an injected list represents a successful scan.
          ? { ok: true, pids: io.listListenPidsFn(port) }
          : scanListenPids(port);
      const liveAfter = liveScan.ok
        ? liveScan.pids.filter(pid => pid !== process.pid && aliveFn(pid))
        : null;
      if (liveAfter !== null && liveAfter.length === 0) {
        // Non-elevated `service install` will UAC-fail anyway; go straight to the
        // direct-start fallthrough instead of burning another minute on it.
        updateJob(job, {}, "Skipping service reinstall after reclaim timeout with no live holders; falling back to a direct proxy start.");
        skipServiceInstall = true;
      }
    }
    if (!skipServiceInstall) {
      // `service repair` re-activates a manager whose `ocx start` child cannot join
      // this lease; holding it through the serving wait kills that child at the deadline (#5760).
      io.releaseForServiceManagerFn?.();
      if (!homePolicy.authorizeMutation("runtime")) return false;
      const prevBake = process.env.OCX_BAKE_PORT;
      process.env.OCX_BAKE_PORT = String(Math.trunc(port));
      let serviceOk = false;
      try {
        const repairTimeoutMs = (io.platform ?? process.platform) === "win32"
          ? WINDOWS_SERVICE_REPAIR_TIMEOUT_MS
          : RESTART_TIMEOUT_MS;
        const run = io.runService ?? ((j, bin, args, timeoutMs) => runLoggedCommand(j, bin, args, timeoutMs, undefined, homePolicy.authorizeMutation, "service"));
        const result = homePolicy.authorizeMutation("service") ? run(job, cmd.bin, cmd.args, repairTimeoutMs) : { status: 0, timedOut: false };
        serviceOk = homePolicy.serviceAllowed && result.status === 0;
        if (!serviceOk && homePolicy.serviceAllowed) {
          if (result.timedOut) {
            // UAC and scheduler mutation can outlive a fixed child deadline. Once the
            // worker kills that child, ownership is ambiguous: launching a foreground
            // proxy here can race a registration that completes moments later.
            updateJob(job, {}, "Service repair timed out with Task Scheduler state unknown; refusing a competing direct start.");
            throw new Error(
              "Service repair timed out with Task Scheduler state unknown; refusing a competing direct start. "
              + "Run 'ocx service status', then 'ocx service repair' by hand.",
            );
          }
          // The refresh that just failed was `ocx service repair`. Advising `install`
          // here would send the user to re-registration (UAC, possible WinSW backend
          // switch) for a service that is already registered; name the failed command.
          updateJob(
            job,
            {},
            `Service refresh failed (exit ${result.status ?? "?"}); falling back to a direct proxy start.`
            + " Run 'ocx service repair' by hand to see the reason, then 'ocx service status'.",
          );
        }
      } finally {
        if (prevBake === undefined) delete process.env.OCX_BAKE_PORT;
        else process.env.OCX_BAKE_PORT = prevBake;
      }
      if (!homePolicy.authorizeMutation("runtime")) return false;
      if (serviceOk && homePolicy.serviceAllowed) {
        // Registration state cannot distinguish a serving supervisor from one that
        // registered and bound nothing — `launchctl list`/`schtasks` report both, and
        // a flapping supervisor can satisfy one probe — so ask the port first.
        const viable = (io.serviceViableFn ?? isServiceViable)();
        if (viable) {
          if (await serviceRestartServed(job, port, hostname, io)) return homePolicy.authorizeMutation("publish") ? undefined : false;
          updateJob(
            job,
            {},
            `Service reinstall exited 0 and reported viable, but nothing answered on ${hostname}:${port} `
            + `within ${Math.trunc((io.serviceHealthTimeoutMs ?? SERVICE_RECOVERY_HEALTH_MS) / 1000)}s; `
            + "falling back to a direct proxy start.",
          );
        } else {
          updateJob(
            job,
            {},
            "Service reinstall exited 0 but the background service is not viable (stale or missing assets, disabled, or conflicting); falling back to a direct proxy start.",
          );
        }
      }
    }
  }

  // #7043: a managed install asks launchd/systemd first; only the manager's own job counts as recovered.
  if (!homePolicy.authorizeMutation("runtime")) return false;
  const managed = !serviceInstalled || !homePolicy.authorizeMutation("service") ? "failed" : await (io.restartServiceManagerFn ?? restartServiceManagerAfterUpdate)(
    { port, hostname, release: io.releaseForServiceManagerFn, authorizeMutation: homePolicy.authorizeMutation }, line => updateJob(job, {}, line));
  if (managed === "supervised") return homePolicy.authorizeMutation("publish") ? undefined : false;
  if (managed === "refused") { updateJob(job, { status: "failed", restarted: false, error: "Automatic service restart was refused; check 'ocx service status' before restarting manually." }); return false; }
  if (managed === "unsettled") { updateJob(job, ...unsettledManagerRestartFailure(port)); return false; }
  const fallback = serviceInstalled ? "unsupervised" as const : undefined; // every exit below is unproven ownership
  // The service refresh ran outside the lease; take it back so the veto and the kills/start below stay serialized.
  const restartVeto = io.reacquireForDirectStartFn?.();
  if (!homePolicy.authorizeMutation("runtime")) return false;
  if (restartVeto) {
    if (!homePolicy.authorizeMutation("publish")) return false;
    writeJob(prepareUpdateJob(job, restartVeto.failed ? { status: "failed", restarted: false, error: restartVeto.notice } : { status: "succeeded", restarted: false }, restartVeto.notice), homePolicy.authorizeMutation, "publish");
    return false;
  }
  const pid = (io.readPidFn ?? readPid)();
  if (pid) {
    updateJob(job, {}, `Stopping current proxy PID ${pid}.`);
    try {
      if (!homePolicy.authorizeMutation("runtime")) return false;
      guardedKillProxy(homePolicy.authorizeMutation, "runtime", pid, io.killProxyFn);
    } catch {
      // A PID that resists taskkill must not abort recovery: reclaim + pinned start
      // below are the path that repairs stuck Windows listeners.
    }
  }
  if (serviceInstalled && homePolicy.authorizeMutation("service") && await (io.stopServiceWrappersFn ?? stopWindowsServiceForRestart)(homePolicy.authorizeMutation) === false) return windowsServiceStopAborted(job);
  // Reclaim before the pinned start: a busy old socket used to hop ports or fail health.
  const directAllow = reclaimKillAllowlist();
  const freed = await waitFn(port, hostname, reclaimOptsFor(directAllow));
  if (!freed && !reclaimGate()) return false;
  if (!freed) {
    const liveHolders = listPids(port).filter(pid => pid !== process.pid && aliveFn(pid));
    updateJob(
      job,
      {},
      `Port ${port} still busy after ${Math.trunc(RESTART_PORT_RECLAIM_MS / 1000)}s (reclaim could not free the socket).`
        + ` ${formatPortHolders(port, listPids, verifyOcx, directAllow)}`,
    );
    if (liveHolders.length > 0) {
      updateJob(job, {}, `Live holder(s) remain on port ${port}; not starting on another port. Retry 'ocx start --port ${port}'.`);
      return fallback;
    }
    // Dead PIDs can still own LISTEN rows (SetTcpEntry needs elevation); poll netstat until bindable.
    updateJob(
      job,
      {},
      `No live holders on port ${port}; waiting for ghost LISTEN rows to clear before pinned start.`,
    );
    // Injected spawnStart is the unit-test seam — skip the long OS wait.
    if (!io.spawnStart) {
      const sleep = io.sleepMs ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
      const cleared = await waitForGhostListenClear(port, hostname, listPids, 90_000, sleep, aliveFn, reclaimGate);
      if (!reclaimGate()) return false;
      if (cleared.accessDenied) {
        updateJob(job, {}, "SetTcpEntry is non-elevated (access denied); relying on OS ghost-LISTEN expiry.");
      }
      if (!cleared.ok) {
        updateJob(
          job,
          {},
          `Ghost LISTEN rows on port ${port} did not clear in time. `
            + `${formatPortHolders(port, listPids, verifyOcx, directAllow)} `
            + `Retry 'ocx start --port ${port}'.`,
        );
        return fallback;
      }
    }
  }
  // Injected spawnStart keeps unit tests deterministic (one call). Production path
  // retries on missing /healthz after prepare + ghost-LISTEN clear.
  if (io.spawnStart) {
    if (!homePolicy.authorizeMutation("runtime")) return false;
    io.spawnStart(job, job.installer, port, launcher);
    return fallback;
  }
  const sleep = io.sleepMs ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
  const probe = io.probeProxy ?? (async (p: number, host?: string) => (
    !!(await proxyIdentityAt(p, { hostname: host }))
  ));
  const probeIdentity = io.probeProxyIdentity ?? defaultProbeProxyIdentity;
  const expectedVersion = typeof job.latestVersion === "string" && job.latestVersion.length > 0
    ? job.latestVersion
    : null;
  // Service wrappers can respawn a listener during reclaim; if it already reports the
  // update target version, do not spawn a second start that exits "already running".
  {
    const identity = await probeIdentity(port, hostname);
    if (identity && expectedVersion && identity.version === expectedVersion) {
      updateJob(
        job,
        {},
        `Proxy already healthy on ${hostname}:${port} at ${expectedVersion}; skipping pinned start.`,
      );
      return fallback;
    }
  }
  const attempts = 3;
  const now = io.now ?? (() => Date.now());
  const spawnPinnedStart = io.spawnDetachedStartFn ?? spawnDetachedStart;
  const preparePort = io.preparePortForPinnedStartFn ?? preparePortForPinnedStart;
  const waitForGhost = io.waitForGhostListenClearFn ?? waitForGhostListenClear;
  // Longer than published hard-pin reclaim (30s) so a slow start can still report healthy.
  const perAttemptHealthMs = 70_000;
  let lastChild: ChildProcess | null = null;
  const killSpawnAttempt = (child: ChildProcess | null): void => {
    // A numeric PID can be reused once this particular child has exited.
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
    if (aliveFn(child.pid)) {
      if (!homePolicy.authorizeMutation("own-child")) return;
      try { guardedKillProxy(homePolicy.authorizeMutation, "own-child", child.pid, io.killProxyFn); } catch { /* best-effort */ }
    }
  };
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (attempt > 1) {
      updateJob(
        job,
        {},
        `Pinned start attempt ${attempt - 1} did not become healthy on port ${port}; `
          + `retrying (${attempt}/${attempts}).`,
      );
      killSpawnAttempt(lastChild);
      lastChild = null;
    }
    if (!homePolicy.authorizeMutation("runtime")) return false;
    // #7771: the service stop runs before the synchronous preparation so its outcome can abort.
    if (serviceInstalled && homePolicy.authorizeMutation("service") && await (io.stopServiceWrappersFn ?? stopWindowsServiceForRestart)(homePolicy.authorizeMutation) === false) return windowsServiceStopAborted(job);
    if (preparePort(job, port, listPids, aliveFn, verifyOcx, undefined, reclaimGate) === false) return false;
    const ready = await waitForGhost(
      port,
      hostname,
      listPids,
      attempt === 1 ? (freed ? 15_000 : 5_000) : 30_000,
      sleep, aliveFn, reclaimGate,
    );
    if (!reclaimGate()) return false;
    if (!ready.ok) {
      updateJob(
        job,
        {},
        `Port ${port} not bindable before pinned start attempt ${attempt}; `
          + `${formatPortHolders(port, listPids, verifyOcx, directAllow)}`,
      );
      continue;
    }
    if (!homePolicy.authorizeMutation("runtime")) return false;
    const child = spawnPinnedStart(job, job.installer, port, launcher, homePolicy.authorizeMutation);
    lastChild = child;
    const retireChild = () => {
      if (lastChild === child) lastChild = null;
      child.removeListener("exit", retireChild);
      child.removeListener("error", retireChild);
      child.removeListener("close", retireChild);
    };
    child.once("exit", retireChild);
    child.once("error", retireChild);
    child.once("close", retireChild);
    const healthDeadline = now() + perAttemptHealthMs;
    while (now() < healthDeadline) {
      if (await probe(port, hostname)) return fallback;
      await sleep(500);
    }
  }
  // Exhausted retries: do not leave a hung pinned-start child owning the port.
  killSpawnAttempt(lastChild);
  return fallback;
}

/** Compact listen-holder summary for update-job logs when reclaim fails. */
function formatPortHolders(
  port: number,
  listPids: (port: number) => number[],
  verifyOcx: (pid: number) => number | null,
  allow: number[],
): string {
  const allowSet = new Set(allow);
  const holders = listPids(port).map(pid => {
    const tags = [
      verifyOcx(pid) === pid ? "ocx" : "foreign",
      allowSet.has(pid) ? "allow" : "deny",
      isProcessAlive(pid) ? "live" : "dead",
    ];
    return `${pid}(${tags.join(",")})`;
  });
  return `holders=[${holders.join(", ") || "none"}] allow=[${allow.join(", ") || "none"}]`;
}

/** Exposed for tests: drives the non-service restart path with injected io. */
export function restartAfterUpdateForTests(
  job: UpdateJobState,
  captured: { port: number; hostname: string; oldPid?: number },
  io: RestartIo,
): Promise<false | void | "unsupervised"> {
  return restartAfterUpdate(job, captured, io);
}

function restartFailureHint(port: number, installer: Installer): string {
  const reinstall = installer === "pnpm"
    ? "pnpm add -g --allow-build=bun @bitkyc08/opencodex"
    : installer === "bun"
      ? "bun add -g @bitkyc08/opencodex"
      : installer === "source"
        ? "git pull && bun install"
        : "npm install -g --allow-scripts=bun @bitkyc08/opencodex";
  return `Update installed, but the restarted proxy did not stay healthy on port ${port}. `
    + `Try 'ocx start --port ${port}'. `
    + "If the update log shows bun postinstall or EPERM warnings, "
    + `reinstall with '${reinstall}'.`;
}

type AwaitHealthyResult =
  | { ok: true }
  | { ok: false; reason: "timeout" | "flapped" };

/**
 * Wait for an identity-checked /healthz on the captured listen target, then require a short
 * stability window. Soft: never marks the job failed (callers decide whether to fail or retry).
 */
async function awaitRestartedProxyHealthy(
  job: UpdateJobState,
  captured: { port: number; hostname: string },
  io: RestartIo = {},
): Promise<AwaitHealthyResult> {
  // Fresh post-update starts are busy with catalog sync / OAuth; a single 750ms
  // /healthz miss must not fail the job. Use a longer probe and tolerate brief blips.
  const probe = io.probeProxy ?? (async (port: number, hostname?: string) => (
    !!(await proxyIdentityAt(port, { hostname }, { timeoutMs: 2_000, attempts: 3 }))
  ));
  const sleep = io.sleepMs ?? (async (ms: number) => {
    await new Promise(resolve => setTimeout(resolve, ms));
  });
  const now = io.now ?? (() => Date.now());
  const port = captured.port;
  const hostname = captured.hostname;
  const startDeadline = now() + (io.healthTimeoutMs ?? RESTART_HEALTH_TIMEOUT_MS);
  /** Consecutive failed probes before the stability window counts as a flap. */
  const stabilityMissLimit = 3;

  while (true) {
    // Always make one identity-aware probe at or after the boundary. A replacement
    // becoming healthy on the final tick must not be mistaken for a timeout.
    const finalProbe = now() >= startDeadline;
    if (await probe(port, hostname)) {
      updateJob(job, {}, `Proxy reported healthy on ${hostname}:${port}; confirming it stays up...`);
      const stableUntil = now() + RESTART_STABILITY_WINDOW_MS;
      let misses = 0;
      while (now() < stableUntil) {
        if (await probe(port, hostname)) {
          misses = 0;
        } else {
          misses += 1;
          if (misses >= stabilityMissLimit) {
            updateJob(job, {}, `Proxy became unhealthy on ${hostname}:${port} during the stability window.`);
            return { ok: false, reason: "flapped" };
          }
        }
        await sleep(500);
      }
      updateJob(job, {}, `Proxy stayed healthy for ${Math.trunc(RESTART_STABILITY_WINDOW_MS / 1000)}s after restart.`);
      return { ok: true };
    }
    if (finalProbe) break;
    await sleep(Math.min(250, Math.max(0, startDeadline - now())));
  }

  return { ok: false, reason: "timeout" };
}

/**
 * Confirm that the detached/service restart really came back and stayed up. The GUI worker
 * used to mark success immediately after spawning the new process, which hid Windows cases
 * where npm left the bundled Bun runtime half-updated and the restarted proxy died seconds
 * later. A healthy /healthz must appear, then remain healthy for one short stability window.
 */
async function confirmRestartedProxy(
  job: UpdateJobState,
  captured: { port: number; hostname: string },
  io: RestartIo = {},
): Promise<boolean> {
  /* [Decision Log]
  - 목적과 의도: GUI update job이 detached restart 요청만 보고 성공 처리하지 않도록, 실제 프록시 복귀 여부를 확인한다.
  - 기존 구현 및 제약 조건: update-job.json은 probeSpawn/service reinstall 직후 `succeeded`로 끝났고, Windows npm/Bun 교체 실패처럼 몇 초 후 죽는 재시작을 잡지 못했다.
  - 검토한 주요 대안: (1) 포트 점유만 확인 — 외부 프로세스/죽기 직전 프로세스를 성공으로 오인할 수 있다. (2) 무기한 /healthz 폴링 — UX가 느려지고 worker 종료 시점이 불명확하다. (3) 짧은 healthy 등장 + 안정성 창 확인 — 실제 복귀를 확인하면서도 대기 시간을 제한할 수 있다.
  - 선택한 방식: identity-aware /healthz probe가 일정 시간 안에 나타나고, 추가 안정성 창 동안 유지되는지 확인한다.
  - 다른 대안 대신 이 방식을 선택한 이유: GUI는 "업데이트가 설치됐지만 재시작은 실패"를 분리해 알려줘야 하며, 이 방식이 가장 적은 오탐으로 그 경계를 만든다.
  - 장점, 단점 및 영향: 장점은 silent restart failure가 update-job 상태로 드러난다는 점이다. 단점은 설정상 성공 판정 창이 30초 도착 + 15초 안정성으로 늘어나고 경계 probe 지연이 추가될 수 있다는 점이며, 대신 실제 복귀를 더 정확히 반영한다.
  */
  const result = await awaitRestartedProxyHealthy(job, captured, io);
  if (result.ok) return true;
  const port = captured.port;
  const hostname = captured.hostname;
  const error = result.reason === "flapped"
    ? `proxy restart became unhealthy on ${hostname}:${port}`
    : `proxy restart never became healthy on ${hostname}:${port}`;
  updateJob(job, {
    status: "failed",
    restarted: false,
    error,
  }, restartFailureHint(port, job.installer));
  return false;
}

export function confirmRestartAfterUpdateForTests(
  job: UpdateJobState,
  captured: { port: number; hostname: string },
  io: RestartIo,
): Promise<boolean> {
  return confirmRestartedProxy(job, captured, io);
}

async function defaultProbeProxyIdentity(
  port: number,
  hostname?: string,
): Promise<RestartProxyIdentity | null> {
  try {
    const res = await fetch(`http://${probeHostname(hostname)}:${port}/healthz`, {
      signal: AbortSignal.timeout(750),
    });
    if (!res.ok) return null;
    const body = (await res.json().catch(() => null)) as HealthzIdentity | null;
    if (!isOpencodexHealthz(body)) return null;
    return {
      pid: typeof body?.pid === "number" ? body.pid : null,
      // Validate the shape at the boundary where the value ENTERS, not where it is logged.
      // `/healthz` is answered by whatever is listening on that port, so a hostile or confused
      // responder can return any string here — and the restart-evidence reasons below
      // interpolate it into a persisted field. A version is a version or it is nothing.
      ...(isHealthzVersion(body?.version) ? { version: body.version } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Health alone is not enough to skip the GUI worker restart: a surviving pre-update
 * process is still identity-healthy. Require update-correlated evidence — a new PID
 * when the pre-update PID was captured, and/or /healthz reporting the job's target
 * version when PID evidence is unavailable.
 */
export function packageManagerSelfUpdateRestartEvidence(
  job: Pick<UpdateJobState, "latestVersion">,
  captured: { oldPid?: number },
  identity: RestartProxyIdentity | null,
): { ok: true; detail: string } | { ok: false; reason: string } {
  if (!identity) return { ok: false, reason: "could not read proxy identity" };

  const oldPid = typeof captured.oldPid === "number" && captured.oldPid > 0
    ? captured.oldPid
    : undefined;
  const livePid = typeof identity.pid === "number" && identity.pid > 0 ? identity.pid : null;
  const expected = typeof job.latestVersion === "string" && job.latestVersion.length > 0
    ? job.latestVersion
    : null;
  const versionMatches = expected !== null && identity.version === expected;

  if (oldPid !== undefined) {
    if (livePid === oldPid) {
      return { ok: false, reason: "still the pre-update PID" };
    }
    if (livePid !== null) {
      if (expected !== null && identity.version && identity.version !== expected) {
        // Never echo the REPORTED version: `/healthz` is answered by whatever holds the port,
        // and `2.7.41-JaneDoe` is valid semver. Say that it mismatched, and name only the
        // version we expected — which is ours.
        return { ok: false, reason: `new pid but reported version did not match expected ${expected}` };
      }
      return { ok: true, detail: `pid changed ${oldPid}→${livePid}` };
    }
    // Pre-update PID known but healthz omitted pid — only accept matching target version.
    // On a match the reported value equals `expected`, so render the trusted one.
    if (versionMatches) return { ok: true, detail: `version ${expected}` };
    return { ok: false, reason: "no PID in healthz and version did not match the update target" };
  }

  if (versionMatches) return { ok: true, detail: `version ${expected}` };
  if (expected !== null && identity.version && identity.version !== expected) {
    return { ok: false, reason: `reported version did not match expected ${expected}` };
  }
  return { ok: false, reason: "no pre-update PID capture and no expected-version match" };
}

// Kept as a compatibility export for callers and existing integrations that used the
// original npm-specific name before pnpm became a supported package-manager path.
export const npmSelfUpdateRestartEvidence = packageManagerSelfUpdateRestartEvidence;

/**
 * Post-install restart for the GUI worker.
 *
 * npm and pnpm installs run `node ocx.mjs update`, which already stops the proxy and reinstalls /
 * starts the service (or falls back to a direct start). A second `service install` here
 * calls `stopWindows()` on that healthy listener, then often fails elevation from the
 * non-interactive worker — leaving the captured port (default 10100) dead until a manual
 * restart. Prefer confirming the package-manager self-update's own restart first; only re-run restart
 * when that probe fails. Bun/source installs still always take the explicit restart path.
 *
 * Probe-first applies only to service-managed npm/pnpm installs: without a service, `ocx.mjs`
 * only prints `ocx start` and never brings the proxy back, so waiting would always burn
 * the full health timeout. Skipping also requires update-correlated evidence (PID change
 * and/or target version) so a surviving pre-update process cannot look like success.
 * After an explicit package-manager restart the same evidence is required again — health alone is
 * not enough when a no-op restart or failed port reclaim leaves the old proxy up.
 *
 * Browser-dashboard update recovery must not require a viable Background Service: when
 * no service is installed (or reinstall leaves a non-viable/stale manager), the explicit
 * path always falls through to a direct `ocx start --port` so /healthz can recover.
 */


/** Identity snapshot used to prove a package-manager self-update replaced the pre-update process. */
export async function finishGuiUpdateRestart(
  job: UpdateJobState,
  captured: { port: number; hostname: string; oldPid?: number },
  installer: Installer,
  io: RestartIo = {},
): Promise<boolean> {
  if (usesNodeLauncher(installer)) {
    const serviceInstalled = (io.serviceInstalledFn ?? isServiceInstalled)();
    if (serviceInstalled) {
      // Stop-first package-manager update leaves a dead PID's LISTEN row. Polling /healthz for the
      // full 30s against that zombie keeps ESTABLISHED TCBs alive and blocks bind.
      // If nothing live owns the port, skip straight to explicit restart. A failed
      // listener scan must not look like "no listeners" — fall back to /healthz.
      const aliveFn = io.isAliveFn ?? isProcessAlive;
      const scan: ListenPidScan = io.scanListenPidsFn
        ? io.scanListenPidsFn(captured.port)
        : io.listListenPidsFn
          // Test seam: injected list is always a successful scan.
          ? { ok: true, pids: io.listListenPidsFn(captured.port) }
          : scanListenPids(captured.port);
      const liveListeners = scan.ok
        ? scan.pids.filter(pid => pid !== process.pid && aliveFn(pid))
        : null;
      if (liveListeners !== null && liveListeners.length === 0) {
        updateJob(job, {}, `${installer} self-update did not leave a live listener; performing explicit restart...`);
      } else {
        if (!scan.ok) {
          updateJob(
            job,
            {},
            `Listener scan inconclusive after ${installer} self-update; probing /healthz before deciding on explicit restart...`,
          );
        }
        const already = await awaitRestartedProxyHealthy(job, captured, io);
        if (already.ok) {
          const identity = await (io.probeProxyIdentity ?? defaultProbeProxyIdentity)(
            captured.port,
            captured.hostname,
          );
          const evidence = packageManagerSelfUpdateRestartEvidence(job, captured, identity);
          if (evidence.ok) {
            updateJob(
              job,
              {},
              `Proxy already healthy on ${captured.hostname}:${captured.port} after ${installer} self-update (${evidence.detail}); skipping redundant restart.`,
            );
            return true;
          }
          updateJob(
            job,
            {},
            `${installer} self-update left a healthy proxy but ${evidence.reason}; performing explicit restart...`,
          );
        } else {
          updateJob(job, {}, `${installer} self-update did not leave a healthy proxy; performing explicit restart...`);
        }
      }
    }
  }
  const restartFn = io.restartAfterUpdateFn ?? restartAfterUpdate;
  const restarted = await restartFn(job, captured, io);
  if (restarted === false) return false;
  // Bun/source: health alone remains enough unless a richer identity probe is supplied.
  const confirm = !usesNodeLauncher(installer) && !io.probeProxyIdentity ? confirmRestartedProxy : confirmPackageManagerExplicitRestart;
  const confirmed = await confirm(job, captured, io);
  if (confirmed && restarted === "unsupervised") updateJob(job, ...unsupervisedRestartFailure(captured.port)); // #7043
  return confirmed && restarted !== "unsupervised";
}

/**
 * After an explicit package-manager (or identity-aware) restart, require update-correlated
 * evidence — not merely a healthy OpenCodex listener. A no-op restart or a
 * failed port reclaim can leave the pre-update process on the captured port;
 * `confirmRestartedProxy` alone would treat that as success.
 */
async function confirmPackageManagerExplicitRestart(
  job: UpdateJobState,
  captured: { port: number; hostname: string; oldPid?: number },
  io: RestartIo = {},
): Promise<boolean> {
  const healthy = await awaitRestartedProxyHealthy(job, captured, io);
  if (!healthy.ok) {
    const port = captured.port;
    const hostname = captured.hostname;
    const error = healthy.reason === "flapped"
      ? `proxy restart became unhealthy on ${hostname}:${port}`
      : `proxy restart never became healthy on ${hostname}:${port}`;
    updateJob(job, {
      status: "failed",
      restarted: false,
      error,
    }, restartFailureHint(port, job.installer));
    return false;
  }

  const identity = await (io.probeProxyIdentity ?? defaultProbeProxyIdentity)(
    captured.port,
    captured.hostname,
  );
  const evidence = packageManagerSelfUpdateRestartEvidence(job, captured, identity);
  if (!evidence.ok) {
    updateJob(job, {
      status: "failed",
      restarted: false,
      error: `proxy restart did not show update-correlated identity (${evidence.reason})`,
    }, restartFailureHint(captured.port, job.installer));
    return false;
  }

  updateJob(
    job,
    {},
    `Proxy restart confirmed on ${captured.hostname}:${captured.port} (${evidence.detail}).`,
  );
  return true;
}

/**
 * Test seams for the GUI update worker.
 *
 * The cache pre-flight and the install/stop step were previously reached only through module
 * globals, so "the gate runs before the stop" could only be asserted by comparing source-string
 * positions — a test that stays green even if the call is unreachable. These make the ordering
 * observable: a failed pre-flight must leave `runCommand` untouched.
 */

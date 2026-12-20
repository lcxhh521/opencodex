import { execFile, execFileSync } from "node:child_process";
import { closeSync, constants, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { codexLaunchProjectAliasIsOwned } from "../cli/codex-launch-ownership";
import { atomicWriteFile, getConfigDir } from "../config";
import type { SpawnInvocation } from "../lib/win-exec";
import {
  CodexExecTrustError,
  validatedCodexExecTarget,
  validatedCodexExecTargetAsync,
} from "./exec-boundary";
import { macCodexAppBundleFor, macCodexAppBundles, macCodexAppCommands } from "./mac-app-bundle";
import { discoverWindowsStoreCodexAsync, discoverWindowsStoreCodexSync } from "./windows-store-codex";
import {
  beginCodexCliSelectionParentWrite,
  withCodexCliSelectionParentWriteAsync,
  CodexCliSelectionMutationBusyError,
} from "./cli-update-selection-gate";
import { withConfigWriteLock } from "./config-write-lock";
import { redactSecretString, redactUserPath } from "../lib/redact";
import {
  codexRuntimeClampStatePath,
  loadLastEffortClamp,
  persistEffortClamp,
} from "./runtime-clamp";
export { codexRuntimeClampStatePath, loadLastEffortClamp, persistEffortClamp };
import {
  codexVersionSupportsPersistent,
  compareCodexVersions,
  parseCodexVersionOutput,
} from "./runtime-version";
export { codexVersionSupportsPersistent, compareCodexVersions, parseCodexVersionOutput };
import {
  probeVersion,
  probeVersionAsync,
  type VersionProbeResult,
} from "./runtime-version-probe";
import {
  installedCodexCandidates,
  macCodexAppIdentityMatches,
  pathCandidates,
  shimCandidates,
} from "./runtime-candidates";
export { macCodexAppIdentityMatches };
import {
  clearPersistedCodexRuntime,
  clearPersistedCodexRuntimeAsync,
  loadPersistedCodexRuntime,
  observeCodexRuntimeSelection,
  parsePersistedCodexRuntime,
  persistCodexRuntime,
  persistCodexRuntimeAsync,
  persistCodexRuntimeIfUnchanged,
  persistedCodexRuntimeIsPinned,
  type CodexRuntimeSelectionStamp,
  type RestoreRuntimeSelection,
} from "./runtime-selection-file";
export {
  clearPersistedCodexRuntime,
  clearPersistedCodexRuntimeAsync,
  loadPersistedCodexRuntime,
  observeCodexRuntimeSelection,
  parsePersistedCodexRuntime,
  persistCodexRuntime,
  persistCodexRuntimeAsync,
  persistCodexRuntimeIfUnchanged,
  persistedCodexRuntimeIsPinned,
  type CodexRuntimeSelectionStamp,
  type RestoreRuntimeSelection,
};
import { SUBPROCESS_KILL_GRACE_MS, waitForSubprocessExit } from "../lib/bounded-subprocess";
import { isPassiveRead } from "../lib/passive-read";
import { windowsInstallRoot } from "./runtime-install-candidates";

export type CodexRuntimeSource =
  | "environment"
  | "configured"
  | "shim"
  | "installed"
  | "path"
  | "fallback";

export type DeepReadonly<T> =
  T extends (...args: never[]) => unknown ? T
    : T extends readonly (infer U)[] ? readonly DeepReadonly<U>[]
      : T extends object ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
        : T;

export interface ResolvedCodexRuntime {
  readonly command: string;
  readonly version: string | null;
  readonly source: CodexRuntimeSource;
}

export interface RuntimeProbeFailure {
  readonly command: string;
  readonly source: CodexRuntimeSource;
  readonly reason: string;
}

export interface EffortClampDiagnostic {
  readonly runtimePath: string;
  readonly runtimeVersion: string | null;
  readonly removedEfforts: readonly string[];
  readonly affectedModels: readonly string[];
}

/**
 * True for the selection the resolver returns when no candidate ran: the bare `codex` fallback
 * with no version. A probed candidate always carries the version it parsed, so a bare command
 * that actually ran (a bare CODEX_CLI_PATH or shim, or the bare fallback itself) is not this
 * sentinel. Deferred resolution (`probeVersion: false`) gives every candidate a null version and
 * so cannot be told apart here; the bundled-catalog probe, `ocx connect` and `ocx status` all
 * resolve with probing.
 */
export function codexRuntimeIsUnresolved(runtime: Pick<ResolvedCodexRuntime, "source" | "version">): boolean {
  return runtime.source === "fallback" && runtime.version === null;
}

export interface ResolveCodexRuntimeResult {
  readonly runtime: ResolvedCodexRuntime;
  readonly failures: readonly RuntimeProbeFailure[];
  readonly replacedConfigured?: Readonly<{ from: ResolvedCodexRuntime; reason: string }>;
  /**
   * Set when an unpinned, still-runnable persisted discovery is handed over to a
   * strictly newer valid candidate. Distinct from replacedConfigured, which means
   * the configured runtime became invalid; conflating "gone" with "superseded"
   * would make the doctor output lie.
   */
  readonly supersededDiscovered?: Readonly<{ from: ResolvedCodexRuntime; to: ResolvedCodexRuntime; reason: string }>;
  readonly newerAvailable?: ResolvedCodexRuntime;
  /** Set when the selected runtime could not be written to codex-runtime.json. */
  readonly persistError?: string;
}

export type RuntimeExecFile = (
  file: string,
  args: string[],
  options: {
    encoding: "utf8";
    stdio: ["ignore", "pipe", "ignore"];
    timeout: number;
    windowsHide: boolean;
    shell?: boolean;
    windowsVerbatimArguments?: boolean;
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
    maxBuffer?: number;
  },
) => string;

/** Async twin of RuntimeExecFile, used by resolveCodexRuntimeAsync; resolves with stdout. */
export type RuntimeExecFileAsync = (
  ...args: Parameters<RuntimeExecFile>
) => Promise<string>;

export interface ResolveCodexRuntimeDeps {
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  arch?: string;
  configDir?: string;
  execFileSync?: RuntimeExecFile;
  /** Probe exec for resolveCodexRuntimeAsync. Injected impls bypass the process memo like execFileSync. */
  execFile?: RuntimeExecFileAsync;
  existsSync?: (path: string) => boolean;
  readFileSync?: (path: string, encoding: "utf8") => string;
  /** Bounded in-process macOS bundle identity reader; injected readers bypass the memo. */
  readBundleIdentifier?: (infoPlistPath: string) => string | null;
  /** macOS bundle publisher/filesystem trust check; injected checks bypass the memo. */
  macBundleTrustReason?: (bundleRoot: string, binary: string) => string | null;
  /** Async twin used by resolveCodexRuntimeAsync; injected checks bypass the memo. */
  macBundleTrustReasonAsync?: (bundleRoot: string, binary: string, signal?: AbortSignal) => Promise<string | null>;
  /** POSIX spawnability predicate at the exec boundary (regular file + X_OK). */
  executable?: (path: string) => boolean;
  /** Canonicalizer at the exec boundary; returns null when the path cannot be resolved. */
  realpath?: (path: string) => string | null;
  now?: () => number;
  /**
   * When false, stop after the first valid priority candidate (skip PATH-wide
   * newerAvailable discovery). Use for hot UI/status paths.
   */
  discoverAlternatives?: boolean;
  /**
   * When false, select a spawnable candidate without running `codex --version`.
   * The prompt probe needs a command it can spawn, not a version, and paying
   * ~1s of blocking exec per candidate on a UI path is what made it report an
   * absent candidate instead of the Windows Codex App install (issue 4458).
   */
  probeVersion?: boolean;
  /**
   * Directory listing used by Windows App-root discovery. Injected so tests can
   * exercise the LOCALAPPDATA OpenAI/Codex/bin layout without a real Windows
   * filesystem. Must be listed in resolveCacheKey's injection guard: an injected
   * listing that leaked into the process memo would pin every later test in this
   * file to a fake install.
   */
  readdirSync?: (path: string) => string[];
  /**
   * Stat used to order Windows App version directories by mtime. Same injection
   * contract as readdirSync: a test-supplied impl must not populate the process
   * memo.
   */
  statSync?: (path: string) => { mtimeMs: number; isDirectory(): boolean };
  /** Windows Store OpenAI.Codex bundled CLI discovery; injected impls bypass the process memo. */
  discoverWindowsStoreCodex?: () => string | null;
  /** Async twin used by resolveCodexRuntimeAsync; injected impls bypass the process memo. */
  discoverWindowsStoreCodexAsync?: (signal?: AbortSignal) => Promise<string | null>;
}

/**
 * How a `codex-runtime.json` record got onto disk.
 *
 * "pinned" is an intentional operator selection (doctor --fix). "discovered" is
 * automatic resolve-and-persist. Absent is the pre-field shape and is treated
 * as discovered, not pinned: every such file was written by
 * resolveAndPersistCodexRuntime, so reading it as a pin would leave issue 4204
 * unfixed on exactly the installs that have it.
 */
export type CodexRuntimePinOrigin = "pinned" | "discovered";

export interface PersistedCodexRuntimeState {
  readonly version: 1;
  readonly command: string;
  readonly source: CodexRuntimeSource;
  readonly selectedVersion?: string | null;
  readonly updatedAt: string;
  readonly origin?: CodexRuntimePinOrigin;
}

const PERSIST_FILE = "codex-runtime.json";
/** Probe rejection for an absolute candidate whose file is gone. Matched when retiring a dead pin (#4035). */
export const PATH_MISSING_REASON = "path does not exist";

/**
 * Probe rejection when the selected command cannot even be spawned. Distinct
 * from PATH_MISSING_REASON (the absolute path was gone before spawn) and from
 * the generic `failed --version (...)` string (the binary ran and failed).
 * Exported because the prompt probe classifies this as program-not-found, so a
 * PATH fallback that is simply not installed must not look like an execution
 * failure (issue 4458).
 */
export const CODEX_PROGRAM_NOT_FOUND_REASON = "program not found (ENOENT)";

export function cloneAndDeepFreeze<T>(value: T): DeepReadonly<T> {
  const clone = (current: unknown): unknown => {
    if (Array.isArray(current)) return current.map(clone);
    if (current && typeof current === "object") {
      const out: Record<string, unknown> = {};
      for (const [key, child] of Object.entries(current)) out[key] = clone(child);
      return out;
    }
    return current;
  };
  const freeze = (current: unknown): unknown => {
    if (!current || typeof current !== "object" || Object.isFrozen(current)) return current;
    for (const child of Object.values(current)) freeze(child);
    return Object.freeze(current);
  };
  return freeze(clone(value)) as DeepReadonly<T>;
}


export function codexRuntimeStatePath(configDir: string = getConfigDir()): string {
  return join(configDir, PERSIST_FILE);
}

export function displayCodexRuntimePath(command: string): string {
  if (command === "codex") return "codex";
  return redactUserPath(command);
}


export const execCodexFileAsync: RuntimeExecFileAsync = (file, args, options) =>
  new Promise((resolve, reject) => {
    if (options.signal?.aborted) { reject(new Error("Codex subprocess aborted")); return; }
    // execFile always pipes stdout/stderr; it takes no stdio option.
    // Own abort/deadline termination; execFile's built-in observer can settle the
    // callback while a SIGTERM-ignoring child is still alive.
    const { stdio: _stdio, signal: _signal, timeout: _timeout, ...execOptions } = options;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort = () => {};
    const finish = (error: Error | null, stdout = "") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
      if (error) reject(error); else resolve(stdout);
    };
    const child = execFile(file, args, execOptions, (error, stdout) => {
      if (error && child.exitCode === null && child.signalCode === null) stop(error);
      else finish(error, String(stdout));
    });
    const exited = new Promise<number>(resolveExit => {
      child.once("exit", code => resolveExit(code ?? 1));
      // A kill error is not exit proof; only failed spawn has no child to reap.
      child.once("error", () => { if (!child.pid) resolveExit(1); });
    });
    // A reaper owns actual exit independently of caller-facing promise settlement.
    let stopping = false;
    const stop = (error: Error) => {
      if (stopping) return;
      stopping = true;
      try { child.kill(); } catch { /* exit/error observation still owns reaping */ }
      child.stdout?.destroy();
      child.stderr?.destroy();
      void waitForSubprocessExit({ exited, kill: () => child.kill("SIGKILL") }, SUBPROCESS_KILL_GRACE_MS);
      finish(error);
    };
    abort = () => stop(new Error("Codex subprocess aborted"));
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.timeout > 0) {
      timer = setTimeout(() => stop(new Error("Codex subprocess deadline exceeded")), options.timeout);
      timer.unref?.();
    }
    if (options.signal?.aborted) abort();
  });


interface RankedCandidate {
  command: string;
  source: CodexRuntimeSource;
}

function sameRuntimeCommand(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/**
 * Rungs OpenCodex no longer lets the observed-runtime intersection remove, so a persisted
 * diagnostic naming only these describes a policy that is gone rather than a live restriction.
 * This is the single copy of the exemption: `catalog/effort.ts` imports it for the clamp
 * predicate, and a leftover file written before the exemption must not keep warning about
 * rungs the next sync will stop removing.
 */
export const UNCLAMPABLE_REASONING_EFFORTS: ReadonlySet<string> = new Set(["max", "ultra"]);

/** Removals that still describe a real restriction, ignoring rungs nothing clamps any more. */
export function liveRemovedEfforts(
  diagnostic: EffortClampDiagnostic | null | undefined,
): readonly string[] {
  if (!diagnostic) return [];
  return diagnostic.removedEfforts.filter(effort => !UNCLAMPABLE_REASONING_EFFORTS.has(effort));
}

/**
 * True when a persisted clamp diagnostic still applies to the currently selected runtime.
 *
 * Two ways a stored diagnostic stops describing reality:
 *
 * 1. Every rung it names is one nothing clamps any more, so the file is inert until the next
 *    sync unlinks it.
 * 2. The binary at that path was upgraded in place. Windows updates Codex without moving the
 *    executable, so path equality alone kept a 0.135.0 observation "current" for a 0.154.0
 *    runtime whose own bundled catalog carried the rungs the diagnostic claimed were missing.
 *    A known version mismatch therefore wins over a path match; an unknown version on either
 *    side stays conservative, because absence of a version is not evidence of an upgrade.
 */
export function effortClampAppliesToRuntime(
  diagnostic: EffortClampDiagnostic | null | undefined,
  runtime: Pick<ResolvedCodexRuntime, "command" | "version">,
): boolean {
  if (!diagnostic || liveRemovedEfforts(diagnostic).length === 0) return false;
  if (sameRuntimeCommand(diagnostic.runtimePath, runtime.command)) {
    if (diagnostic.runtimeVersion && runtime.version) {
      return diagnostic.runtimeVersion === runtime.version;
    }
    return true;
  }
  return Boolean(
    diagnostic.runtimeVersion
    && runtime.version
    && diagnostic.runtimeVersion === runtime.version,
  );
}

const RESOLVE_CACHE_MS = 15_000;
interface ResolveCacheMemo {
  readonly key: string;
  readonly at: number;
  readonly epoch: number;
  readonly valueIdentity: string;
  readonly value: DeepReadonly<ResolveCodexRuntimeResult>;
}

export type CodexRuntimeProcessCachePeek =
  | Readonly<{
      kind: "available";
      epoch: number;
      valueIdentity: string;
      value: DeepReadonly<ResolveCodexRuntimeResult>;
    }>
  | Readonly<{ kind: "unavailable"; epoch: number }>;

let resolveCacheEpoch = 0;
let resolveCache: ResolveCacheMemo | null = null;

/**
 * Memo for probeVersion === false resolves. Kept separate from resolveCache
 * because peekCodexRuntimeProcessCache is read by convergence and the bundled
 * catalog as "what runtime are we on". Publishing a null version there would
 * be read as "unknown version" and become process authority (issue 4458).
 */
interface DeferredResolveCacheMemo {
  readonly key: string;
  readonly at: number;
  readonly value: DeepReadonly<ResolveCodexRuntimeResult>;
}

let deferredResolveCache: DeferredResolveCacheMemo | null = null;

/**
 * Bumped whenever persisted runtime state is replaced or process authority is cleared.
 *
 * Consumers that memoize anything derived from `codex-runtime.json` — entitlement's client
 * version, for one — read this instead of a timestamp, so a runtime switch invalidates them at
 * the moment of the write rather than after a delay window. Exposed because the alternative was
 * a time-based guess that could answer under the previous version after the file had changed.
 */
export function codexRuntimeStateEpoch(): number {
  return resolveCacheEpoch;
}

function publishResolveCache(key: string, at: number, value: ResolveCodexRuntimeResult): void {
  const epoch = ++resolveCacheEpoch;
  resolveCache = {
    key,
    at,
    epoch,
    valueIdentity: `runtime:${epoch}`,
    value: cloneAndDeepFreeze(value),
  };
}

function clearResolveCache(): void {
  resolveCacheEpoch += 1;
  resolveCache = null;
  deferredResolveCache = null;
}

/** Clear process-local runtime authority without resolving a replacement. */
export function clearCodexRuntimeResolveCache(): void {
  clearResolveCache();
}

/**
 * Observe the successful process memo; never resolves or probes.
 *
 * An expired memo stays observable while an async refresh for the same inputs is in flight
 * and nothing has invalidated it since. The sync resolver used to hold the event loop for the
 * whole probe, so nothing could read in that window; with the refresh off the loop, dropping
 * the memo there would send catalog gather to the persisted runtime (or none) and have
 * convergence reject its process-local candidate every expiry. A published result or a clear
 * still retires it; the deferred selection never enters this memo (#4458).
 */
export function peekCodexRuntimeProcessCache(): CodexRuntimeProcessCachePeek {
  const memo = resolveCache;
  const refreshing = memo !== null
    && asyncResolveInflight !== null
    && asyncResolveInflight.key === memo.key
    && asyncResolveInflight.epoch === resolveCacheEpoch
    // An expired memo only stands in for a refresh of the same selection; an out-of-process
    // runtime switch changes the key without bumping the epoch.
    && resolveCacheKey({}) === memo.key;
  if (!memo || (Date.now() - memo.at >= RESOLVE_CACHE_MS && !refreshing)) {
    return Object.freeze({ kind: "unavailable" as const, epoch: resolveCacheEpoch });
  }
  return Object.freeze({
    kind: "available" as const,
    epoch: memo.epoch,
    valueIdentity: memo.valueIdentity,
    value: cloneAndDeepFreeze(memo.value),
  });
}

function persistedRuntimeCacheStamp(deps: ResolveCodexRuntimeDeps): string {
  // Include on-disk selection so doctor --fix in another process busts this memo.
  const configDir = deps.configDir ?? getConfigDir();
  const read = deps.readFileSync ?? ((path, encoding) => readFileSync(path, encoding));
  try {
    return read(codexRuntimeStatePath(configDir), "utf8");
  } catch {
    return "";
  }
}

function resolveCacheKey(deps: ResolveCodexRuntimeDeps): string | null {
  // Only memoize uninjected process-env resolves (settings/status hot paths).
  if (
    deps.signal
    || deps.arch
    || deps.execFileSync
    || deps.execFile
    || deps.existsSync
    || deps.readFileSync
    || deps.readBundleIdentifier
    || deps.macBundleTrustReason
    || deps.macBundleTrustReasonAsync
    || deps.executable
    || deps.realpath
    || deps.readdirSync
    || deps.statSync
    || deps.discoverWindowsStoreCodex
    || deps.discoverWindowsStoreCodexAsync
    || deps.configDir
    || deps.now
  ) {
    return null;
  }
  return codexRuntimeSelectionIdentity(deps);
}

/** Exec-free input identity, including pin changes made by another process. */
export function codexRuntimeSelectionIdentity(deps: ResolveCodexRuntimeDeps = {}): string {
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  return JSON.stringify({
    configDir: deps.configDir ?? getConfigDir(),
    cli: env.CODEX_CLI_PATH ?? "",
    path: env.PATH ?? "",
    platform,
    discover: deps.discoverAlternatives !== false,
    probeVersion: deps.probeVersion !== false,
    localAppData: (platform === "win32" ? windowsInstallRoot(env, "LOCALAPPDATA") : env.LOCALAPPDATA)?.trim() ?? "",
    appData: platform === "win32" ? windowsInstallRoot(env, "APPDATA") : undefined,
    homeDir: env.HOME?.trim() ?? "",
    userProfile: env.USERPROFILE?.trim() ?? "",
    // Linux discovery enumerates <CODEX_HOME>/bin/wsl, so the home is part of the key.
    codexHome: env.CODEX_HOME?.trim() ?? "",
    home: process.env.OPENCODEX_HOME ?? "",
    persisted: persistedRuntimeCacheStamp(deps),
  });
}

/**
 * Resolve the single Codex runtime OpenCodex should use for sync, clamp, and probes.
 */
export function resolveCodexRuntime(deps: ResolveCodexRuntimeDeps = {}): ResolveCodexRuntimeResult {
  const cacheKey = resolveCacheKey(deps);
  // A deferred selection has no validated version and must not publish into
  // runtime authority. peekCodexRuntimeProcessCache would otherwise report
  // "available" with version null, which catalog/convergence read as unknown.
  if (deps.probeVersion === false) {
    if (cacheKey
      && deferredResolveCache
      && deferredResolveCache.key === cacheKey
      && Date.now() - deferredResolveCache.at < RESOLVE_CACHE_MS) {
      return cloneAndDeepFreeze(deferredResolveCache.value);
    }

    const deferred = resolveCodexRuntimeUncached(deps);
    if (!cacheKey) return cloneAndDeepFreeze(deferred);
    deferredResolveCache = {
      key: cacheKey,
      at: Date.now(),
      value: cloneAndDeepFreeze(deferred),
    };
    return cloneAndDeepFreeze(deferredResolveCache.value);
  }

  if (cacheKey && resolveCache && resolveCache.key === cacheKey && Date.now() - resolveCache.at < RESOLVE_CACHE_MS) {
    return cloneAndDeepFreeze(resolveCache.value);
  }

  const result = resolveCodexRuntimeUncached(deps);
  if (cacheKey) {
    publishResolveCache(cacheKey, Date.now(), result);
    return cloneAndDeepFreeze(resolveCache!.value);
  }
  return cloneAndDeepFreeze(result);
}

interface AsyncRuntimeObservation {
  readonly result: ResolveCodexRuntimeResult;
  readonly inputs: string;
  readonly epoch: number | null;
}
let asyncResolveInflight: { key: string; epoch: number; promise: Promise<AsyncRuntimeObservation> } | null = null;

/**
 * resolveCodexRuntime for server request paths: same selection and process memo, but every
 * `codex --version` runs through async exec. The sync resolver blocked the whole proxy for
 * ~0.6s per memo expiry while the dashboard polled settings, stalling unrelated requests.
 */
export async function resolveCodexRuntimeAsync(
  deps: ResolveCodexRuntimeDeps = {},
): Promise<ResolveCodexRuntimeResult> {
  return cloneAndDeepFreeze((await resolveCodexRuntimeObservationAsync(deps)).result);
}

async function resolveCodexRuntimeObservationAsync(deps: ResolveCodexRuntimeDeps): Promise<AsyncRuntimeObservation> {
  const inputs = codexRuntimeSelectionIdentity(deps);
  const observed = (result: ResolveCodexRuntimeResult, epoch: number | null): AsyncRuntimeObservation => ({ result, inputs, epoch });
  // A deferred selection never execs, so the sync path is already nonblocking.
  if (deps.probeVersion === false) return observed(resolveCodexRuntime(deps), resolveCacheEpoch);
  const cacheKey = resolveCacheKey({ ...deps, signal: undefined });
  if (cacheKey && resolveCache && resolveCache.key === cacheKey && Date.now() - resolveCache.at < RESOLVE_CACHE_MS) {
    return observed(cloneAndDeepFreeze(resolveCache.value), resolveCacheEpoch);
  }
  const startedEpoch = resolveCacheEpoch;
  // A cancellable miss owns its probes; a warm memo remains usable without a new child.
  if (!cacheKey || deps.signal) {
    const result = await resolveCodexRuntimeUncachedAsync(deps);
    const current = !deps.signal?.aborted && resolveCacheEpoch === startedEpoch
      && codexRuntimeSelectionIdentity(deps) === inputs;
    if (current && cacheKey) publishResolveCache(cacheKey, Date.now(), result);
    return observed(result, current ? resolveCacheEpoch : null);
  }
  if (asyncResolveInflight?.key === cacheKey && asyncResolveInflight.epoch === startedEpoch) {
    return asyncResolveInflight.promise;
  }
  const promise = resolveCodexRuntimeUncachedAsync(deps).then(result => {
    // A persist or clear while the probes ran makes this answer the previous selection's;
    // publishing it would resurrect authority the write just revoked. Another process can also
    // rewrite codex-runtime.json without touching this epoch, so the key is read again too.
    if (resolveCacheEpoch === startedEpoch && resolveCacheKey(deps) === cacheKey) {
      publishResolveCache(cacheKey, Date.now(), result);
      return observed(result, resolveCacheEpoch);
    }
    return observed(result, null);
  }).finally(() => {
    if (asyncResolveInflight?.promise === promise) asyncResolveInflight = null;
  });
  asyncResolveInflight = { key: cacheKey, epoch: startedEpoch, promise };
  return promise;
}

/**
 * Stale-while-revalidate runtime read for hot UI paths; never waits on a probe.
 *
 * Returns the process memo when fresh, otherwise the last memo for the same inputs, and kicks
 * resolveCodexRuntimeAsync to refresh it. With no memo yet (cold start, or right after a runtime
 * switch cleared it) the answer is the exec-free deferred selection, so a version and
 * newerAvailable appear once the first background refresh lands.
 */
export function getCodexRuntimeSnapshot(): ResolveCodexRuntimeResult {
  const cacheKey = resolveCacheKey({});
  const memo = resolveCache?.key === cacheKey ? resolveCache : null;
  if (memo && Date.now() - memo.at < RESOLVE_CACHE_MS) return cloneAndDeepFreeze(memo.value);
  // A passive read (a Remote Link Child's, #6959) starts no version probes on this machine.
  if (!isPassiveRead()) resolveCodexRuntimeAsync().catch(() => { /* the next read retries */ });
  if (memo) return cloneAndDeepFreeze(memo.value);
  return resolveCodexRuntime({ discoverAlternatives: false, probeVersion: false });
}

/** Test-only: drop the short-lived process resolve cache. */
export function resetCodexRuntimeResolveCacheForTests(): void {
  clearCodexRuntimeResolveCache();
}

/** Test-only owner mutation seam; input is cloned and frozen before publication. */
export function setCodexRuntimeResolveCacheForTests(
  value: ResolveCodexRuntimeResult,
  deps: ResolveCodexRuntimeDeps = {},
): void {
  const key = resolveCacheKey(deps);
  if (!key) throw new TypeError("Injected runtime dependencies cannot populate the process memo.");
  publishResolveCache(key, Date.now(), value);
}

type ResolveStep =
  | { kind: "probe"; candidate: RankedCandidate }
  | { kind: "discover-windows-store" };

/**
 * Candidate ranking and selection, written once for both drivers: each yield hands a probe or
 * lazy Windows Store lookup to the caller, which sends back its outcome. The sync driver keeps
 * CLI behavior; the async one lets a server path resolve without blocking the event loop.
 */
interface CatalogDiscovery {
  valid: ResolvedCodexRuntime[];
  unverifiedInstall: boolean;
  trusted: (path: string) => boolean;
  proposed?: ResolvedCodexRuntime;
}

function* resolveCodexRuntimeSteps(
  deps: ResolveCodexRuntimeDeps,
  recovery?: CatalogDiscovery,
): Generator<ResolveStep, ResolveCodexRuntimeResult, VersionProbeResult | string | null> {
  const env = deps.env ?? process.env;
  const failures: RuntimeProbeFailure[] = [];
  const beforeFallback: RankedCandidate[] = [];

  const envPath = env.CODEX_CLI_PATH?.trim();
  if (envPath) beforeFallback.push({ command: envPath, source: "environment" });

  // Model a replacement as a discovery. It must never inherit the previous pin's trust or priority.
  const proposed = recovery?.proposed;
  const saved = proposed ? null : loadPersistedCodexRuntime(deps);
  const pinned = persistedCodexRuntimeIsPinned(saved);
  const persisted = proposed
    ? { command: proposed.command, selectedVersion: proposed.version, origin: "discovered" as const }
    : saved;
  if (persisted?.command) {
    beforeFallback.push({ command: persisted.command, source: "configured" });
  }

  if (!recovery) {
    for (const command of shimCandidates(deps)) {
      beforeFallback.push({ command, source: "shim" });
    }
    for (const command of pathCandidates(deps)) {
      beforeFallback.push({ command, source: "path" });
    }
  }
  // Exclude PATH-derived npm roots at the source. Copying env loses Windows' case-insensitive lookups.
  const installed = installedCodexCandidates(deps, !recovery);
  // Order by the generated app commands only: an established install path that links into the
  // app keeps its precedence, while identity and handover use the canonical classification.
  const appCommands = new Set(macCodexAppCommands(deps));
  const appCandidates = installed.filter(command => appCommands.has(command));
  for (const command of installed.filter(command => !appCommands.has(command))) {
    beforeFallback.push({ command, source: "installed" });
  }
  const afterStore: RankedCandidate[] = [];
  if (!recovery) afterStore.push({ command: "codex", source: "fallback" });
  for (const command of appCandidates) afterStore.push({ command, source: "installed" });

  const seen = new Set<string>();
  const valid: ResolvedCodexRuntime[] = recovery?.valid ?? [];
  const probedAppCommands = new Set<string>();
  // A caller that declined PATH-wide discovery normally gets the first valid
  // candidate and nothing else, which is right for a hot path and wrong for
  // exactly one arrangement: an unpinned persisted selection sitting in front of
  // a Codex App runtime that PATH never exposes.
  //
  // That arrangement is issue 4204. The catalog's bundled loader passes
  // discoverAlternatives: false, so it stopped at a still-runnable codex-cli
  // 0.135.0 and derived the reasoning ladder from it while the Desktop app was
  // running 0.153.4 out of LOCALAPPDATA. Nothing downstream could notice,
  // because the newer runtime was never probed.
  //
  // So the early stop keeps skipping PATH — which is the expensive part, 100+
  // launcher probes on a dev machine — but still probes the `installed` roots,
  // a bounded set with one entry per Codex App version directory. A pinned
  // record skips even that: the operator's choice is not up for revision, and
  // there is then nothing to compare it against.
  const persistedIsUnpinned = Boolean(persisted?.command) && !pinned;
  // Lowercase keys, like `seen`: a case-only PATH spelling must match the conventional one.
  const persistentUpgrades = new Set<string>();
  function* probeCandidate(candidate: RankedCandidate, forceProbe = false): Generator<ResolveStep, void, VersionProbeResult | string | null> {
    // Deferred resolution accepts the bare fallback without proving it exists; when a verified
    // app CLI is present it must not preempt that app. Other platforms keep the old behaviour.
    if (candidate.source === "fallback" && deps.probeVersion === false && appCandidates.length > 0) return;
    const key = candidate.command.toLowerCase();
    if (seen.has(key)) return;
    if (
      !forceProbe
      && deps.discoverAlternatives === false
      && valid.length > 0
      && !(persistedIsUnpinned && candidate.source === "installed" && !macCodexAppBundleFor(candidate.command, deps))
      && !persistentUpgrades.has(key)
    ) {
      return;
    }
    seen.add(key);
    if (recovery) {
      const explicitPin = candidate.source === "configured" && pinned;
      if (!isAbsolute(candidate.command) || (!explicitPin && !recovery.trusted(candidate.command))) {
        // An excluded incumbent has no known upgrade floor. Only a missing absolute path
        // can be treated as gone. Priority-only checks also guard against unseen upgrades.
        const relevant = candidate.source === "configured"
          || (deps.discoverAlternatives === false && candidate.source === "installed");
        if (relevant && (!isAbsolute(candidate.command) || (deps.existsSync ?? existsSync)(candidate.command))) {
          recovery.unverifiedInstall = true;
        }
        return;
      }
    }
    const probed = (yield { kind: "probe", candidate }) as VersionProbeResult;
    if (!probed.ok) {
      if (recovery && candidate.source === "configured" && !pinned && probed.reason !== PATH_MISSING_REASON) {
        recovery.unverifiedInstall = true;
      }
      failures.push({ command: candidate.command, source: candidate.source, reason: probed.reason });
      return;
    }
    valid.push({ command: candidate.command, version: probed.version, source: candidate.source });
    // Keep the actual executed target's classification, including a bare PATH alias.
    // Deferred candidates have no version and cannot trigger a version-based takeover.
    if (probed.macAppBundle) probedAppCommands.add(candidate.command);

    // A stale non-app discovery can strip Persistent from Desktop's shared catalog.
    // Only in that case, extend this scan with the nested executable: the usual shell
    // launcher may lack its own signature. Leave first-time discovery and bare fallback
    // untouched. The same target may already be queued on PATH ahead of the added entry.
    if ((deps.platform ?? process.platform) === "darwin" && valid.length === 1
      && candidate.source === "configured" && persisted?.origin === "discovered"
      && !probed.macAppBundle && probed.version !== null && !codexVersionSupportsPersistent(probed.version)) {
      for (const bundle of macCodexAppBundles(deps)) {
        const command = bundle + "/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex";
        if (!(deps.existsSync ?? existsSync)(command)) continue;
        persistentUpgrades.add(command.toLowerCase());
        afterStore.push({ command, source: "installed" });
      }
    }
  }

  for (const candidate of beforeFallback) yield* probeCandidate(candidate);

  // Lazy Windows Store discovery (#9669): skip spawning PowerShell on fast-path hits
  // (valid CODEX_CLI_PATH, pinned selection, or PATH when discoverAlternatives is false)
  // and on deferred exec-free probes.
  const envOverrideValid = Boolean(
    envPath && valid.some(item => sameRuntimeCommand(item.command, envPath) && item.source === "environment"),
  );
  const shouldDiscoverWindowsStore = (deps.platform ?? process.platform) === "win32"
    && deps.probeVersion !== false
    && (
      deps.discoverAlternatives !== false
      || (!envOverrideValid && (valid.length === 0 || persistedIsUnpinned || valid[0]?.source === "installed"))
    );
  if (shouldDiscoverWindowsStore) {
    const storeCommand = (yield { kind: "discover-windows-store" }) as string | null;
    if (storeCommand) {
      yield* probeCandidate({ command: storeCommand, source: "installed" }, true);
    }
  }

  for (const candidate of afterStore) yield* probeCandidate(candidate);

  if (valid.length === 0) {
    return {
      runtime: { command: "codex", version: null, source: "fallback" },
      failures,
    };
  }

  // Prefer first valid in priority order (environment → configured → shim → path → installed → fallback).
  let selected = valid[0]!;
  let replacedConfigured: ResolveCodexRuntimeResult["replacedConfigured"];
  let supersededDiscovered: ResolveCodexRuntimeResult["supersededDiscovered"];

  const envValid = envPath
    ? valid.find(item => sameRuntimeCommand(item.command, envPath) && item.source === "environment")
    : undefined;
  if (envValid) selected = envValid;

  const strictlyNewerCandidate = (
    current: ResolvedCodexRuntime,
    pool: readonly ResolvedCodexRuntime[],
  ): ResolvedCodexRuntime | undefined => pool
    .filter(item =>
      !sameRuntimeCommand(item.command, current.command)
      // Only a stale discovery that probed valid fills persistentUpgrades (see above).
      && (!probedAppCommands.has(item.command)
        || (persistentUpgrades.has(item.command.toLowerCase()) && codexVersionSupportsPersistent(item.version)))
      && typeof item.version === "string"
      && typeof current.version === "string"
      && compareCodexVersions(item.version, current.version) > 0)
    .sort((a, b) => compareCodexVersions(b.version, a.version))[0];

  if (persisted?.command) {
    const configuredStillValid = valid.some(item => sameRuntimeCommand(item.command, persisted.command));
    // Only emit replacement diagnostics when we actually searched alternatives or
    // the preferred configured runtime was probed and rejected.
    const configuredRejected = failures.some(item => sameRuntimeCommand(item.command, persisted.command));
    if (!configuredStillValid && (configuredRejected || deps.discoverAlternatives !== false) && !envValid) {
      replacedConfigured = {
        from: {
          command: persisted.command,
          version: persisted.selectedVersion ?? null,
          source: "configured",
        },
        reason: failures.find(item => sameRuntimeCommand(item.command, persisted.command))?.reason
          ?? "configured runtime is no longer valid",
      };
      // When the configured path expires (e.g. a Microsoft Store package update removing the old
      // versioned directory, #9669, or a pinned release directory deleted by an update), prefer a
      // strictly newer probed candidate over an older leftover PATH/LocalAppData binary. A pin that
      // cannot run any more no longer expresses a choice between runnable runtimes.
      const newerReplacement = strictlyNewerCandidate(selected, valid);
      if (newerReplacement) selected = newerReplacement;
    } else if (!envValid && configuredStillValid) {
      // Stick to configured even when a later PATH entry is also valid.
      selected = valid.find(item => sameRuntimeCommand(item.command, persisted.command)) ?? selected;
      // An explicit pin is the user's decision and this change must never
      // silently replace it — issue 4204 says so in as many words. Stick.
      // An unpinned record (missing origin, or origin "discovered") may hand
      // over to a strictly newer valid candidate. Unknown (null) versions on
      // either side are not evidence of an upgrade: compareCodexVersions treats
      // null as less-than, which would otherwise make any known alternative
      // look newer than a deferred probe. probeVersion === false yields null
      // everywhere, so the comparison cannot fire there; equal versions stick.
      if (!pinned) {
        const newerDiscovered = strictlyNewerCandidate(selected, valid);
        if (newerDiscovered) {
          supersededDiscovered = {
            from: selected,
            to: newerDiscovered,
            reason: `discovered runtime ${selected.version} superseded by newer runtime ${newerDiscovered.version}`,
          };
          selected = newerDiscovered;
        }
      }
    }
  }

  if (!envValid && selected.source === "installed" && (deps.platform ?? process.platform) === "win32") {
    const newerInstalled = strictlyNewerCandidate(
      selected,
      valid.filter(item => item.source === "installed"),
    );
    if (newerInstalled) selected = newerInstalled;
  }

  const newerAvailable = valid
    .filter(item => !sameRuntimeCommand(item.command, selected.command))
    .sort((a, b) => compareCodexVersions(b.version, a.version))[0];
  const newer =
    newerAvailable && compareCodexVersions(newerAvailable.version, selected.version) > 0
      ? newerAvailable
      : undefined;

  return {
    runtime: selected,
    failures,
    replacedConfigured,
    supersededDiscovered,
    newerAvailable: newer,
  };
}

function resolveCodexRuntimeUncached(deps: ResolveCodexRuntimeDeps = {}, recovery?: CatalogDiscovery): ResolveCodexRuntimeResult {
  const steps = resolveCodexRuntimeSteps(deps, recovery);
  let step = steps.next();
  while (!step.done) {
    const answer = step.value.kind === "discover-windows-store"
      ? discoverWindowsStoreCodexSync(deps)
      : probeVersion(step.value.candidate.command, deps);
    step = steps.next(answer);
  }
  return step.value;
}

/** Catalog recovery and its final priority check share the same pre-probe boundary. */
export function discoverCodexRuntimeCandidates(deps: ResolveCodexRuntimeDeps = {},
  trusted = codexLaunchProjectAliasIsOwned, discoverAlternatives = true, proposed?: ResolvedCodexRuntime): {
    result: ResolveCodexRuntimeResult; valid: ResolvedCodexRuntime[]; unverifiedInstall: boolean;
  } {
  const recovery: CatalogDiscovery = { valid: [], trusted, unverifiedInstall: false, proposed };
  const result = resolveCodexRuntimeUncached({ ...deps, discoverAlternatives, probeVersion: true }, recovery);
  return { result, valid: recovery.valid, unverifiedInstall: recovery.unverifiedInstall };
}

async function resolveCodexRuntimeUncachedAsync(deps: ResolveCodexRuntimeDeps): Promise<ResolveCodexRuntimeResult> {
  const steps = resolveCodexRuntimeSteps(deps);
  let step = steps.next();
  while (!step.done) {
    if (deps.signal?.aborted) throw new Error("Codex runtime resolution aborted");
    const answer = step.value.kind === "discover-windows-store"
      ? await discoverWindowsStoreCodexAsync(deps, execCodexFileAsync)
      : await probeVersionAsync(step.value.candidate.command, deps);
    if (deps.signal?.aborted) throw new Error("Codex runtime resolution aborted");
    step = steps.next(answer);
  }
  return step.value;
}

/** Resolve and persist a successful selection (unless source is ephemeral fallback-only with no path). */
export function resolveAndPersistCodexRuntime(
  deps: ResolveCodexRuntimeDeps = {},
): ResolveCodexRuntimeResult {
  const result = resolveCodexRuntime(deps);
  return persistResolvedCodexRuntime(result, deps);
}

/** Same selection/persistence as the CLI driver, with stale async results rejected. */
export async function resolveAndPersistCodexRuntimeAsync(
  deps: ResolveCodexRuntimeDeps = {},
  isCurrent: () => boolean = () => true,
): Promise<ResolveCodexRuntimeResult | null> {
  if (deps.signal?.aborted) return null;
  let observation: AsyncRuntimeObservation;
  try { observation = await resolveCodexRuntimeObservationAsync(deps); }
  catch (error) {
    if (deps.signal?.aborted) return null;
    throw error;
  }
  if (deps.signal?.aborted || !isCurrent() || observation.epoch === null || observation.epoch !== resolveCacheEpoch
    || observation.inputs !== codexRuntimeSelectionIdentity(deps)) return null;
  if (deps.signal?.aborted) return null;
  if (resolvedRuntimeMutation(observation.result, deps) === null) return cloneAndDeepFreeze(observation.result);
  try {
    return await withCodexCliSelectionParentWriteAsync(() => {
      // Admission can await Windows ACL subprocesses. Re-prove all selection
      // inputs after that await, in the same turn as the persisted mutation.
      if (deps.signal?.aborted || !isCurrent() || observation.epoch !== resolveCacheEpoch
        || observation.inputs !== codexRuntimeSelectionIdentity(deps)) return null;
      return cloneAndDeepFreeze(persistResolvedCodexRuntime(observation.result, deps));
    }, deps);
  } catch (error) {
    if (deps.signal?.aborted) return null;
    if (error instanceof CodexCliSelectionMutationBusyError) {
      // A recovery denial also followed an await. Never return the obsolete
      // selection as a usable result merely because no commit callback ran.
      if (!isCurrent() || observation.epoch !== resolveCacheEpoch
        || observation.inputs !== codexRuntimeSelectionIdentity(deps)) return null;
      if (observation.result.runtime.source !== "fallback") {
        return cloneAndDeepFreeze({ ...observation.result, persistError: error.message });
      }
    }
    throw error;
  }
}

function resolvedRuntimeMutation(result: ResolveCodexRuntimeResult, deps: ResolveCodexRuntimeDeps): "persist" | "clear" | null {
  const persisted = loadPersistedCodexRuntime(deps);
  const unchanged = persisted !== null && persisted.command === result.runtime.command
    && persisted.source === result.runtime.source && (persisted.selectedVersion ?? null) === (result.runtime.version ?? null);
  if (result.runtime.command && result.runtime.source !== "fallback" && !unchanged) return "persist";
  if (result.runtime.source === "fallback" && persisted?.command && result.failures.some(failure =>
    failure.command.trim() === persisted.command.trim() && failure.reason === PATH_MISSING_REASON)) return "clear";
  return null;
}

function persistResolvedCodexRuntime(
  result: ResolveCodexRuntimeResult,
  deps: ResolveCodexRuntimeDeps,
): ResolveCodexRuntimeResult {
  // Only WRITE when the selection actually changed. persistCodexRuntime() clears the
  // in-process resolve memo and persistedRuntimeCacheStamp() folds `updatedAt` into the
  // cache key, so an unconditional rewrite made every caller re-run the ~1s
  // `codex --version` probe even when the resolved runtime was byte-identical.
  const persistedRuntime = loadPersistedCodexRuntime(deps);
  const selectionUnchanged = persistedRuntime !== null
    && persistedRuntime.command === result.runtime.command
    && persistedRuntime.source === result.runtime.source
    && (persistedRuntime.selectedVersion ?? null) === (result.runtime.version ?? null);
  if (result.runtime.command && result.runtime.source !== "fallback" && !selectionUnchanged) {
    try {
      // Refreshing a version or source for the same command must not turn a pin into a discovery.
      const keepPin = persistedRuntime?.origin === "pinned" && persistedRuntime.command === result.runtime.command;
      persistCodexRuntime(result.runtime, deps, keepPin ? "pinned" : "discovered");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const persistError = redactUserPath(redactSecretString(message)).slice(0, 200);
      console.warn(`[opencodex] Failed to persist Codex runtime selection: ${persistError}`);
      return cloneAndDeepFreeze({ ...result, persistError });
    }
  }
  // A pin whose path has vanished must be RETIRED, not merely skipped. A Codex App update
  // replaces the hashed plugin directory the pin names, the probe rejects it with
  // "path does not exist", nothing else resolves, and the selection degrades to `fallback` —
  // which the write guard above declines. The dead entry then survived every later resolve
  // and each one re-probed a path that cannot exist (#4035). Bound narrowly: only when the
  // degraded result is `fallback`, only for the persisted command, and only for the
  // path-does-not-exist rejection, so a present-but-unusable binary is left for the operator.
  else if (result.runtime.source === "fallback" && persistedRuntime?.command) {
    const pinVanished = result.failures.some(
      // Exact comparison, not `sameRuntimeCommand`: that helper lowercases, and on a
      // case-sensitive filesystem `/plugins/Codex` and `/plugins/codex` are different
      // files. A missing lowercase path must not retire a live uppercase pin.
      failure => failure.command.trim() === persistedRuntime.command.trim()
        && failure.reason === PATH_MISSING_REASON,
    );
    if (pinVanished) clearPersistedCodexRuntime(deps);
  }
  return result;
}

export function formatRuntimeLogLine(runtime: ResolvedCodexRuntime): string {
  const path = displayCodexRuntimePath(runtime.command);
  return `[opencodex] Codex runtime: ${path} (version=${runtime.version ?? "unknown"}, source=${runtime.source})`;
}

export function formatClampLogLines(diagnostic: EffortClampDiagnostic): string[] {
  const efforts = diagnostic.removedEfforts.join(", ");
  return [
    `[opencodex] Removed unsupported reasoning efforts: ${efforts}`,
  ];
}

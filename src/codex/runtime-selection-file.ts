/**
 * Persisted Codex runtime selection file.
 *
 * Probing and candidate ranking stay in runtime.ts, which re-exports these readers and writers.
 */
import { mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { atomicWriteFile, getConfigDir } from "../config";
import { withConfigWriteLock } from "./config-write-lock";
import {
  beginCodexCliSelectionParentWrite,
  withCodexCliSelectionParentWriteAsync,
  CodexCliSelectionMutationBusyError,
} from "./cli-update-selection-gate";
import {
  clearCodexRuntimeResolveCache,
  cloneAndDeepFreeze,
  codexRuntimeStatePath,
  displayCodexRuntimePath,
  type CodexRuntimePinOrigin,
  type CodexRuntimeSource,
  type DeepReadonly,
  type PersistedCodexRuntimeState,
  type ResolveCodexRuntimeDeps,
  type ResolvedCodexRuntime,
} from "./runtime";

function isCodexRuntimeSource(value: unknown): value is CodexRuntimeSource {
  return value === "environment"
    || value === "configured"
    || value === "shim"
    || value === "installed"
    || value === "path"
    || value === "fallback";
}

function isCodexRuntimePinOrigin(value: unknown): value is CodexRuntimePinOrigin {
  return value === "pinned" || value === "discovered";
}

/** Parse already-observed runtime-selection bytes without consulting the filesystem. */
export function parsePersistedCodexRuntime(
  bytes: string | Uint8Array,
): DeepReadonly<PersistedCodexRuntimeState> | null {
  try {
    const text = typeof bytes === "string" ? bytes : Buffer.from(bytes).toString("utf8");
    const raw = JSON.parse(text) as Partial<PersistedCodexRuntimeState>;
    if (raw.version !== 1 || typeof raw.command !== "string" || !raw.command.trim()) return null;
    if (!isCodexRuntimeSource(raw.source) || typeof raw.updatedAt !== "string") return null;
    if (raw.selectedVersion !== undefined
      && raw.selectedVersion !== null
      && typeof raw.selectedVersion !== "string") return null;
    // Absent origin is legal (pre-field files). A present value that is neither
    // literal makes the whole record invalid, same as every other field.
    if (raw.origin !== undefined && !isCodexRuntimePinOrigin(raw.origin)) return null;
    return cloneAndDeepFreeze(raw as PersistedCodexRuntimeState);
  } catch {
    return null;
  }
}

export function loadPersistedCodexRuntime(
  deps: ResolveCodexRuntimeDeps = {},
): DeepReadonly<PersistedCodexRuntimeState> | null {
  const configDir = deps.configDir ?? getConfigDir();
  const read = deps.readFileSync ?? ((path, encoding) => readFileSync(path, encoding));
  try {
    return parsePersistedCodexRuntime(read(codexRuntimeStatePath(configDir), "utf8"));
  } catch {
    return null;
  }
}

/**
 * True only when the operator intentionally pinned this runtime.
 *
 * A record with no origin is NOT pinned: every such file predates this field
 * and was written by resolveAndPersistCodexRuntime, which is auto-discovery.
 * Reading a missing origin as an intentional pin would leave issue 4204
 * unfixed on exactly the installs that have it — the still-runnable 0.135.0
 * CLI that kept winning over a 0.153.4 Desktop runtime sitting right there.
 */
export function persistedCodexRuntimeIsPinned(
  state: DeepReadonly<PersistedCodexRuntimeState> | null | undefined,
): boolean {
  return state?.origin === "pinned";
}

/**
 * Persist the selected Codex runtime.
 *
 * `origin` defaults to "pinned" ON PURPOSE: a direct call is a deliberate
 * selection. src/cli/doctor.ts calls this from `doctor --fix`. The automatic
 * discovery path is resolveAndPersistCodexRuntime, which passes "discovered"
 * explicitly. Flipping the default would make doctor --fix look like an
 * accident, and a later resolve would silently replace the operator's choice
 * (issue 4204).
 */
export function persistCodexRuntime(
  runtime: ResolvedCodexRuntime,
  deps: ResolveCodexRuntimeDeps = {},
  origin: CodexRuntimePinOrigin = "pinned",
): void {
  withSelectionWrite(deps, () => writeCodexRuntimeSelection(runtimeSelectionBytes(runtime, deps, origin), deps));
}

/** The worker gate and the advisory file lock protect different sets of writers. */
function withSelectionWrite<T>(deps: ResolveCodexRuntimeDeps, commit: () => T, onMissingParent?: () => T): T {
  // A cli-update worker holds the shared selection gate from its final process
  // scan through its installer spawn; this write must not slip into that
  // window, so a held gate is an immediate busy rather than a wait. Checked
  // BEFORE the mkdir and the resolve-cache invalidation so a busy refusal
  // changes nothing at all.
  const selectionWrite = beginCodexCliSelectionParentWrite(deps.configDir);
  if (!selectionWrite.entered) throw new CodexCliSelectionMutationBusyError();
  try {
    const dir = deps.configDir ?? getConfigDir();
    if (!onMissingParent) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const result = withConfigWriteLock(codexRuntimeStatePath(dir), commit);
    if (result.ok) return result.value;
    if (result.error === "locked") throw new CodexCliSelectionMutationBusyError();
    if (onMissingParent && result.error === "missing-parent") return onMissingParent();
    throw new Error("Cannot lock the Codex runtime selection file.");
  } finally {
    selectionWrite.exit();
  }
}

function runtimeSelectionBytes(runtime: ResolvedCodexRuntime, deps: ResolveCodexRuntimeDeps, origin: CodexRuntimePinOrigin): string {
  const payload: PersistedCodexRuntimeState = {
    version: 1,
    command: runtime.command,
    source: runtime.source,
    selectedVersion: runtime.version,
    updatedAt: new Date((deps.now ?? Date.now)()).toISOString(),
    origin,
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

function writeCodexRuntimeSelection(bytes: string | null, deps: ResolveCodexRuntimeDeps): void {
  const configDir = deps.configDir ?? getConfigDir();
  // Invalidate process authority before the persisted replacement is visible.
  clearCodexRuntimeResolveCache();
  if (bytes === null) unlinkSync(codexRuntimeStatePath(configDir));
  else atomicWriteFile(codexRuntimeStatePath(configDir), bytes);
}

export interface CodexRuntimeSelectionStamp { readonly bytes: string | null; readonly envPath: string | undefined }

/** Capture bytes and override before the probes so a later writer cannot be overwritten. */
export function observeCodexRuntimeSelection(deps: ResolveCodexRuntimeDeps = {}): CodexRuntimeSelectionStamp {
  const read = deps.readFileSync ?? ((path: string, encoding: "utf8") => readFileSync(path, encoding));
  let bytes: string | null;
  try { bytes = read(codexRuntimeStatePath(deps.configDir ?? getConfigDir()), "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    bytes = null;
  }
  return { bytes, envPath: (deps.env ?? process.env).CODEX_CLI_PATH };
}

export type RestoreRuntimeSelection = () => boolean;

export function persistCodexRuntimeIfUnchanged(runtime: ResolvedCodexRuntime, observed: CodexRuntimeSelectionStamp,
  deps: ResolveCodexRuntimeDeps = {}, origin: CodexRuntimePinOrigin = "pinned", confirmSaved?: () => boolean,
  onConfirmed?: (restore: RestoreRuntimeSelection) => void): boolean {
  return withSelectionWrite(deps, () => {
    const bytes = runtimeSelectionBytes(runtime, deps, origin);
    const current = observeCodexRuntimeSelection(deps);
    if (current.bytes !== observed.bytes || current.envPath !== observed.envPath) return false;
    writeCodexRuntimeSelection(bytes, deps);
    if (!confirmSaved) return true;
    // Keep both locks through confirmation and rollback. A non-cooperating writer can
    // still change the selection, so undo only our exact write on rejection or exception.
    let accepted = false;
    try {
      const saved = observeCodexRuntimeSelection(deps);
      accepted = saved.bytes === bytes && saved.envPath === observed.envPath && confirmSaved();
    } finally {
      const after = observeCodexRuntimeSelection(deps);
      if (after.bytes !== bytes) accepted = false;
      else if (!accepted || after.envPath !== observed.envPath) {
        writeCodexRuntimeSelection(observed.bytes, deps);
        accepted = false;
      }
    }
    // Publication can fail after the CLI probe. Give the publisher a one-shot
    // restore for this exact write without holding either lock across its awaits.
    if (accepted && onConfirmed && bytes !== observed.bytes) {
      let used = false;
      const target = { configDir: deps.configDir ?? getConfigDir() };
      onConfirmed(() => {
        if (used) return false;
        used = true;
        return withSelectionWrite(target, () => {
          if (observeCodexRuntimeSelection(target).bytes !== bytes) return false;
          writeCodexRuntimeSelection(observed.bytes, target);
          return true;
        });
      });
    }
    return accepted;
  });
}

/**
 * Delete `codex-runtime.json`. Used to retire a pin whose path no longer exists, so a
 * later resolve stops re-probing it (#4035).
 *
 * Invalidates the process resolve memo the same way `persistCodexRuntime` does: the memo
 * folds the persisted `updatedAt` into its key, and a removed file has no stamp to fold.
 */
export function clearPersistedCodexRuntime(deps: ResolveCodexRuntimeDeps = {}): void {
  // Same gate as persistCodexRuntime, checked before the cache invalidation
  // and outside the swallowing catch: a busy refusal must stay an error, not
  // become a silent "already removed".
  withSelectionWrite(deps, () => {
    const configDir = deps.configDir ?? getConfigDir();
    clearCodexRuntimeResolveCache();
    try {
      unlinkSync(codexRuntimeStatePath(configDir));
    } catch (error) {
      // An already-missing file is the success case: the pin is gone, which is the point.
      // Anything else means the pin SURVIVES and stays authoritative, so every later
      // resolve re-probes the same dead path — #4035 unfixed, silently. Say so once.
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT") return;
      console.warn(
        `[opencodex] Could not remove the stale Codex runtime pin at ${displayCodexRuntimePath(codexRuntimeStatePath(configDir))}`
        + ` (${code ?? "unknown error"}). It will be re-probed until the file is removed.`,
      );
    }
  }, clearCodexRuntimeResolveCache);
}

export async function persistCodexRuntimeAsync(runtime: ResolvedCodexRuntime, deps: ResolveCodexRuntimeDeps = {},
  origin: CodexRuntimePinOrigin = "pinned"): Promise<void> {
  await withCodexCliSelectionParentWriteAsync(() => persistCodexRuntime(runtime, deps, origin), deps);
}
export async function clearPersistedCodexRuntimeAsync(deps: ResolveCodexRuntimeDeps = {}): Promise<void> {
  await withCodexCliSelectionParentWriteAsync(() => clearPersistedCodexRuntime(deps), deps);
}


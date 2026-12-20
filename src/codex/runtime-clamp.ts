/**
 * Effort-clamp observation file and whether a stored diagnostic still applies.
 *
 * The runtime module re-exports these so existing callers keep one import.
 */
import { mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile, getConfigDir } from "../config";
import { sameRuntimeCommand, type EffortClampDiagnostic, type ResolveCodexRuntimeDeps, type ResolvedCodexRuntime } from "./runtime";

const CLAMP_PERSIST_FILE = "codex-runtime-clamp.json";

export function codexRuntimeClampStatePath(configDir: string = getConfigDir()): string {
  return join(configDir, CLAMP_PERSIST_FILE);
}

interface PersistedClampState extends EffortClampDiagnostic {
  version: 1;
  updatedAt: string;
}

interface LoadedEffortClampDiagnostic {
  runtimePath: string;
  runtimeVersion: string | null;
  removedEfforts: string[];
  affectedModels: string[];
}

export function loadLastEffortClamp(
  deps: ResolveCodexRuntimeDeps = {},
): LoadedEffortClampDiagnostic | null {
  const configDir = deps.configDir ?? getConfigDir();
  const read = deps.readFileSync ?? ((path, encoding) => readFileSync(path, encoding));
  try {
    const raw = JSON.parse(read(codexRuntimeClampStatePath(configDir), "utf8")) as PersistedClampState;
    if (raw?.version !== 1 || !Array.isArray(raw.removedEfforts)) return null;
    return {
      runtimePath: typeof raw.runtimePath === "string" ? raw.runtimePath : "codex",
      runtimeVersion: typeof raw.runtimeVersion === "string" ? raw.runtimeVersion : null,
      removedEfforts: raw.removedEfforts.filter((item): item is string => typeof item === "string"),
      affectedModels: Array.isArray(raw.affectedModels)
        ? raw.affectedModels.filter((item): item is string => typeof item === "string")
        : [],
    };
  } catch {
    return null;
  }
}

/** Return whether a nonempty observation changed, so catalog notices share persistence's identity. */
export function persistEffortClamp(
  diagnostic: EffortClampDiagnostic | null,
  deps: ResolveCodexRuntimeDeps = {},
): boolean {
  const configDir = deps.configDir ?? getConfigDir();
  const path = codexRuntimeClampStatePath(configDir);
  if (!diagnostic || diagnostic.removedEfforts.length === 0) {
    try {
      unlinkSync(path);
    } catch {
      /* absent is fine */
    }
    return false;
  }
  // This is an observation, not a heartbeat: rewriting updatedAt on every sync both churns disk
  // and makes identical clamps look new after restart. Compare sets, not catalog enumeration order.
  const previous = loadLastEffortClamp(deps);
  const setKey = (values: readonly string[]) => JSON.stringify([...new Set(values)].sort());
  if (previous && previous.runtimePath === diagnostic.runtimePath
    && previous.runtimeVersion === diagnostic.runtimeVersion
    && setKey(previous.removedEfforts) === setKey(diagnostic.removedEfforts)
    && setKey(previous.affectedModels) === setKey(diagnostic.affectedModels)) return false;
  const payload: PersistedClampState = {
    version: 1,
    updatedAt: new Date((deps.now ?? Date.now)()).toISOString(),
    runtimePath: diagnostic.runtimePath,
    runtimeVersion: diagnostic.runtimeVersion,
    removedEfforts: diagnostic.removedEfforts,
    affectedModels: diagnostic.affectedModels,
  };
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  atomicWriteFile(path, `${JSON.stringify(payload, null, 2)}\n`);
  return true;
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


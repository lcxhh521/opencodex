/**
 * Persistence for the Codex runtime effort-clamp observation.
 *
 * The runtime module re-exports these so existing callers keep one import.
 */
import { mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile, getConfigDir } from "../config";
import type { EffortClampDiagnostic, ResolveCodexRuntimeDeps } from "./runtime";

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

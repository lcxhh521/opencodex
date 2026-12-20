/**
 * Ask one Codex command for its version, without choosing which command to run.
 *
 * runtime.ts re-imports these probes. A deferred resolve never calls them.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isSpawnableCodexCandidate } from "./exec-invocation";
import {
  CodexExecTrustError,
  validatedCodexExecTarget,
  validatedCodexExecTargetAsync,
} from "./exec-boundary";
import type { SpawnInvocation } from "../lib/win-exec";
import { redactSecretString, redactUserPath } from "../lib/redact";
import { parseCodexVersionOutput } from "./runtime-version";
import {
  CODEX_PROGRAM_NOT_FOUND_REASON,
  PATH_MISSING_REASON,
  execCodexFileAsync,
  macCodexAppIdentityMatches,
  type ResolveCodexRuntimeDeps,
  type RuntimeExecFile,
} from "./runtime";

export type VersionProbeResult = { ok: true; version: string | null; macAppBundle?: boolean } | { ok: false; reason: string };

/** Checks that need no exec; a non-null answer settles the candidate without running `--version`. */
function versionProbePrecheck(command: string, deps: ResolveCodexRuntimeDeps): VersionProbeResult | null {
  const platform = deps.platform ?? process.platform;
  if (command.includes("/") || command.includes("\\") || /^[A-Za-z]:/.test(command)) {
    const exists = deps.existsSync ?? existsSync;
    if (!exists(command)) return { ok: false, reason: PATH_MISSING_REASON };
    if (!isSpawnableCodexCandidate(command, platform)) {
      return { ok: false, reason: "not a spawnable Codex launcher on this platform" };
    }
  }
  // The prompt probe needs a spawnable candidate, not a version. Running
  // `codex --version` here is ~1s of blocking exec per candidate; on the
  // dashboard probe that cost made Windows report Codex as missing even when
  // the App install was sitting under LOCALAPPDATA/OpenAI/Codex/bin (issue 4458).
  if (!macCodexAppIdentityMatches(command, deps)) {
    return { ok: false, reason: "Codex app bundle identity mismatch or unavailable" };
  }
  if (deps.probeVersion === false) return { ok: true, version: null };
  return null;
}

/** The sync and async probes differ only in which exec-boundary check builds this invocation. */
function codexExecBoundaryDeps(deps: ResolveCodexRuntimeDeps) {
  return {
    env: deps.env,
    platform: deps.platform,
    exists: deps.existsSync,
    executable: deps.executable,
    realpath: deps.realpath,
    macBundleTrustReason: deps.macBundleTrustReason,
  };
}

function versionProbeInvocation(deps: ResolveCodexRuntimeDeps, probeHome: string, invocation: SpawnInvocation) {
  return {
    file: invocation.file,
    args: invocation.args,
    options: {
      encoding: "utf8" as const,
      stdio: ["ignore", "pipe", "ignore"] as ["ignore", "pipe", "ignore"],
      timeout: 8_000,
      windowsHide: true,
      env: { ...(deps.env ?? process.env), CODEX_HOME: probeHome },
      ...invocation.options,
    },
  };
}

function versionProbeOutput(output: string, macAppBundle: boolean): VersionProbeResult {
  const version = parseCodexVersionOutput(output);
  if (!version) return { ok: false, reason: "unrecognized --version output" };
  return { ok: true, version, macAppBundle };
}

function versionProbeError(error: unknown, probeHome: string | undefined): VersionProbeResult {
  if (!probeHome) return { ok: false, reason: "probe sandbox unavailable" };
  if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
    return { ok: false, reason: CODEX_PROGRAM_NOT_FOUND_REASON };
  }
  const message = error instanceof Error ? error.message : String(error);
  const redacted = redactUserPath(redactSecretString(message)).slice(0, 160);
  return { ok: false, reason: `failed --version (${redacted})` };
}

function removeProbeHome(probeHome: string | undefined): void {
  if (!probeHome) return;
  // Nested catch: a transient Windows EBUSY must never mask the probe result.
  try { rmSync(probeHome, { recursive: true, force: true }); } catch { /* best effort */ }
}

export function probeVersion(command: string, deps: ResolveCodexRuntimeDeps): VersionProbeResult {
  const settled = versionProbePrecheck(command, deps);
  if (settled) return settled;
  const exec = deps.execFileSync ?? (execFileSync as unknown as RuntimeExecFile);
  // Sandbox the probe's CODEX_HOME: a real Codex CLI creates state (tmp/, logs) under
  // CODEX_HOME even for `--version`, and the probe inherits the caller's env — so a
  // read-only `ocx status` would dirty the user's CODEX_HOME. Redirect it to a
  // throwaway dir; if the sandbox cannot be created, skip the probe rather than
  // probe with the inherited env (keeps probeVersion total: it never throws).
  let probeHome: string | undefined;
  try {
    probeHome = mkdtempSync(join(tmpdir(), "ocx-codex-probe-"));
    const target = validatedCodexExecTarget(command, ["--version"], codexExecBoundaryDeps(deps));
    const { file, args, options } = versionProbeInvocation(deps, probeHome, target.invocation);
    return versionProbeOutput(exec(file, args, options), target.macAppBundle);
  } catch (error) {
    if (error instanceof CodexExecTrustError) {
      return { ok: false, reason: redactUserPath(redactSecretString(error.message)).slice(0, 160) };
    }
    return versionProbeError(error, probeHome);
  } finally {
    removeProbeHome(probeHome);
  }
}

/** probeVersion with the same sandbox and outcomes, but the exec never holds the event loop. */
export async function probeVersionAsync(command: string, deps: ResolveCodexRuntimeDeps): Promise<VersionProbeResult> {
  const settled = versionProbePrecheck(command, deps);
  if (settled) return settled;
  const exec = deps.execFile ?? execCodexFileAsync;
  let probeHome: string | undefined;
  try {
    probeHome = mkdtempSync(join(tmpdir(), "ocx-codex-probe-"));
    const target = await validatedCodexExecTargetAsync(command, ["--version"], {
      ...codexExecBoundaryDeps(deps),
      macBundleTrustReasonAsync: deps.macBundleTrustReasonAsync,
      signal: deps.signal,
    });
    const { file, args, options } = versionProbeInvocation(deps, probeHome, target.invocation);
    return versionProbeOutput(await exec(file, args, { ...options, signal: deps.signal }), target.macAppBundle);
  } catch (error) {
    if (error instanceof CodexExecTrustError) {
      return { ok: false, reason: redactUserPath(redactSecretString(error.message)).slice(0, 160) };
    }
    return versionProbeError(error, probeHome);
  } finally {
    removeProbeHome(probeHome);
  }
}

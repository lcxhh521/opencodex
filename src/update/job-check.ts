/**
 * Decide whether an update is available, without starting one.
 *
 * job.ts re-exports this and still owns the worker that performs it.
 */
import { isNewer } from "./notify";
import { debPackageOwning, debUpdateHint } from "./deb-ownership";
import {
  STANDALONE_UPDATE_HINT,
  currentVersion,
  detectInstall,
  detectInstallOwnership,
  latestVersion,
  miseUpdateCommand,
  type Channel,
} from "./index";
import { managedReleaseDirectory } from "./managed-release";
import { RELEASE_NOTES_URL } from "./job-text";
import type { UpdateCheckDeps, UpdateCheckResult } from "./check-types";
import { manualSourceCommand, normalizeUpdateChannel, updateExecutionCommand } from "./job";

const defaultCheckDeps: UpdateCheckDeps = {
  currentVersion,
  detectInstall,
  detectInstallOwnership,
  latestVersion,
  managedReleaseDirectory,
  miseUpdateCommand,
  debPackage: () => debPackageOwning(process.execPath),
};


export function checkForUpdate(
  requestedChannel?: Channel,
  deps: UpdateCheckDeps = defaultCheckDeps,
): UpdateCheckResult {
  const current = deps.currentVersion();
  const ownership = deps.detectInstallOwnership?.();
  const installer = ownership?.installer ?? deps.detectInstall();
  const channel = requestedChannel ?? normalizeUpdateChannel(null, current);
  const managedRelease = installer === "source" && deps.managedReleaseDirectory?.() === true;
  const latest = (installer === "source" && !managedRelease) || installer === "standalone" ? null : deps.latestVersion(channel);
  const updateAvailable = !!latest && isNewer(latest, current, channel);
  let reason: string | undefined;
  const debPackage = installer === "standalone" ? deps.debPackage?.() ?? null : null;
  let command = installer === "standalone" ? (debPackage ? debUpdateHint(debPackage) : STANDALONE_UPDATE_HINT) : managedRelease ? "" : installer === "source"
    ? manualSourceCommand()
    : installer === "mise"
      ? (ownership && deps.miseUpdateCommand?.(ownership)) ?? ""
      : updateExecutionCommand(installer, channel).display;

  if (managedRelease) {
    reason = latest ? "managed_release" : "latest_unavailable";
  } else if (installer === "source" || installer === "standalone") {
    reason = installer === "source" ? "source_checkout" : "standalone_install";
  } else if (installer === "mise") {
    reason = command ? "externally_managed" : "external_ownership_invalid";
  } else if (!latest) {
    reason = "latest_unavailable";
  } else if (!updateAvailable) {
    reason = "already_latest";
  }

  return {
    currentVersion: current,
    latestVersion: latest,
    channel,
    installer,
    updateAvailable,
    canUpdate: installer !== "source" && installer !== "standalone" && installer !== "mise" && updateAvailable,
    command,
    releaseNotesUrl: RELEASE_NOTES_URL,
    ...(reason ? { reason } : {}),
  };
}


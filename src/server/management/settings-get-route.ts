/**
 * GET /api/settings. The write stays in settings-put-route.ts.
 */
import type { ManagementContext } from "./context";
import { autoSpeedSettings } from "../../config/schema/auto-speed";
import { getMainAccountExternalUsageWarning } from "../../codex/main-account-external-usage";
import { getObservedMainQuotaIdentityKey } from "../../codex/main-account-cache";
import { mainHardLockOverridesSnapshot } from "./main-hard-lock-unlock-route";
import { MAX_COMPACTION_ADDITIONAL_INSTRUCTIONS } from "../../config/schema/leaf-validators";
import { routedCompactionPrompt } from "../../responses/compaction";
import { getReplayRefusalRetryable } from "../../lib/upstream-retry";
import { isCodexReserveEnabled } from "../../config/reserve-capability";
import { readConfigDiagnostics } from "../../config/diagnostics";
import { describeCodexDesktopSwitches, observedCodexDesktopSwitchApply } from "../../codex/desktop-switches";
import { codexAutoStartEnabled } from "../../config";
import { getMainAccountHardLockStatus, isMainAccountHardLockEnabled } from "../../codex/main-account-hard-lock";
import { codexAccountPickerEnabled } from "../../codex/account-namespaces";
import { quotaAutoRefreshSettings } from "./config-routes";
import { recoverySnapshot } from "./settings-recovery-snapshot";
import { jsonResponse } from "../auth-cors";
import { getStartupHealthSnapshot } from "../startup-health-cache";
import { displayCodexRuntimePath, effortClampAppliesToRuntime, getCodexRuntimeSnapshot, liveRemovedEfforts, loadLastEffortClamp } from "../../codex/runtime";

export async function handleSettingsGetRoute(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps } = ctx;
  if (url.pathname !== "/api/settings" || req.method !== "GET") return null;
  // Settings only seed the dashboard chip; /api/startup-health owns the bounded fresh read.
  // Waiting on the Windows service-manager probe here held settings reads and saves open
  // for up to 15s, including the admin-token check. An injected reader stays authoritative.
  const readStartupHealthSnapshot = deps.getCachedStartupHealth ?? getStartupHealthSnapshot;
    let resolved: ReturnType<typeof getCodexRuntimeSnapshot>;
    try {
      // Full alternative discovery so newerAvailable warnings work, served stale-while-
      // revalidate: the sync resolver ran `codex --version` per candidate on this request and
      // froze the whole proxy for ~0.6s every memo expiry while the dashboard polled here.
      resolved = getCodexRuntimeSnapshot();
    } catch {
      resolved = {
        runtime: { command: "codex", version: null, source: "fallback" },
        failures: [],
      };
    }
    const lastClamp = loadLastEffortClamp();
    const clampActive = effortClampAppliesToRuntime(lastClamp, resolved.runtime);
    const warningParts: string[] = [];
    if (resolved.replacedConfigured) {
      warningParts.push(
        `Preferred Codex runtime is unavailable; using ${displayCodexRuntimePath(resolved.runtime.command)} instead.`,
      );
    } else if (
      resolved.runtime.source === "fallback"
      && resolved.failures.length > 0
      && !resolved.runtime.version
    ) {
      warningParts.push("No validated Codex runtime found; falling back to `codex`.");
    }
    if (clampActive) {
      const clampVersion = lastClamp?.runtimeVersion ?? resolved.runtime.version ?? "an older binary";
      warningParts.push(
        `Some reasoning effort options were hidden because OpenCodex used Codex ${clampVersion}.${resolved.newerAvailable ? " A newer Codex installation is available." : ""}`,
      );
    } else if (resolved.newerAvailable) {
      warningParts.push(
        `OpenCodex is using an older Codex binary (${resolved.runtime.version ?? "unknown"}). A newer Codex installation is available.`,
      );
    }
    return jsonResponse({
      // The dashboard renders request-log timestamps. Without this it formats them in the
      // BROWSER's zone, so a KST proxy viewed from a UTC browser reports every request nine
      // hours off (#725). Carried on settings rather than /api/logs because that route's
      // array response has four consumers that would have to change with it.
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      codexAutoStart: codexAutoStartEnabled(config),
      replayRefusalRetryable: getReplayRefusalRetryable(),
      port: config.port,
      hostname: config.hostname ?? "127.0.0.1",
      streamMode: config.streamMode ?? "auto",
      appOwnedMemoryBudgetMb: config.appOwnedMemoryBudgetMb ?? 256,
      codexAccountPickerEnabled: codexAccountPickerEnabled(config),
      codexQuotaAutoRefresh: quotaAutoRefreshSettings(config),
      // Absent means off, same convention: the GUI renders a plain switch without
      // needing to know that `undefined` and `false` mean the same thing here.
      ultraFastTier: config.ultraFastTier === true,
      ultraFastAccountIds: config.ultraFastAccountIds ?? null,
      ultraFastAccountIdsInvalid: (readConfigDiagnostics({ passive: true }).warnings ?? []).some(w => w.startsWith("ultraFastAccountIds")),
      autoSpeed: autoSpeedSettings(config),
      // Absent means on by default: the GUI renders a switch enabled unless explicit false.
      fastRows: config.fastRows !== false,
      codexMainAccountHardLock: isMainAccountHardLockEnabled(config),
      // Absent means off: the fallback is an extension of the lock, so the GUI renders
      // the extended fields empty unless an explicit section exists.
      codexMainAccountHardLockFallback: config.codexMainAccountHardLockFallback ?? null,
      mainAccountHardLock: { ...getMainAccountHardLockStatus(config),
        configIssues: (readConfigDiagnostics({ passive: true }).warnings ?? []).filter(w => w.startsWith("codexMainAccountHardLock")),
        overrides: mainHardLockOverridesSnapshot(config),
        externalUsage: getMainAccountExternalUsageWarning(getObservedMainQuotaIdentityKey()) },
      // Absent means the historical auto-open, so the GUI can render the toggle
      // without having to know that `undefined` and `true` mean the same thing.
      oauthOpenBrowser: config.oauthOpenBrowser !== false,
      showCodexCredits: config.showCodexCredits === true,
      // Absent means off (today's Design B injection), so the GUI/CLI render a plain switch.
      codexDesktopAuthless: config.codexDesktopAuthless === true,
      // Luna Reserve's own switch (#4961); before its one-time seed it still reads the legacy flag.
      codexReserveEnabled: isCodexReserveEnabled(config),
      // Absent keeps Design B remote compaction; true selects the dedicated provider identity.
      codexClientCompaction: config.codexClientCompaction === true,
      codexDesktopSwitches: describeCodexDesktopSwitches(config, await observedCodexDesktopSwitchApply()),
      compactionRouting: config.compactionRouting ?? null,
      compactionAdditionalInstructions: typeof config.compactionAdditionalInstructions === "string" && config.compactionAdditionalInstructions.trim()
        ? config.compactionAdditionalInstructions.replace(/\r\n?/g, "\n")
        : null,
      routedCompactionPromptDefaults: {
        standard: routedCompactionPrompt(false),
        preservePrefix: routedCompactionPrompt(true),
        maxAdditionalInstructionsLength: MAX_COMPACTION_ADDITIONAL_INSTRUCTIONS,
      },
      ...recoverySnapshot(config),
      reasoningRetention: config.reasoningRetention ?? null,
      // Absent means both phases keep their existing routes; the GUI renders that as "Off".
      memoryModels: config.memoryModels ?? null,
      startupHealth: await readStartupHealthSnapshot(config),
      codexRuntime: {
        path: displayCodexRuntimePath(resolved.runtime.command),
        version: resolved.runtime.version,
        source: resolved.runtime.source,
        newerAvailable: resolved.newerAvailable
          ? {
            path: displayCodexRuntimePath(resolved.newerAvailable.command),
            version: resolved.newerAvailable.version,
          }
          : null,
        catalogClamp: {
          active: clampActive,
          removedEfforts: clampActive ? [...liveRemovedEfforts(lastClamp)] : [],
          runtimeVersion: clampActive ? (lastClamp?.runtimeVersion ?? null) : null,
        },
        warning: warningParts.length > 0 ? warningParts.join(" ") : null,
      },
    });
}

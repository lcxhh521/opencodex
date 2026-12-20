/**
 * PUT /api/settings. Config routes keep the read and the smaller setting surfaces.
 */
import type { ManagementContext } from "./context";
import { getStartupHealthSnapshot, invalidateStartupHealthCache } from "../startup-health-cache";
import { quotaAutoRefreshSettings, syncEnabledClientIntegrations } from "./config-routes";
import { recoverySnapshot } from "./settings-recovery-snapshot";
import { autoSpeedSchema, autoSpeedSettings } from "../../config/schema/auto-speed";
import { adoptPersistedCompactionRecovery } from "../../config/live-reconcile";
import { withConfigMutationLockSync } from "../../config/mutation-lock";
import { getConfigDir as configRoot, withConfigDirHardeningSettled as settleConfigRoot } from "../../config/paths";
import { MAIN_ACCOUNT_HARD_LOCK_MIN_PERCENT } from "../../codex/quota-types";
import { resolveMainAccountHardLockThresholds } from "../../codex/main-account-hard-lock";
import { getMainAccountExternalUsageWarning } from "../../codex/main-account-external-usage";
import { getObservedMainQuotaIdentityKey } from "../../codex/main-account-cache";
import { handleMainHardLockUnlockRequest, MAIN_HARD_LOCK_RESUME_KEY, MAIN_HARD_LOCK_UNLOCK_KEY } from "./main-hard-lock-unlock-route";
import { compactionAdditionalInstructionsSchema, compactionRoutingSchema, MAX_COMPACTION_ADDITIONAL_INSTRUCTIONS, memoryModelsSchema, reasoningRetentionSchema } from "../../config/schema/leaf-validators";
import { localAcpProvidersUnattendedTargetIssues } from "../../config/schema/vibe-acp-references";
import { compactionRecoverySchema } from "../../config/schema/compaction-recovery";
import { mainAccountHardLockFallbackSchema } from "../../config/schema/main-account-hard-lock-fallback";
import { captureConfigTopLevelRollback } from "../../config/rebase-provenance";
import { getReplayRefusalRetryable, setReplayRefusalRetryable } from "../../lib/upstream-retry";
import { adoptReserveCapabilityMigration, isCodexReserveEnabled, RESERVE_CAPABILITY_MIGRATION_VERSION } from "../../config/reserve-capability";
import { readConfigFileSnapshot } from "../../config/diagnostics";
import { ultraFastAccountIdsSchema } from "../../config/schema/config-schema";
import { applyCodexConfigInjection, describeCodexDesktopSwitches, observedCodexDesktopSwitchApply, type CodexDesktopSwitchApply } from "../../codex/desktop-switches";
import { codexAutoStartEnabled, deleteConfigTopLevelKey, saveConfigPreservingClaudeCode } from "../../config";
import { isStreamMode } from "../../lib/bun-stream-caps";
import { configureAppOwnedMemoryBudget, enforceAppOwnedMemoryBudget, MAX_APP_OWNED_MEMORY_BUDGET_MB, MIN_APP_OWNED_MEMORY_BUDGET_MB, resolveAppOwnedMemoryBudgetBytes } from "../../lib/app-owned-memory";
import { isSelectableCodexPoolAccount } from "../../codex/account-id";
import { isCodexAccountPriorityKey } from "../../codex/account-priority";
import { MAIN_CODEX_ACCOUNT_ID } from "../../codex/main-account";
import { getAccountQuota } from "../../codex/quota";
import { codexQuotaAutoRefreshStatus, runCodexQuotaAutoRefresh } from "../../codex/quota-auto-refresh";
import { getMainAccountHardLockStatus, isMainAccountHardLockEnabled } from "../../codex/main-account-hard-lock";
import { codexAccountPickerEnabled, initializeDefaultCodexAccountNamespaces } from "../../codex/account-namespaces";
import { catalogRefreshIsPending } from "../../codex/catalog-refresh-status";
import type { OcxConfig } from "../../types";
import { ConfigWritePublishedError } from "../../config/persist-unlocked";
import { jsonResponse } from "../auth-cors";
import { isPlainRecord } from "./shared";
import { readManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";

export async function handleSettingsPutRoute(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  const readStartupHealthSnapshot = deps.getCachedStartupHealth ?? getStartupHealthSnapshot;
  if (url.pathname === "/api/settings" && req.method === "PUT") {
    // Each field is optional but at least one must be present; fields are
    // validated when present. streamMode-only PUTs must work: Windows/macOS
    // memory troubleshooting can use this persisted stream-shape escape hatch
    // (a Windows service does not inherit shell env). A stream-shape
    // change applies to NEW turns only — the config object is shared by
    // reference with the request handlers, no restart needed.
    let parsedBody: unknown;
    try { parsedBody = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    if (!isPlainRecord(parsedBody)) return jsonResponse({ error: "settings body must be an object" }, 400);
    if (Object.hasOwn(parsedBody, MAIN_HARD_LOCK_UNLOCK_KEY) || Object.hasOwn(parsedBody, MAIN_HARD_LOCK_RESUME_KEY)) {
      return handleMainHardLockUnlockRequest(parsedBody, config, req.signal);
    }
    const body = parsedBody as {
      codexAutoStart?: unknown;
      replayRefusalRetryable?: unknown;
      streamMode?: unknown;
      appOwnedMemoryBudgetMb?: unknown;
      codexAccountPickerEnabled?: unknown;
      codexQuotaAutoRefresh?: unknown;
      oauthOpenBrowser?: unknown;
      showCodexCredits?: unknown;
      ultraFastTier?: unknown;
      ultraFastAccountIds?: unknown;
      autoSpeed?: unknown;
      fastRows?: unknown;
      codexMainAccountHardLock?: unknown;
      codexMainAccountHardLockThresholds?: unknown;
      codexMainAccountHardLockFallback?: unknown;
      codexDesktopAuthless?: unknown;
      codexReserveEnabled?: unknown;
      codexClientCompaction?: unknown;
      compactionRouting?: unknown;
      compactionAdditionalInstructions?: unknown;
      compactionRecovery?: unknown;
      expectedCompactionRecoveryRevision?: unknown;
      memoryModels?: unknown;
      reasoningRetention?: unknown;
    };
    if (body.codexAutoStart === undefined
      && body.replayRefusalRetryable === undefined
      && body.streamMode === undefined
      && body.appOwnedMemoryBudgetMb === undefined
      && body.codexAccountPickerEnabled === undefined
      && body.codexQuotaAutoRefresh === undefined
      && body.oauthOpenBrowser === undefined
      && body.showCodexCredits === undefined
      && body.ultraFastTier === undefined
      && body.ultraFastAccountIds === undefined
      && body.autoSpeed === undefined
      && body.fastRows === undefined
      && body.codexMainAccountHardLock === undefined
      && body.codexMainAccountHardLockThresholds === undefined
      && body.codexMainAccountHardLockFallback === undefined
      && body.codexDesktopAuthless === undefined
      && body.codexReserveEnabled === undefined
      && body.codexClientCompaction === undefined
      && body.compactionRouting === undefined
      && body.compactionAdditionalInstructions === undefined
      && body.compactionRecovery === undefined
      && body.reasoningRetention === undefined
      && body.memoryModels === undefined) {
      return jsonResponse({ error: "provide codexAutoStart, replayRefusalRetryable, streamMode, appOwnedMemoryBudgetMb, codexAccountPickerEnabled, codexQuotaAutoRefresh, oauthOpenBrowser, showCodexCredits, ultraFastTier, ultraFastAccountIds, autoSpeed, fastRows, codexMainAccountHardLock, codexMainAccountHardLockThresholds, codexMainAccountHardLockFallback, codexDesktopAuthless, codexReserveEnabled, codexClientCompaction, compactionRouting, compactionAdditionalInstructions, compactionRecovery, reasoningRetention, memoryModels, codexMainAccountHardLockUnlock, or codexMainAccountHardLockResume" }, 400);
    }
    if (body.codexAutoStart !== undefined && typeof body.codexAutoStart !== "boolean") {
      return jsonResponse({ error: "codexAutoStart boolean is required" }, 400);
    }
    if (body.replayRefusalRetryable !== undefined && typeof body.replayRefusalRetryable !== "boolean") {
      return jsonResponse({ error: "replayRefusalRetryable boolean is required" }, 400);
    }
    if (body.showCodexCredits !== undefined && typeof body.showCodexCredits !== "boolean") {
      return jsonResponse({ error: "showCodexCredits boolean is required" }, 400);
    }
    if (body.oauthOpenBrowser !== undefined && typeof body.oauthOpenBrowser !== "boolean") {
      return jsonResponse({ error: "oauthOpenBrowser boolean is required" }, 400);
    }
    if (body.streamMode !== undefined && !isStreamMode(body.streamMode)) {
      return jsonResponse({ error: "streamMode must be auto, legacy-tee, or eager-relay" }, 400);
    }
    if (body.codexAccountPickerEnabled !== undefined
      && typeof body.codexAccountPickerEnabled !== "boolean") {
      return jsonResponse({ error: "codexAccountPickerEnabled boolean is required" }, 400);
    }
    const autoSpeed = body.autoSpeed === undefined ? undefined : autoSpeedSchema.safeParse(body.autoSpeed);
    if (autoSpeed && !autoSpeed.success) {
      return jsonResponse({ error: "autoSpeed requires enabled, optional defaultSpeed (inherit or auto) and optional quotaReservePercent (integer 0–99)" }, 400);
    }
    if (body.ultraFastTier !== undefined && typeof body.ultraFastTier !== "boolean") {
      return jsonResponse({ error: "ultraFastTier boolean is required" }, 400);
    }
    if (body.ultraFastAccountIds !== undefined && body.ultraFastAccountIds !== null) {
      const parsed = ultraFastAccountIdsSchema.safeParse(body.ultraFastAccountIds);
      if (!parsed.success || !parsed.data || parsed.data.some(id => id !== MAIN_CODEX_ACCOUNT_ID
        && !(config.codexAccounts ?? []).some(account => account.id === id))) {
        return jsonResponse({ error: "ultraFastAccountIds must be null or an array of configured account IDs" }, 400);
      }
    }
    if (body.fastRows !== undefined && typeof body.fastRows !== "boolean") {
      return jsonResponse({ error: "fastRows boolean is required" }, 400);
    }
    if (body.codexMainAccountHardLock !== undefined && typeof body.codexMainAccountHardLock !== "boolean") {
      return jsonResponse({ error: "codexMainAccountHardLock boolean is required" }, 400);
    }
    let hardLockThresholds: OcxConfig["codexMainAccountHardLockThresholds"];
    if (body.codexMainAccountHardLockThresholds !== undefined) {
      const value = body.codexMainAccountHardLockThresholds;
      if (!value || typeof value !== "object" || Array.isArray(value)
        || Object.keys(value).length === 0
        || Object.keys(value).some(key => key !== "short" && key !== "long")
        || Object.values(value).some(percent => typeof percent !== "number" || !Number.isInteger(percent)
          || percent < MAIN_ACCOUNT_HARD_LOCK_MIN_PERCENT || percent > 100)) {
        return jsonResponse({ error: "codexMainAccountHardLockThresholds requires integer short/long percentages from 80 to 100" }, 400);
      }
      hardLockThresholds = { ...(value as NonNullable<OcxConfig["codexMainAccountHardLockThresholds"]>) };
    }
    // null clears the section, like compactionRouting; a present section must fully parse.
    const hardLockFallback = body.codexMainAccountHardLockFallback == null
      ? body.codexMainAccountHardLockFallback
      : mainAccountHardLockFallbackSchema.safeParse(body.codexMainAccountHardLockFallback);
    if (hardLockFallback != null && !hardLockFallback.success) {
      return jsonResponse({ error: "codexMainAccountHardLockFallback requires a nonblank model selector and an optional declared reasoningEffort" }, 400);
    }
    if (body.codexDesktopAuthless !== undefined && typeof body.codexDesktopAuthless !== "boolean") {
      return jsonResponse({ error: "codexDesktopAuthless boolean is required" }, 400);
    }
    if (body.codexReserveEnabled !== undefined && typeof body.codexReserveEnabled !== "boolean") {
      return jsonResponse({ error: "codexReserveEnabled boolean is required" }, 400);
    }
    if (body.codexClientCompaction !== undefined && typeof body.codexClientCompaction !== "boolean") {
      return jsonResponse({ error: "codexClientCompaction boolean is required" }, 400);
    }
    const compactionAdditionalInstructions = body.compactionAdditionalInstructions == null
      ? body.compactionAdditionalInstructions
      : compactionAdditionalInstructionsSchema.safeParse(body.compactionAdditionalInstructions);
    if (compactionAdditionalInstructions != null && !compactionAdditionalInstructions.success) {
      return jsonResponse({ error: `compactionAdditionalInstructions requires a string of at most ${MAX_COMPACTION_ADDITIONAL_INSTRUCTIONS} characters` }, 400);
    }
    const compactionRouting = body.compactionRouting == null
      ? body.compactionRouting
      : compactionRoutingSchema.safeParse(body.compactionRouting);
    const expectedRevision = body.expectedCompactionRecoveryRevision;
    if (expectedRevision !== undefined && (body.compactionRecovery === undefined || typeof expectedRevision !== "string" || expectedRevision.length === 0)) {
      return jsonResponse({ error: "expectedCompactionRecoveryRevision requires a nonempty string and compactionRecovery" }, 400);
    }
    const compactionRecovery = body.compactionRecovery == null ? body.compactionRecovery : compactionRecoverySchema.safeParse(body.compactionRecovery);
    if (compactionRecovery != null && !compactionRecovery.success) return jsonResponse({ error: "compactionRecovery requires enabled, a model, and optional boolean allowDevinInvalidArgument" }, 400);
    if (compactionRouting != null && !compactionRouting.success) {
      return jsonResponse({ error: "compactionRouting requires a model, an optional valid reasoningEffort, and optional non-repeating triggers drawn from \"manual\" and \"auto\"" }, 400);
    }
    const memoryModels = body.memoryModels == null
      ? body.memoryModels
      : memoryModelsSchema.safeParse(body.memoryModels);
    const reasoningRetention = body.reasoningRetention == null ? body.reasoningRetention : reasoningRetentionSchema.safeParse(body.reasoningRetention);
    if (reasoningRetention != null && !reasoningRetention.success) return jsonResponse({ error: "reasoningRetention requires optional boolean enabled, maxContextPercent greater than 0 and at most 100 and/or positive integer maxTokens; no other fields are allowed" }, 400);
    if (memoryModels != null && !memoryModels.success) {
      return jsonResponse({ error: "memoryModels requires a nonblank model and an optional declared reasoningEffort per configured phase, and no other fields" }, 400);
    }
    let quotaAutoRefreshChange: { id: string; window: "fiveHour" | "weekly"; enabled: boolean } | undefined;
    if (body.codexQuotaAutoRefresh !== undefined) {
      if (!isPlainRecord(body.codexQuotaAutoRefresh)) {
        return jsonResponse({ error: "codexQuotaAutoRefresh must be an object" }, 400);
      }
      const change = body.codexQuotaAutoRefresh;
      const id = typeof change.id === "string" ? change.id.trim() : "";
      if (!isCodexAccountPriorityKey(id)) return jsonResponse({ error: "Invalid account id format" }, 400);
      if (change.window !== "fiveHour" && change.window !== "weekly") {
        return jsonResponse({ error: "window must be fiveHour or weekly" }, 400);
      }
      if (typeof change.enabled !== "boolean") return jsonResponse({ error: "enabled must be a boolean" }, 400);
      const exists = id === MAIN_CODEX_ACCOUNT_ID
        || (config.codexAccounts ?? []).some(account => isSelectableCodexPoolAccount(account) && account.id === id);
      if (!exists) return jsonResponse({ error: "Account not found" }, 404);
      const status = codexQuotaAutoRefreshStatus(config, id, getAccountQuota(id));
      if (change.enabled && !status[change.window === "fiveHour" ? "fiveHourAvailable" : "weeklyAvailable"]) {
        return jsonResponse({ error: "Quota window is not available for this account" }, 409);
      }
      quotaAutoRefreshChange = { id, window: change.window, enabled: change.enabled };
    }
    if (body.appOwnedMemoryBudgetMb !== undefined && (
      typeof body.appOwnedMemoryBudgetMb !== "number"
      || !Number.isInteger(body.appOwnedMemoryBudgetMb)
      || body.appOwnedMemoryBudgetMb < MIN_APP_OWNED_MEMORY_BUDGET_MB
      || body.appOwnedMemoryBudgetMb > MAX_APP_OWNED_MEMORY_BUDGET_MB
    )) {
      return jsonResponse({ error: `appOwnedMemoryBudgetMb must be an integer from ${MIN_APP_OWNED_MEMORY_BUDGET_MB} to ${MAX_APP_OWNED_MEMORY_BUDGET_MB}` }, 400);
    }
    let pickerWasEnabled = false, pickerIsEnabled = false;
    let authlessIsEnabled = false, clientCompactionIsEnabled = false, fastRowsIsEnabled = false;
    let desktopSwitchesChanged = false, fastRowsChanged = false, reserveIsEnabled = false, reserveChanged = false;
    const applySettings = () => {
      if (expectedRevision !== undefined && expectedRevision !== recoverySnapshot(config).compactionRecoveryRevision) {
        return jsonResponse({ error: "Compaction recovery settings have changed", code: "compaction_recovery_conflict" }, 409);
      }
      if (memoryModels?.success || compactionRouting?.success) {
        const issue = localAcpProvidersUnattendedTargetIssues({
          ...config,
          ...(memoryModels?.success ? { memoryModels: memoryModels.data } : {}),
          ...(compactionRouting?.success ? { compactionRouting: compactionRouting.data } : {}),
        }).find(({ path }) => (path[0] === "memoryModels" && memoryModels?.success)
          || (path[0] === "compactionRouting" && compactionRouting?.success));
        if (issue) return jsonResponse({ error: `${issue.path.join(".")}: ${issue.message}` }, 400);
      }
      if (hardLockThresholds) {
        hardLockThresholds = { ...config.codexMainAccountHardLockThresholds, ...hardLockThresholds };
        const defaults = resolveMainAccountHardLockThresholds(undefined);
        if ((hardLockThresholds.short ?? defaults.short) > (hardLockThresholds.long ?? defaults.long)) return jsonResponse({ error: "codexMainAccountHardLockThresholds short must not exceed long" }, 400);
      }
      if (quotaAutoRefreshChange) {
        const { id, window, enabled } = quotaAutoRefreshChange;
        if (id !== MAIN_CODEX_ACCOUNT_ID && !(config.codexAccounts ?? []).some(account => isSelectableCodexPoolAccount(account) && account.id === id)) return jsonResponse({ error: "Account not found" }, 404);
        if (enabled && !codexQuotaAutoRefreshStatus(config, id, getAccountQuota(id))[window === "fiveHour" ? "fiveHourAvailable" : "weeklyAvailable"]) return jsonResponse({ error: "Quota window is not available for this account" }, 409);
      }
      pickerWasEnabled = codexAccountPickerEnabled(config);
      const authlessWasEnabled = config.codexDesktopAuthless === true;
      const reserveWasEnabled = isCodexReserveEnabled(config);
      const clientCompactionWasEnabled = config.codexClientCompaction === true;
      const fastRowsWasEnabled = config.fastRows !== false;
      const restoreCompactionRouting = captureConfigTopLevelRollback(config, ["compactionRouting", "compactionAdditionalInstructions", "compactionRecovery", "memoryModels", "reasoningRetention"]);
      const restoreReplayRefusalRetryable = captureConfigTopLevelRollback(config, ["replayRefusalRetryable"]);
      const previousSettings = {
        codexAutoStart: config.codexAutoStart,
        hasCodexAutoStart: Object.hasOwn(config, "codexAutoStart"),
        streamMode: config.streamMode,
        hasStreamMode: Object.hasOwn(config, "streamMode"),
        appOwnedMemoryBudgetMb: config.appOwnedMemoryBudgetMb,
        hasAppOwnedMemoryBudgetMb: Object.hasOwn(config, "appOwnedMemoryBudgetMb"),
        codexAccountNamespaces: config.codexAccountNamespaces,
        hasCodexAccountNamespaces: Object.hasOwn(config, "codexAccountNamespaces"),
        codexAccountPickerEnabled: config.codexAccountPickerEnabled,
        hasCodexAccountPickerEnabled: Object.hasOwn(config, "codexAccountPickerEnabled"),
        codexQuotaAutoRefresh: config.codexQuotaAutoRefresh,
        hasCodexQuotaAutoRefresh: Object.hasOwn(config, "codexQuotaAutoRefresh"),
        oauthOpenBrowser: config.oauthOpenBrowser,
        hasOauthOpenBrowser: Object.hasOwn(config, "oauthOpenBrowser"),
        showCodexCredits: config.showCodexCredits,
        hasShowCodexCredits: Object.hasOwn(config, "showCodexCredits"),
        ultraFastTier: config.ultraFastTier,
        autoSpeed: config.autoSpeed,
        hasAutoSpeed: Object.hasOwn(config, "autoSpeed"),
        hasUltraFastTier: Object.hasOwn(config, "ultraFastTier"),
        ultraFastAccountIds: config.ultraFastAccountIds,
        hasUltraFastAccountIds: Object.hasOwn(config, "ultraFastAccountIds"),
        fastRows: config.fastRows,
        hasFastRows: Object.hasOwn(config, "fastRows"),
        codexMainAccountHardLockThresholds: config.codexMainAccountHardLockThresholds,
        hasCodexMainAccountHardLockThresholds: Object.hasOwn(config, "codexMainAccountHardLockThresholds"),
        codexMainAccountHardLock: config.codexMainAccountHardLock,
        hasCodexMainAccountHardLock: Object.hasOwn(config, "codexMainAccountHardLock"),
        codexMainAccountHardLockFallback: config.codexMainAccountHardLockFallback,
        hasCodexMainAccountHardLockFallback: Object.hasOwn(config, "codexMainAccountHardLockFallback"),
        codexDesktopAuthless: config.codexDesktopAuthless,
        hasCodexDesktopAuthless: Object.hasOwn(config, "codexDesktopAuthless"),
        codexReserveEnabled: config.codexReserveEnabled,
        hasCodexReserveEnabled: Object.hasOwn(config, "codexReserveEnabled"),
        codexReserveMigration: config.codexReserveMigration,
        hasCodexReserveMigration: Object.hasOwn(config, "codexReserveMigration"),
        codexClientCompaction: config.codexClientCompaction,
        hasCodexClientCompaction: Object.hasOwn(config, "codexClientCompaction"),
      };
      const writesRecovery = body.compactionRecovery !== undefined;
      try {
        if (typeof body.codexAutoStart === "boolean") {
          config.codexAutoStart = body.codexAutoStart;
        }
        if (typeof body.replayRefusalRetryable === "boolean") config.replayRefusalRetryable = body.replayRefusalRetryable;
        if (body.streamMode !== undefined) {
          if (body.streamMode === "auto") {
            deleteConfigTopLevelKey(config, "streamMode");
          } else {
            config.streamMode = body.streamMode as "legacy-tee" | "eager-relay";
          }
        }
        if (typeof body.appOwnedMemoryBudgetMb === "number") {
          config.appOwnedMemoryBudgetMb = body.appOwnedMemoryBudgetMb;
        }
        if (body.codexAccountPickerEnabled === true) {
          config.codexAccountPickerEnabled = true;
          initializeDefaultCodexAccountNamespaces(config);
        } else if (body.codexAccountPickerEnabled === false) {
          config.codexAccountPickerEnabled = false;
        }
        if (typeof body.showCodexCredits === "boolean") config.showCodexCredits = body.showCodexCredits;
        if (typeof body.oauthOpenBrowser === "boolean") {
          config.oauthOpenBrowser = body.oauthOpenBrowser;
        }
        if (autoSpeed?.success) config.autoSpeed = { ...config.autoSpeed, ...autoSpeed.data };
        // Off deletes the key rather than persisting `false`: absent is the documented
        // default, and a written `false` would survive as a decision nobody made.
        if (body.ultraFastTier === true) config.ultraFastTier = true;
        else if (body.ultraFastTier === false) deleteConfigTopLevelKey(config, "ultraFastTier");
        if (body.ultraFastAccountIds === null) deleteConfigTopLevelKey(config, "ultraFastAccountIds");
        else if (Array.isArray(body.ultraFastAccountIds)) config.ultraFastAccountIds = [...body.ultraFastAccountIds] as string[];
        if (body.fastRows === false) config.fastRows = false;
        else if (body.fastRows === true) deleteConfigTopLevelKey(config, "fastRows");
        // Inverted from the pair above because the default is on (#5694): off is the persisted
        // decision, so it writes `false`, while on deletes the key and returns to the default.
        if (hardLockThresholds !== undefined) config.codexMainAccountHardLockThresholds = { ...hardLockThresholds };
        if (body.codexMainAccountHardLock === false) config.codexMainAccountHardLock = false;
        else if (body.codexMainAccountHardLock === true) deleteConfigTopLevelKey(config, "codexMainAccountHardLock");
        if (hardLockFallback === null) deleteConfigTopLevelKey(config, "codexMainAccountHardLockFallback");
        else if (hardLockFallback?.success) config.codexMainAccountHardLockFallback = hardLockFallback.data;
        // An explicit Reserve choice is the operator's decision (#4961); an explicit false is persisted.
        // An authless-only change is not seeded here: the writer seeds from the file under its lock,
        // so a stale live object cannot overwrite another process's Reserve decision.
        if (typeof body.codexReserveEnabled === "boolean") {
          config.codexReserveEnabled = body.codexReserveEnabled;
          config.codexReserveMigration = RESERVE_CAPABILITY_MIGRATION_VERSION;
        }
        if (body.codexDesktopAuthless === true) config.codexDesktopAuthless = true;
        else if (body.codexDesktopAuthless === false) deleteConfigTopLevelKey(config, "codexDesktopAuthless");
        if (body.codexClientCompaction === true) config.codexClientCompaction = true;
        else if (body.codexClientCompaction === false) deleteConfigTopLevelKey(config, "codexClientCompaction");
        if (compactionRouting === null) deleteConfigTopLevelKey(config, "compactionRouting");
        else if (compactionRouting?.success) config.compactionRouting = compactionRouting.data;
        if (compactionAdditionalInstructions === null || (compactionAdditionalInstructions?.success && !compactionAdditionalInstructions.data.trim())) {
          deleteConfigTopLevelKey(config, "compactionAdditionalInstructions");
        } else if (compactionAdditionalInstructions?.success) {
          config.compactionAdditionalInstructions = compactionAdditionalInstructions.data;
        }
        if (compactionRecovery === null) deleteConfigTopLevelKey(config, "compactionRecovery");
        else if (compactionRecovery?.success) config.compactionRecovery = compactionRecovery.data;
        if (reasoningRetention === null) deleteConfigTopLevelKey(config, "reasoningRetention");
        else if (reasoningRetention?.success) config.reasoningRetention = reasoningRetention.data;
        // Null clears both phases; the GUI sends that when neither row names a model.
        if (memoryModels === null) deleteConfigTopLevelKey(config, "memoryModels");
        else if (memoryModels?.success) config.memoryModels = memoryModels.data;
        if (quotaAutoRefreshChange) {
          const { id, window, enabled } = quotaAutoRefreshChange;
          const setting = { ...(config.codexQuotaAutoRefresh?.[id] ?? {}) };
          if (enabled) setting[window] = true;
          else delete setting[window];
          const all = { ...(config.codexQuotaAutoRefresh ?? {}) };
          if (Object.keys(setting).length > 0) all[id] = setting;
          else delete all[id];
          if (Object.keys(all).length > 0) config.codexQuotaAutoRefresh = all;
          else deleteConfigTopLevelKey(config, "codexQuotaAutoRefresh");
        }
        pickerIsEnabled = codexAccountPickerEnabled(config);
        (deps.saveConfigPreservingClaudeCode ?? saveConfigPreservingClaudeCode)(config);
        if (writesRecovery) recoverySnapshot(config, true);
        if (typeof body.replayRefusalRetryable === "boolean") setReplayRefusalRetryable(config.replayRefusalRetryable === true);
        authlessIsEnabled = config.codexDesktopAuthless === true;
        reserveIsEnabled = isCodexReserveEnabled(config);
        reserveChanged = reserveWasEnabled !== reserveIsEnabled;
        clientCompactionIsEnabled = config.codexClientCompaction === true;
        fastRowsIsEnabled = config.fastRows !== false;
        fastRowsChanged = fastRowsWasEnabled !== fastRowsIsEnabled;
        desktopSwitchesChanged = authlessWasEnabled !== authlessIsEnabled || clientCompactionWasEnabled !== clientCompactionIsEnabled;
      } catch (error) {
        // Once the file was published it is the authority; rolling the live object back or recording
        // absent-field deletions would let the next save overwrite what disk already holds.
        if (error instanceof ConfigWritePublishedError) {
          if (writesRecovery) recoverySnapshot(config, true);
          const published = readConfigFileSnapshot();
          if (published.diagnostics.source === "file") adoptReserveCapabilityMigration(config, published.diagnostics.config);
        } else {
          if (previousSettings.hasCodexAutoStart) config.codexAutoStart = previousSettings.codexAutoStart;
          else deleteConfigTopLevelKey(config, "codexAutoStart");
          if (previousSettings.hasStreamMode) config.streamMode = previousSettings.streamMode;
          else deleteConfigTopLevelKey(config, "streamMode");
          if (previousSettings.hasAppOwnedMemoryBudgetMb) {
            config.appOwnedMemoryBudgetMb = previousSettings.appOwnedMemoryBudgetMb;
          } else deleteConfigTopLevelKey(config, "appOwnedMemoryBudgetMb");
          if (previousSettings.hasCodexAccountNamespaces) {
            config.codexAccountNamespaces = previousSettings.codexAccountNamespaces;
          } else deleteConfigTopLevelKey(config, "codexAccountNamespaces");
          if (previousSettings.hasCodexAccountPickerEnabled) {
            config.codexAccountPickerEnabled = previousSettings.codexAccountPickerEnabled;
          } else deleteConfigTopLevelKey(config, "codexAccountPickerEnabled");
          if (previousSettings.hasCodexQuotaAutoRefresh) {
            config.codexQuotaAutoRefresh = previousSettings.codexQuotaAutoRefresh;
          } else deleteConfigTopLevelKey(config, "codexQuotaAutoRefresh");
          if (previousSettings.hasShowCodexCredits) config.showCodexCredits = previousSettings.showCodexCredits;
          else deleteConfigTopLevelKey(config, "showCodexCredits");
          if (previousSettings.hasOauthOpenBrowser) {
            config.oauthOpenBrowser = previousSettings.oauthOpenBrowser;
          } else deleteConfigTopLevelKey(config, "oauthOpenBrowser");
          if (previousSettings.hasAutoSpeed) config.autoSpeed = previousSettings.autoSpeed;
          else deleteConfigTopLevelKey(config, "autoSpeed");
          if (previousSettings.hasUltraFastTier) {
            config.ultraFastTier = previousSettings.ultraFastTier;
          } else deleteConfigTopLevelKey(config, "ultraFastTier");
          if (previousSettings.hasUltraFastAccountIds) config.ultraFastAccountIds = previousSettings.ultraFastAccountIds;
          else deleteConfigTopLevelKey(config, "ultraFastAccountIds");
          if (previousSettings.hasFastRows) {
            config.fastRows = previousSettings.fastRows;
          } else deleteConfigTopLevelKey(config, "fastRows");
          if (previousSettings.hasCodexMainAccountHardLockThresholds) {
            config.codexMainAccountHardLockThresholds = previousSettings.codexMainAccountHardLockThresholds;
          } else deleteConfigTopLevelKey(config, "codexMainAccountHardLockThresholds");
          if (previousSettings.hasCodexMainAccountHardLock) {
            config.codexMainAccountHardLock = previousSettings.codexMainAccountHardLock;
          } else deleteConfigTopLevelKey(config, "codexMainAccountHardLock");
          if (previousSettings.hasCodexMainAccountHardLockFallback) {
            config.codexMainAccountHardLockFallback = previousSettings.codexMainAccountHardLockFallback;
          } else deleteConfigTopLevelKey(config, "codexMainAccountHardLockFallback");
          if (previousSettings.hasCodexDesktopAuthless) {
            config.codexDesktopAuthless = previousSettings.codexDesktopAuthless;
          } else deleteConfigTopLevelKey(config, "codexDesktopAuthless");
          if (previousSettings.hasCodexReserveEnabled) config.codexReserveEnabled = previousSettings.codexReserveEnabled;
          else deleteConfigTopLevelKey(config, "codexReserveEnabled");
          if (previousSettings.hasCodexReserveMigration) config.codexReserveMigration = previousSettings.codexReserveMigration;
          else deleteConfigTopLevelKey(config, "codexReserveMigration");
          if (previousSettings.hasCodexClientCompaction) {
            config.codexClientCompaction = previousSettings.codexClientCompaction;
          } else deleteConfigTopLevelKey(config, "codexClientCompaction");
          restoreCompactionRouting();
        }
        if (error instanceof ConfigWritePublishedError) {
          const published = readConfigFileSnapshot();
          if (published.diagnostics.source === "file") {
            const flag = published.diagnostics.config.replayRefusalRetryable;
            if (flag === undefined) deleteConfigTopLevelKey(config, "replayRefusalRetryable");
            else config.replayRefusalRetryable = flag;
          }
        } else restoreReplayRefusalRetryable();
        if (error instanceof ConfigWritePublishedError && typeof body.replayRefusalRetryable === "boolean") {
          setReplayRefusalRetryable(config.replayRefusalRetryable === true);
        }
        throw error;
      }
      return recoverySnapshot(config);
    };
    const recovery = await settleConfigRoot(configRoot(), () => {
      if (expectedRevision === undefined || deps.saveConfigPreservingClaudeCode) return applySettings();
      // The CLI can commit after the last live reconcile. Keep the read,
      // revision check and reentrant synchronous save in one writer transaction.
      return withConfigMutationLockSync(() => {
        const { diagnostics } = readConfigFileSnapshot({ passive: true });
        if (diagnostics.source === "fallback") return jsonResponse({ error: "Could not read settings", code: "config_unavailable" }, 503);
        adoptPersistedCompactionRecovery(config, diagnostics.config.compactionRecovery);
        return applySettings();
      });
    });
    if (recovery instanceof Response) return recovery;
    if (typeof body.appOwnedMemoryBudgetMb === "number") {
      configureAppOwnedMemoryBudget(resolveAppOwnedMemoryBudgetBytes(body.appOwnedMemoryBudgetMb));
      enforceAppOwnedMemoryBudget();
    }
    // Catalog convergence is not config injection, and the comment that used to sit here said
    // it was. `convergeCodexCatalog` rejects any scope but `catalog` and never reaches the
    // injector, which is why flipping either switch left `config.toml` in its old shape until
    // a separate `ocx sync` (#4809). Both halves are needed when a Desktop switch changes; a
    // picker-only update still refreshes just the catalog.
    // A Reserve change adds or removes the account-qualified Reserve row; config.toml is unaffected.
    const catalogRefresh = pickerWasEnabled !== pickerIsEnabled || desktopSwitchesChanged || fastRowsChanged || reserveChanged || autoSpeed?.success
      ? await convergeCodexCatalog()
      : undefined;
    if (fastRowsChanged) {
      const { readRuntimePort } = await import("../../config/process-state");
      const runtime = (deps.readRuntimePort ?? readRuntimePort)(process.pid);
      await syncEnabledClientIntegrations(runtime?.port, config, deps);
    }
    // Injection second, matching `syncModelsToCodex`: the injected `model_catalog_json` should
    // point at a catalog that has already settled. And it runs here rather than inside the save
    // because coordinated Codex writes acquire the Codex write lock N before the config mutation
    // lock C — awaiting N while still holding C would invert that order.
    const desktopSwitchApply: CodexDesktopSwitchApply = desktopSwitchesChanged
      ? await applyCodexConfigInjection(config)
      : await observedCodexDesktopSwitchApply();
    const codexDesktopSwitches = describeCodexDesktopSwitches(config, desktopSwitchApply);
    const catalogRefreshPending = catalogRefresh
      ? catalogRefreshIsPending(catalogRefresh)
      : false;
    invalidateStartupHealthCache();
    if (quotaAutoRefreshChange) void runCodexQuotaAutoRefresh(config);
    return jsonResponse({
      ok: true,
      codexAutoStart: codexAutoStartEnabled(config),
      replayRefusalRetryable: getReplayRefusalRetryable(),
      streamMode: config.streamMode ?? "auto",
      appOwnedMemoryBudgetMb: config.appOwnedMemoryBudgetMb ?? 256,
      codexAccountPickerEnabled: pickerIsEnabled,
      codexQuotaAutoRefresh: quotaAutoRefreshSettings(config),
      oauthOpenBrowser: config.oauthOpenBrowser !== false,
      showCodexCredits: config.showCodexCredits === true,
      catalogRefreshPending,
      ultraFastAccountIds: config.ultraFastAccountIds ?? null,
      autoSpeed: autoSpeedSettings(config),
      fastRows: config.fastRows !== false,
      codexDesktopAuthless: authlessIsEnabled,
      codexReserveEnabled: reserveIsEnabled,
      codexClientCompaction: clientCompactionIsEnabled,
      codexDesktopSwitches,
      compactionRouting: config.compactionRouting ?? null,
      compactionAdditionalInstructions: typeof config.compactionAdditionalInstructions === "string" && config.compactionAdditionalInstructions.trim()
        ? config.compactionAdditionalInstructions.replace(/\r\n?/g, "\n")
        : null,
      ...recovery,
      reasoningRetention: config.reasoningRetention ?? null,
      // The panel re-reads its own save response, so a missing block would render both
      // phases as "Off" while the server kept them.
      memoryModels: config.memoryModels ?? null,
      codexMainAccountHardLock: isMainAccountHardLockEnabled(config),
      codexMainAccountHardLockFallback: config.codexMainAccountHardLockFallback ?? null,
      mainAccountHardLock: { ...getMainAccountHardLockStatus(config),
        externalUsage: getMainAccountExternalUsageWarning(getObservedMainQuotaIdentityKey()) },
      startupHealth: await readStartupHealthSnapshot(config),
    });
  }
  return null;
}

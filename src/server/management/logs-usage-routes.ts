import { randomUUID } from "node:crypto";
import { handleDebugLogRoutes } from "./debug-log-routes";
import { handleUsageSourceRoutes } from "./usage-source-routes";
import { handleStorageRoutes } from "./storage-routes";
import { handleUsageSummaryRoute } from "./usage-summary-route";
import { readFileSync } from "node:fs";
import type { CatalogModel } from "../../codex/catalog";
import { catalogModelSlug, invalidateCodexModelsCache, nativeModelRows, uniqueCatalogModelsForPublicList } from "../../codex/catalog";
import {
  DEFAULT_SUBAGENT_MODELS,
  codexAutoStartEnabled,
  hasOwnProvider,
  isValidProviderName,
  multiAgentGuidanceEnabled,
  providerBaseUrlConfigError,
  providerHeadersConfigError,
  saveConfigPreservingClaudeCode,
} from "../../config";
import {
  clearLoginState,
  getLoginStatus,
  isPublicOAuthProvider,
  listOAuthProviders,
  startLoginFlow,
  submitManualLoginCode,
  upsertOAuthProvider,
} from "../../oauth";
import { removeCredential } from "../../oauth/store";
import { projectUsageApps, type UsageAppSummary } from "../../usage/app-breakdown";
import { getFailureProjection } from "../../usage/failure-projection-cache";
import { MAX_USAGE_CONFIGURED_KEYS, snapshotConfiguredKeyIds } from "../../usage/source-filter";
import { presentUnfilteredUsageSummary, selectsEverySource } from "./usage-source-presentation";
import { providerDestinationResolvedError } from "../../lib/destination-policy";
import { enrichProviderFromCatalog, listKeyLoginProviders } from "../../oauth/key-providers";
import { deriveProviderPresets } from "../../providers/derive";
import { providerCodexAccountMode } from "../../providers/registry";
import { routedSlug, slugEquals } from "../../providers/slug-codec";
import { clearProviderQuotaCache, fetchProviderQuotaReports } from "../../providers/quota";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import { clearThreadAccountMap } from "../../codex/routing";
import { primeCodexPoolQuotas } from "../../codex/auth-api";
import { DEFAULT_PROVIDER_CONTEXT_CAP, globalContextCapValue, providerContextCap, providerContextCaps, setAllProviderContextCaps, setGlobalContextCapValue, setProviderContextCap } from "../../providers/context-cap";
import { executeArchivedCleanup, listTrashEntries, pickWireCleanupTestHooks, previewArchivedCleanup, type CleanupMode, type RestoreErrorCode } from "../../storage/cleanup";
import { runArchivedCleanupJob } from "../../storage/cleanup-job";
import { getRestoreTrashTestStreamResponse, runRestoreTrashEntryJob } from "../../storage/restore-job";
import {
  normalizeStorageCleanupPolicy,
  parseStorageCleanupPolicyInput,
  writeStorageCleanupPolicyToConfig,
} from "../../storage/policy";
import {
  getStorageCleanupPolicyJobState,
  getStorageCleanupPolicyTestStreamResponse,
  requestStorageCleanupPolicyRun,
} from "../../storage/policy-job";
import {
  currentUsageLogRevision,
  usageLogIdentityKey,
  usageLogRevisionKey,
} from "../../usage/log";
import { parseUsageTimeWindow, type UsageTimeWindow } from "../../usage/time-range";
import { USAGE_RANGES, USAGE_SUMMARY_SHAPE_VERSION, USAGE_SURFACES, parseRange, parseUsageSurface, rangeWindow, type UsageRange, type UsageSummary, type UsageSurface } from "../../usage/summary";
import { stripCodexRuntimeProviderFields } from "../../codex/auth-context";
import { getProviderRegistryEntry } from "../../providers/registry";
import type { OcxClaudeCodeConfig, OcxConfig, OcxCustomModel, OcxProviderConfig } from "../../types";
import { drainAndShutdown } from "../lifecycle";
import { getRequestLogEntries, queryRequestLogs, type RequestLogEntry } from "../request-log";
import { decodeRequestLogCursor, selectRequestLogPoll } from "../request-log-cursor";
import { estimateComboCost, estimateRequestCost, normalizeCostTokens, tokensPerSecond } from "../../usage/cost";
import { userCostOverlayVersion } from "../../usage/user-cost-overlays";
import { triggerPriceCatalogRefresh } from "../../usage/price-catalog";
import type { PersistedUsageAttempt } from "../../usage/log";
import { isAllowedRequestOrigin, jsonResponse, providerManagementConfigError, publicProviderBaseUrl, safeConfigDTO } from "../auth-cors";
import { applySystemEnvToggle } from "../system-env";

import { isPlainRecord, tokPerSecondResult, unavailableCostReason, costResult, requestLogDto, stripRegistryOnlyStaticHeaders, fetchAllModels } from "./shared";
import type { MetricUnavailableReason, TokPerSecondResult, CostEstimateReason, CostResult, MetricSource } from "./shared";
import type { ManagementContext } from "./context";
import {
  discardUsageSummaryCacheEntry,
  getUsageSummaryCacheEntry,
  setUsageSummaryCacheEntry,
} from "./usage-summary-cache";
import {
  getFilteredUsageAggregate,
  getJevStatsAggregate,
  getUsageAggregate,
} from "./usage-aggregate-cache";
import { normalizeJevStatsComboId } from "../../usage/jev-stats";

function nextLocalMidnight(now: number): number {
  const next = new Date(now);
  next.setHours(24, 0, 0, 0);
  return next.getTime();
}

export function usageSummaryExpiresAt(
  _range: UsageRange,
  _surface: UsageSurface,
  now: number,
): number {
  return nextLocalMidnight(now);
}

export function refreshedUsageSummary<T extends UsageSummary & { historyTruncated: boolean }>(summary: T, range: UsageRange, now: number): T {
  const { since } = rangeWindow(range, now);
  return { ...summary, since, generatedAt: now };
}

export function configuredUsageKeyIds(config: OcxConfig): string[] {
  const keys = config.apiKeys ?? [];
  if (keys.length > MAX_USAGE_CONFIGURED_KEYS) throw new Error("configured key snapshot exceeds limit");
  return snapshotConfiguredKeyIds(keys.map(key => key.id));
}

/** Only used after a previously authorized session expires during an async read. */
export function expiredUsageSession(): Response {
  return Response.json({ error: "session_expired" }, { status: 401, headers: { "cache-control": "no-store" } });
}

export async function handleLogsUsageRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, syncClaudeAgentDefsBestEffort } = ctx;

  if (url.pathname === "/api/logs" && req.method === "GET") {
    const rawCursor = url.searchParams.get("cursor");
    const cursor = rawCursor === null ? null : decodeRequestLogCursor(rawCursor);
    if (rawCursor !== null && cursor === null) {
      return jsonResponse({ error: { code: "invalid_cursor", message: "invalid cursor" } }, 400);
    }
    const all = getRequestLogEntries();
    const queried = queryRequestLogs(all, url.searchParams);
    const total = queried.total;
    // Not point-free: requestLogDto takes an options object second, and Array.map would pass the
    // element INDEX into it. An explicit arrow keeps the default (decode rate included) and is
    // what /api/logs wants; /api/request-history opts out at its own call sites.
    const logs = queried.logs.map(entry => requestLogDto(entry));
    const poll = selectRequestLogPoll(logs, url.searchParams, cursor);
    return jsonResponse({
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      generatedAt: Date.now(),
      total,
      ...poll,
    });
  }

  if (url.pathname === "/api/debug"
    || url.pathname === "/api/debug/logs"
    || url.pathname === "/api/debug/usage-logs"
    || url.pathname === "/api/debug/injection-logs"
    || url.pathname === "/api/claude/inbound-debug") {
    return handleDebugLogRoutes(ctx);
  }

  if (url.pathname === "/api/usage/source-facets" || url.pathname === "/api/usage/devices") {
    return handleUsageSourceRoutes(ctx);
  }

  if (url.pathname === "/api/usage" && req.method === "GET") {
    return handleUsageSummaryRoute(ctx);
  }
  if (url.pathname.startsWith("/api/storage/")) {
    return handleStorageRoutes(ctx);
  }









  return null;
}

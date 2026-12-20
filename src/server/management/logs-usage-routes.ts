import { randomUUID } from "node:crypto";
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
import { MAX_USAGE_CONFIGURED_KEYS, parseUsageSource, snapshotConfiguredKeyIds } from "../../usage/source-filter";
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
import { getUsageDebugLogEntries } from "../../usage/debug";
import { parseUsageTimeWindow, type UsageTimeWindow } from "../../usage/time-range";
import { USAGE_RANGES, USAGE_SUMMARY_SHAPE_VERSION, USAGE_SURFACES, parseRange, parseUsageSurface, rangeWindow, type UsageRange, type UsageSummary, type UsageSurface } from "../../usage/summary";
import { stripCodexRuntimeProviderFields } from "../../codex/auth-context";
import { getProviderRegistryEntry } from "../../providers/registry";
import { getDebugLogEntries } from "../../lib/debug-log-buffer";
import { getInjectionDebugLogEntries } from "../../lib/injection-debug-log";
import {
  clearDebugSettings,
  clearDebugSetting,
  getDebugSettings,
  setDebugSettings,
  type DebugFlag,
} from "../../lib/debug-settings";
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

import { isPlainRecord, parseDebugLogQuery, tokPerSecondResult, unavailableCostReason, costResult, requestLogDto, stripRegistryOnlyStaticHeaders, fetchAllModels } from "./shared";
import type { MetricUnavailableReason, TokPerSecondResult, CostEstimateReason, CostResult, MetricSource } from "./shared";
import type { ManagementContext } from "./context";
import { readManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";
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

  if (url.pathname === "/api/debug" && req.method === "GET") {
    return jsonResponse(getDebugSettings());
  }

  if (url.pathname === "/api/debug/logs" && req.method === "GET") {
    const { after, limit } = parseDebugLogQuery(url);
    return jsonResponse(getDebugLogEntries({ after, limit }));
  }

  if (url.pathname === "/api/debug/usage-logs" && req.method === "GET") {
    const { after, limit } = parseDebugLogQuery(url);
    return jsonResponse(getUsageDebugLogEntries({ after, limit }));
  }

  if (url.pathname === "/api/claude/inbound-debug" && req.method === "GET") {
    const { getClaudeInboundDebugEntries } = await import("../../claude/inbound-debug");
    const { isClaudeDebugEnabled } = await import("../../lib/debug-settings");
    return jsonResponse({ enabled: isClaudeDebugEnabled(), entries: getClaudeInboundDebugEntries() });
  }

  if (url.pathname === "/api/debug/injection-logs" && req.method === "GET") {
    const { after, limit } = parseDebugLogQuery(url);
    return jsonResponse(getInjectionDebugLogEntries({ after, limit }));
  }

  if (url.pathname === "/api/debug" && req.method === "PUT") {
    let body: {
      debug?: unknown;
      usage?: unknown;
      injection?: unknown;
      claude?: unknown;
      cursorClientToolTrace?: unknown;
      reset?: unknown;
    };
    try { body = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    if (body.reset === true) return jsonResponse(clearDebugSettings());
    if (body.reset === "debug" || body.reset === "provider") return jsonResponse(clearDebugSetting("debug"));
    if (body.reset === "usage") return jsonResponse(clearDebugSetting("usage"));
    if (body.reset === "injection") return jsonResponse(clearDebugSetting("injection"));
    if (body.reset === "claude") return jsonResponse(clearDebugSetting("claude"));
    if (body.reset === "cursorClientToolTrace") {
      const { disarmCursorClientToolTrace } = await import("../../adapters/cursor/client-tool-trace");
      disarmCursorClientToolTrace();
      return jsonResponse(getDebugSettings());
    }
    const partial: Partial<Record<DebugFlag, boolean>> = {};
    for (const key of ["debug", "usage", "injection", "claude"] as const) {
      if (body[key] === undefined) continue;
      if (typeof body[key] !== "boolean") return jsonResponse({ error: `${key} must be a boolean` }, 400);
      partial[key] = body[key];
    }
    let traceUpdate: { arm: boolean; targetTool?: string } | undefined;
    if (body.cursorClientToolTrace !== undefined) {
      const rawTrace = body.cursorClientToolTrace;
      if (typeof rawTrace === "boolean") {
        traceUpdate = { arm: rawTrace };
      } else if (rawTrace && typeof rawTrace === "object" && !Array.isArray(rawTrace)) {
        const record = rawTrace as { arm?: unknown; targetTool?: unknown };
        if (typeof record.arm !== "boolean") {
          return jsonResponse({ error: "cursorClientToolTrace.arm must be a boolean" }, 400);
        }
        if (record.targetTool !== undefined) {
          const { isValidCursorClientToolTraceTarget } = await import("../../adapters/cursor/client-tool-trace");
          if (typeof record.targetTool !== "string" || !isValidCursorClientToolTraceTarget(record.targetTool)) {
            return jsonResponse({ error: "cursorClientToolTrace.targetTool must be 1..128 identifier chars" }, 400);
          }
          if (!record.arm) {
            return jsonResponse({ error: "cursorClientToolTrace.targetTool cannot be set when arm is false" }, 400);
          }
          traceUpdate = { arm: true, targetTool: record.targetTool.trim() };
        } else {
          traceUpdate = { arm: record.arm };
        }
      } else {
        return jsonResponse({ error: "cursorClientToolTrace must be a boolean or { arm: boolean, targetTool?: string }" }, 400);
      }
    }
    if (Object.keys(partial).length === 0 && traceUpdate === undefined) {
      return jsonResponse({ error: "provide debug/usage/injection/claude booleans, cursorClientToolTrace, or reset" }, 400);
    }
    if (traceUpdate) {
      const { armCursorClientToolTrace, disarmCursorClientToolTrace } = await import("../../adapters/cursor/client-tool-trace");
      if (traceUpdate.arm) armCursorClientToolTrace(traceUpdate.targetTool ? { targetTool: traceUpdate.targetTool } : undefined);
      else disarmCursorClientToolTrace();
    }
    // Turning capture off should also flush already-captured entries (privacy contract).
    if (partial.claude === false) {
      const { clearClaudeInboundDebug } = await import("../../claude/inbound-debug");
      clearClaudeInboundDebug();
    }
    return jsonResponse(Object.keys(partial).length > 0 ? setDebugSettings(partial) : getDebugSettings());
  }

  if (url.pathname === "/api/usage/source-facets" && req.method === "GET") {
    const { auth, readStoreFor } = await import("./link-route-state");
    const denied = auth(ctx, "dashboard");
    if (denied) return denied;
    if (config.runtimeRole === "client") return jsonResponse({ error: "source facets unavailable on a child" }, 403);
    const parsed = parseUsageSource(url.searchParams);
    if (parsed.kind !== "filtered" || [...url.searchParams.keys()].some(key => !["client", "device", "apiKeyId"].includes(key))) {
      return Response.json({ error: "invalid usage source filter" }, { status: 400, headers: { "cache-control": "no-store" } });
    }
    try {
      const ids = configuredUsageKeyIds(config);
      if (parsed.filter.device.kind === "key" && !ids.includes(parsed.filter.device.id)) {
        return Response.json({ error: "unknown key" }, { status: 400, headers: { "cache-control": "no-store" } });
      }
      const links = JSON.stringify(readStoreFor(ctx).links.map(({ apiKeyId, alias }) => [apiKeyId, alias]).sort());
      const { getUsageSourceFacets } = await import("./usage-source-facets");
      const facets = await getUsageSourceFacets(parsed.filter, ids);
      const revoked = auth(ctx, "dashboard");
      if (revoked) return expiredUsageSession();
      const currentIds = configuredUsageKeyIds(config);
      const currentLinks = JSON.stringify(readStoreFor(ctx).links.map(({ apiKeyId, alias }) => [apiKeyId, alias]).sort());
      if (JSON.stringify(ids) !== JSON.stringify(currentIds) || links !== currentLinks) throw new Error("inventory changed");
      return Response.json(facets, { headers: { "cache-control": "no-store" } });
    } catch {
      if (auth(ctx, "dashboard")) return expiredUsageSession();
      return Response.json({ error: "usage_facets_unavailable" }, { status: 503, headers: { "cache-control": "no-store", "retry-after": "1" } });
    }
  }

  if (url.pathname === "/api/usage/devices" && req.method === "GET") {
    const { auth, readStoreFor } = await import("./link-route-state");
    const denied = auth(ctx, "dashboard");
    if (denied) return denied;
    if (ctx.config.runtimeRole === "client") return jsonResponse({ error: "device inventory unavailable on a child" }, 403);
    try {
      // One entry per configured key: exactly the IDs the facets route can select, bounded like
      // them, so the picker can list them before (or without) counts. `configured` tells the
      // picker this server sends that roster; older servers listed only link keys. Remote Link
      // records only supply labels, so a link whose key was removed adds nothing. A key without a
      // link (a hub's direct clients) is labelled by the name the operator gave it in the API tab,
      // with `linked: false` so the picker does not call it a Remote Link. An ambiguous link alias
      // or an unnamed key stays unlabelled.
      const links = new Map<string, string | null>();
      for (const link of readStoreFor(ctx).links) {
        links.set(link.apiKeyId, links.has(link.apiKeyId) ? null : link.alias);
      }
      const devices = configuredUsageKeyIds(config).map(id => {
        if (links.has(id)) return { apiKeyId: id, alias: links.get(id)!, linked: true, configured: true };
        const name = config.apiKeys?.find(key => key.id === id)?.name.trim() ?? "";
        return { apiKeyId: id, alias: name && name.length <= 255 ? name : null, linked: false, configured: true };
      });
      return Response.json({ devices }, { headers: { "cache-control": "no-store" } });
    } catch {
      return jsonResponse({ error: "link_store_unavailable" }, 503);
    }
  }

  if (url.pathname === "/api/usage" && req.method === "GET") {
    return handleUsageSummaryRoute(ctx);
  }
  if (url.pathname.startsWith("/api/storage/")) {
    return handleStorageRoutes(ctx);
  }









  return null;
}

/**
 * GET /api/usage.
 */
import { projectUsageApps, type UsageAppSummary } from "../../usage/app-breakdown";
import { getFailureProjection } from "../../usage/failure-projection-cache";
import { parseUsageSource } from "../../usage/source-filter";
import { presentUnfilteredUsageSummary, selectsEverySource } from "./usage-source-presentation";
import { currentUsageLogRevision, usageLogIdentityKey, usageLogRevisionKey } from "../../usage/log";
import { parseUsageTimeWindow, type UsageTimeWindow } from "../../usage/time-range";
import { USAGE_RANGES, USAGE_SUMMARY_SHAPE_VERSION, USAGE_SURFACES, parseRange, parseUsageSurface, rangeWindow, type UsageRange, type UsageSurface } from "../../usage/summary";
import { userCostOverlayVersion } from "../../usage/user-cost-overlays";
import { triggerPriceCatalogRefresh } from "../../usage/price-catalog";
import { jsonResponse } from "../auth-cors";
import type { ManagementContext } from "./context";
import { discardUsageSummaryCacheEntry, getUsageSummaryCacheEntry, setUsageSummaryCacheEntry } from "./usage-summary-cache";
import { getFilteredUsageAggregate, getJevStatsAggregate, getUsageAggregate } from "./usage-aggregate-cache";
import { normalizeJevStatsComboId } from "../../usage/jev-stats";
import { usageSummaryExpiresAt, refreshedUsageSummary, configuredUsageKeyIds, expiredUsageSession } from "./logs-usage-routes";

export async function handleUsageSummaryRoute(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config } = ctx;
    if (url.pathname === "/api/usage" && req.method === "GET") {
      const usageAccept = req.headers.get("accept");
      const usageReply = <T extends { apps?: readonly UsageAppSummary[] }>(body: T): Response =>
        Response.json(projectUsageApps(body, usageAccept), { headers: { "cache-control": "no-store" } });
      triggerPriceCatalogRefresh();
      const source = parseUsageSource(url.searchParams);
      if (source.kind === "invalid") return jsonResponse({ error: "invalid usage source filter" }, 400);
      const unconfigured = source.kind === "filtered" && source.filter.device.kind === "unconfigured";
      const sessionGuard = unconfigured ? (await import("./link-route-state")).auth : null;
      if (sessionGuard) {
        const denied = sessionGuard(ctx, "dashboard");
        if (denied) return denied;
      }
      let configuredIds: string[] | undefined;
      if (unconfigured) {
        try { configuredIds = configuredUsageKeyIds(config); }
        catch { return Response.json({ error: "usage_inventory_unavailable" }, { status: 503, headers: { "cache-control": "no-store" } }); }
      }
      if (url.searchParams.get("jev") === "1") {
        const range = parseRange(url.searchParams.get("range"));
        const rawComboId = url.searchParams.get("comboId");
        const comboId = rawComboId === null ? undefined : normalizeJevStatsComboId(rawComboId);
        if (rawComboId !== null && (comboId === undefined || comboId !== rawComboId.trim())) {
          return jsonResponse({ error: "invalid comboId" }, 400);
        }
        const now = Date.now();
        const { since } = rangeWindow(range, now);
        try {
          const aggregate = await getJevStatsAggregate({ comboId, since });
          return jsonResponse({
            ...aggregate.accumulator.summarize(range, now),
            ...(aggregate.usageIncomplete
              ? { usageIncomplete: true as const, usageIncompleteReason: "oversized_rows" as const }
              : {}),
            historyTruncated: false,
            truncatedPrefixBytes: 0,
            entriesTruncated: false,
            entriesDropped: 0,
          });
        } catch {
          return jsonResponse({ error: "read_failed" }, 500);
        }
      }
      // A sub-resource on the same route rather than a route of its own. It answers a different
      // question -- which failures keep recurring, rather than what was spent -- and it costs a
      // ledger scan, so it is opt-in: a dashboard asking for the usage summary must not pay for
      // a projection it did not ask for.
      if (url.searchParams.get("failures") === "1") {
        const projection = await getFailureProjection();
        return jsonResponse({
          fingerprintVersion: projection.fingerprintVersion,
          historyIncomplete: projection.historyIncomplete,
          unattributedFailures: projection.unattributedFailures,
          invalidTimestampFailures: projection.invalidTimestampFailures,
          // Every field here is a closed roster member, a count or a timestamp. The scanner's
          // checkpoint identity, the configured provider name, the model and the account label
          // stay internal -- a grouping that promises to carry no content has to keep that
          // promise at its boundary too.
          failures: projection.groups,
        });
      }
      const range = parseRange(url.searchParams.get("range"));
      const surface = parseUsageSurface(url.searchParams.get("surface"));
      let window: UsageTimeWindow | undefined;
      try {
        window = parseUsageTimeWindow(url.searchParams.get("since"), url.searchParams.get("until"));
      } catch (error) {
        return jsonResponse({ error: error instanceof Error ? error.message : "invalid usage time window" }, 400);
      }
      // A filtered summary must never reach the cache or the warm loop below:
      // the key is `range:surface`, so a filtered entry stored under it would be
      // served to the next unfiltered caller, dashboard included.
      const filter = {
        provider: url.searchParams.get("provider"),
        model: url.searchParams.get("model"),
        apiKeyId: url.searchParams.get("apiKeyId"),
        ...(source.kind === "filtered" ? { sourceFilter: source.filter } : {}),
        ...(configuredIds ? { configuredApiKeyIds: configuredIds } : {}),
      };
      const everySource = selectsEverySource(source);
      const filterRequested = (source.kind === "filtered" && !everySource) || window !== undefined || [filter.provider, filter.model, filter.apiKeyId]
        .some(value => typeof value === "string" && value.trim() !== "");
      const now = Date.now();
      try {
        const cacheKey = `${range}:${surface}`;
        const effectiveReadLimit = config.managementUsageMaxReadBytes ?? 64 * 1024 * 1024;
        const observed = currentUsageLogRevision();
        const identityKey = `${usageLogIdentityKey(observed)}\0${effectiveReadLimit}`;
        const observedSize = observed?.size ?? 0;
        const observedTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        const cached = getUsageSummaryCacheEntry(cacheKey);
        if (cached
          // Filtered responses have their own full-scan singleflight and never
          // read or write this cache.
          && !filterRequested
          && cached.identityKey === identityKey
          && cached.maxReadBytes === effectiveReadLimit
          && cached.shapeVersion === USAGE_SUMMARY_SHAPE_VERSION
          && cached.overlayVersion === userCostOverlayVersion()
          && cached.timeZone === observedTimeZone
          && now < cached.freshUntil
          && now < cached.expiresAt
          && observedSize >= cached.lastSeenSize) {
          return usageReply(presentUnfilteredUsageSummary(refreshedUsageSummary(cached.summary, range, now), everySource));
        }
        if (cached && !filterRequested) discardUsageSummaryCacheEntry(cacheKey);
        if (filterRequested) {
          const filteredAggregate = await getFilteredUsageAggregate(filter, window);
          if (sessionGuard) {
            const denied = sessionGuard(ctx, "dashboard");
            if (denied) return expiredUsageSession();
            const currentIds = configuredUsageKeyIds(config);
            if (JSON.stringify(currentIds) !== JSON.stringify(configuredIds)) {
              return Response.json({ error: "usage_inventory_changed" }, { status: 503, headers: { "cache-control": "no-store" } });
            }
          }
          const accumulator = filteredAggregate.accumulator;
          const body = {
            ...accumulator.summarize(range, now, surface),
            ...(filteredAggregate.usageIncomplete ? { usageIncomplete: true as const, usageIncompleteReason: "oversized_rows" as const }
              : unconfigured && filteredAggregate.usageInvalidRows ? { usageIncomplete: true as const } : {}),
            historyTruncated: false,
            truncatedPrefixBytes: 0,
            entriesTruncated: false,
            entriesDropped: 0,
            snapshotWindowStart: accumulator.snapshotWindow.start,
            snapshotWindowEnd: accumulator.snapshotWindow.end,
          };
          return usageReply(body);
        }

        const configuredApiKeyIds = (config.apiKeys ?? []).map(key => key.id);
        const aggregate = await getUsageAggregate({
          now,
          configuredApiKeyIds,
          managementUsageMaxReadBytes: effectiveReadLimit,
        });
        const baseAccumulator = aggregate.accumulator;
        const revisionReadAt = Date.now();
        const freshUntil = now + 60_000;
        const snapshotIdentity = `${usageLogIdentityKey(aggregate.revision)}\0${effectiveReadLimit}`;
        const revisionKey = `${usageLogRevisionKey(aggregate.revision)}\0${effectiveReadLimit}`;
        const lastSeenSize = aggregate.revision?.size ?? 0;
        const baseReadMetadata = {
          ...(aggregate.usageIncomplete ? { usageIncomplete: true as const, usageIncompleteReason: "oversized_rows" as const } : {}),
          historyTruncated: false,
          truncatedPrefixBytes: 0,
          entriesTruncated: false,
          entriesDropped: 0,
          snapshotWindowStart: baseAccumulator.snapshotWindow.start,
          snapshotWindowEnd: baseAccumulator.snapshotWindow.end,
        } as const;
        const requestedSummary = {
          ...baseAccumulator.summarize(range, now, surface),
          ...baseReadMetadata,
        };
        const currentOverlayVersion = userCostOverlayVersion();
        const currentTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        if (currentOverlayVersion !== aggregate.overlayVersion
          || currentTimeZone !== aggregate.timeZone) {
          // The aggregate is internally consistent, but an input changed after
          // its scan. Serve it uncached and let the next request rebuild.
          return usageReply(presentUnfilteredUsageSummary(requestedSummary, everySource));
        }
        // Derived from the canonical constants rather than re-listed: a subset
        // literal type-checks perfectly happily, so a range added to the union
        // and forgotten here would never be warmed and never invalidated
        // alongside its siblings.
        const ranges: readonly UsageRange[] = USAGE_RANGES;
        const surfaces: readonly UsageSurface[] = USAGE_SURFACES;
        for (const nextRange of ranges) {
          for (const nextSurface of surfaces) {
            const nextSummary = nextRange === range && nextSurface === surface
                ? requestedSummary
                : {
                  ...baseAccumulator.summarize(nextRange, now, nextSurface),
                  ...baseReadMetadata,
                };
            setUsageSummaryCacheEntry(`${nextRange}:${nextSurface}`, {
              revisionKey,
              identityKey: snapshotIdentity,
              maxReadBytes: effectiveReadLimit,
              shapeVersion: USAGE_SUMMARY_SHAPE_VERSION,
              overlayVersion: aggregate.overlayVersion,
              timeZone: aggregate.timeZone,
              expiresAt: usageSummaryExpiresAt(nextRange, nextSurface, now),
              freshUntil,
              lastSeenSize,
              revisionReadAt,
              summary: nextSummary,
            });
          }
        }
        return usageReply(presentUnfilteredUsageSummary(requestedSummary, everySource));
      } catch {
        if (sessionGuard && sessionGuard(ctx, "dashboard")) return expiredUsageSession();
        // A missing ledger is handled as an empty installation by the reader. Reaching this catch
        // therefore means the report is unavailable, not that usage was measured as zero. Keep the
        // transport status aligned with the JEV projection above so every dashboard consumer can
        // retain its last valid snapshot instead of caching fabricated zero totals.
        return jsonResponse({ error: "read_failed" }, 500);
      }
    }
  return null;
}

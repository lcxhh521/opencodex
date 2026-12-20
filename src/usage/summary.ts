import { baseProviderLabel } from "../providers/label";
import { canonicalAntigravityUsageModel } from "../providers/antigravity-models";
import { usageDisplayTotalTokens } from "./totals";
import { foldUsageAppRows, MAX_PARTITION_APP_KEYS, usageAppIdentity, usageAppKey, type UsageAppSummary } from "./app-breakdown";
import { isLegacyCodexUsage, matchesUsageSource, snapshotConfiguredKeyIds, type UsageSourceFilter } from "./source-filter";
import type { UsageTimeWindow } from "./time-range";
import { isUnresolvedRequestedModel } from "./model-identity";
import { cacheObservationFromUsage, cacheTokensFromUsage } from "./cache-provenance";
import {
  isCodexUsageAccountLogLabel,
  type CacheTelemetryProvenance,
  type PersistedUsageEntry,
  type UsageStatus,
} from "./log";
import {
  addEstimatedCost,
  calculateCacheHitRate,
  computeEntryCost,
  spentNothing,
  type EntryCostInfo,
} from "./entry-cost";
export {
  calculateCacheHitRate,
  computeEntryCost,
  type EntryCostInfo,
};
import { type AttemptCostEstimate, type CostEstimate, isMeasuredStatus, tokensPerSecond } from "./cost";

export { cacheObservationFromUsage, cacheTokensFromUsage } from "./cache-provenance";

/**
 * Canonical range members. The warm-up loop in the management usage route
 * iterates this constant rather than its own literal: the two used to be
 * written separately, and a subset literal type-checks perfectly happily, so a
 * range added to the union but forgotten in the loop was never warmed and
 * never invalidated alongside its siblings.
 */
export const USAGE_RANGES = ["today", "7d", "30d", "all"] as const;
export type UsageRange = typeof USAGE_RANGES[number];
export const USAGE_SURFACES = ["all", "codex", "claude", "grok"] as const;
export type UsageSurface = typeof USAGE_SURFACES[number];
/** Maximum number of calendar buckets returned by the all-history chart. */
export const MAX_USAGE_DAY_BUCKETS = 366;

export interface UsageSummaryTotals {
  requests: number;
  attemptCount: number;
  measuredRequests: number;
  reportedRequests: number;
  unreportedRequests: number;
  unsupportedRequests: number;
  estimatedRequests: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
  coverageRatio: number;
  /** Display-time estimated cost in USD for the filtered window (WP6, devlog 004).
   *  Sums per-request estimateRequestCost / per-attempt combo costs; requests whose
   *  price is unmatched are excluded from the sum and counted separately. */
  estimatedCostUsd: number;
  pricedRequests: number;
  /** Requests with usage but no matched price anywhere (excluded from the sum). */
  unpricedRequests: number;
  /** Requests whose usage itself is missing/unsupported, so no cost can be computed. */
  unmeteredRequests: number;
  /**
   * Physical upstream sends aggregated per logical request (#4546, devlog 040 slice D): attempts
   * and combo children summed on the row, then summed over rows. `attemptCount` answers how many
   * attempts were recorded, which is a smaller number — retry layers re-send inside one attempt.
   *
   * These are optional because the management read-failure fallback emits a zeroed summary of its
   * own; absence means "not computed", never zero.
   */
  sends?: number;
  /** Sends whose attempt reached a terminal status. */
  settledSends?: number;
  /** Sends charged with no terminal outcome behind them. Never folded into `settledSends`. */
  unresolvedSends?: number;
  /** Rows that carried a spend record, i.e. logical requests with send accounting. */
  spendRequests?: number;
  /** Input tokens whose row carried OBSERVED cache detail; the only honest hit-rate denominator. */
  cacheObservedInputTokens?: number;
  cacheObservedRequests?: number;
  /** Rows whose cache detail is a wire-compatibility zero: present, and proof of nothing. */
  cacheSynthesizedRequests?: number;
  /** Rows with no cache detail at all. Not a miss, and not a zero. */
  cacheUnknownRequests?: number;
  /**
   * Aggregated output throughput (#6309): output tokens and wall-clock milliseconds summed over
   * the attempts whose usage was measured, plus how many attempts qualified. The rate is the
   * token sum over the duration sum — a time-weighted average, not a mean of per-request rates —
   * so one fast tiny request cannot outweigh many slow large ones. Attempts without both a
   * positive token count and a positive duration contribute nothing.
   */
  throughputOutputTokens?: number;
  throughputDurationMs?: number;
  throughputSamples?: number;
  /** Derived at finalize time: throughputOutputTokens / throughputDurationMs * 1000. */
  throughputTokensPerSec?: number;
}

export interface UsageDay {
  date: string;
  requests: number;
  measuredRequests: number;
  reportedRequests: number;
  totalTokens: number;
  /** Display-time estimated cost for this local day, summed from its model rows. */
  estimatedCostUsd: number;
  models: UsageDayModel[];
}

export interface UsageDayModel {
  model: string;
  provider: string;
  /** Includes trace-proven unresolved requested selectors; absence is not confirmation. */
  hasUnresolvedRequestedModel?: true;
  requests: number;
  attemptCount: number;
  /**
   * Attributions among `attemptCount` whose display token total is known, measured zero
   * included. Absent from older servers; absence is not zero known requests.
   */
  measuredAttempts?: number;
  /** Token total from `measuredAttempts` only; recorded `totalTokens` includes unreported counts. */
  measuredTotalTokens?: number;
  totalTokens: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  cacheHitRate?: number | null;
  /** Denominator behind `cacheHitRate`: input tokens whose cache detail was observed. */
  cacheObservedInputTokens?: number;
  estimatedCostUsd?: number;
}

export interface UsageModel {
  provider: string;
  model: string;
  /** Includes trace-proven unresolved requested selectors; absence is not confirmation. */
  hasUnresolvedRequestedModel?: true;
  resolvedModel?: string;
  requests: number;
  attemptCount: number;
  /** Attributions whose display token total is known (measured zero included). */
  measuredAttempts?: number;
  /** Token total from `measuredAttempts` only; recorded `totalTokens` includes unreported counts. */
  measuredTotalTokens?: number;
  measuredRequests: number;
  reportedRequests: number;
  estimatedRequests: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  /** Aggregate output throughput for this row (#6309): summed measured tokens over summed duration. */
  throughputTokensPerSec?: number;
  /** Attempts behind the throughput aggregate; absent when nothing was measured. */
  throughputSamples?: number;
  cachedInputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  cacheHitRate?: number | null;
  /** Denominator behind `cacheHitRate`; below `inputTokens` whenever some rows never measured cache. */
  cacheObservedInputTokens?: number;
  priceCoverageRatio?: number;
  pricedRequests?: number;
  unpricedRequests?: number;
  shareRatio: number;
  estimatedCostUsd?: number;
}

export interface UsageProvider {
  provider: string;
  requests: number;
  attemptCount: number;
  /** Attributions whose display token total is known (measured zero included). */
  measuredAttempts?: number;
  /** Token total from `measuredAttempts` only; recorded `totalTokens` includes unreported counts. */
  measuredTotalTokens?: number;
  measuredRequests: number;
  reportedRequests: number;
  estimatedRequests: number;
  totalTokens: number;
  inputTokens?: number;
  outputTokens?: number;
  /**
   * Aggregate output throughput for this row (#6309): summed measured output tokens over summed
   * wall-clock duration. Undefined when no attempt in the row reported both.
   */
  throughputTokensPerSec?: number;
  throughputSamples?: number;
  cachedInputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  cacheHitRate?: number | null;
  /** Denominator behind `cacheHitRate`; below `inputTokens` whenever some rows never measured cache. */
  cacheObservedInputTokens?: number;
  priceCoverageRatio?: number;
  pricedRequests?: number;
  unpricedRequests?: number;
  shareRatio: number;
  estimatedCostUsd?: number;
}

export interface UsageAccount {
  accountLogLabel: string;
  ambiguous: boolean;
  requests: number;
  attemptCount: number;
  measuredAttempts: number;
  reportedAttempts: number;
  estimatedAttempts: number;
  unmeteredAttempts: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
  usageCoverageRatio: number;
  estimatedCostUsd?: number;
  pricedAttempts: number;
  unpricedAttempts: number;
  priceCoverageRatio: number;
}

export interface UsageSummary {
  range: UsageRange;
  surface: UsageSurface;
  since: number | null;
  customWindow?: true;
  until?: number;
  generatedAt: number;
  summary: UsageSummaryTotals;
  days: UsageDay[];
  models: UsageModel[];
  providers: UsageProvider[];
  apps: UsageAppSummary[];
  accounts: UsageAccount[];
  sourceFilter?: UsageSourceFilter;
  legacyUnclassifiedRequests?: number;
}

export interface UsageSummaryFilterInput {
  provider?: string | null;
  model?: string | null;
  apiKeyId?: string | null;
  sourceFilter?: UsageSourceFilter;
  /** Internal snapshot, never a client-supplied list or part of the response echo. */
  configuredApiKeyIds?: readonly string[];
}

/**
 * Echo of an applied API-key/provider/model projection.
 *
 * Present only on a filtered response so a consumer can distinguish "no rows
 * matched" from "no traffic in this window", and can tell that the totals it
 * is reading are a projection rather than the whole window.
 */
export interface UsageFilterEcho {
  provider: string | null;
  model: string | null;
  apiKeyId: string | null;
  matched: boolean;
  /**
   * True when a retained row came from a combo attribution. Cost partitions
   * cleanly across attempts, but a combo request is counted once per
   * participating model, so a filtered REQUEST count can exceed the number of
   * distinct requests. Cost is unaffected.
   */
  comboOverlap: boolean;
}

import {
  normalizeExactFilterValue,
  normalizeFilterValue,
  StreamingUsageSummaryAccumulator,
} from "./summary-accumulator";
import type { UsageAccumulatorMode, UsageSummaryAccumulator } from "./summary-accumulator";
export type { UsageAccumulatorMode, UsageAttribution, UsageSummaryAccumulator } from "./summary-accumulator";
export {
  MAX_USAGE_MODEL_BREAKDOWN_ROWS,
  USAGE_SUMMARY_SHAPE_VERSION,
  parseRange,
  parseUsageSurface,
  rangeWindow,
  usageAttributions,
} from "./summary-accumulator";
export function createUsageSummaryAccumulator(options?: {
  filter?: UsageSummaryFilterInput;
  mode?: UsageAccumulatorMode;
  window?: UsageTimeWindow;
}): UsageSummaryAccumulator {
  return new StreamingUsageSummaryAccumulator(options);
}

export function summarizeUsage(
  entries: PersistedUsageEntry[],
  range: UsageRange,
  now: number,
  surface: UsageSurface = "all",
): UsageSummary {
  const accumulator = createUsageSummaryAccumulator();
  for (const entry of entries) accumulator.add(entry);
  return accumulator.summarize(range, now, surface);
}

/**
 * Narrow an already-summarised window to one provider and/or model.
 *
 * The compatibility wrapper feeds source rows through a filter-bound streaming
 * accumulator. The management route can use the same accumulator directly and
 * still keep filtered results outside its unfiltered `range:surface` cache.
 *
 * Totals are recomputed from the retained rows. For combo traffic a request is
 * counted once per participating model, so a filtered request count can exceed
 * the number of distinct requests; `comboOverlap` reports when that is
 * possible. Cost is unaffected — combo cost is attributed per attempt, so it
 * partitions across models rather than repeating.
 *
 * `accounts` is emptied whenever a filter is active: account rows are not
 * provider-partitioned in a way this projection could honestly re-derive, and
 * unfiltered account totals sitting beside filtered model totals would invite
 * exactly the wrong reading.
 */
export function projectUsageSummary<T extends UsageSummary>(
  summary: T,
  filter: UsageSummaryFilterInput,
  entries?: PersistedUsageEntry[],
): T & { filter?: UsageFilterEcho } {
  const provider = normalizeFilterValue(filter.provider);
  const model = normalizeFilterValue(filter.model);
  const apiKeyId = normalizeExactFilterValue(filter.apiKeyId);
  if (provider === null && model === null && apiKeyId === null && !filter.sourceFilter) return summary;
  const accumulator = createUsageSummaryAccumulator({
    filter: { provider, model, apiKeyId, ...(filter.sourceFilter ? { sourceFilter: filter.sourceFilter } : {}),
      ...(filter.configuredApiKeyIds ? { configuredApiKeyIds: filter.configuredApiKeyIds } : {}) },
    ...(summary.customWindow && summary.since !== null && summary.until !== undefined
      ? { window: { since: summary.since, until: summary.until } } : {}),
  });
  for (const entry of entries ?? []) accumulator.add(entry);
  const projected = accumulator.summarize(summary.range, summary.generatedAt, summary.surface);
  // The unfiltered count describes every row; a filtered projection carries it only when the
  // filter is a source filter that recounted it, exactly as the accumulator's own output does.
  const { legacyUnclassifiedRequests: _unfilteredLegacy, ...unfiltered } = summary;
  return {
    ...unfiltered as T,
    summary: projected.summary,
    days: projected.days,
    models: projected.models,
    providers: projected.providers,
    apps: projected.apps,
    accounts: projected.accounts,
    ...(projected.sourceFilter ? { sourceFilter: projected.sourceFilter, legacyUnclassifiedRequests: projected.legacyUnclassifiedRequests } : {}),
    filter: projected.filter,
  };
}

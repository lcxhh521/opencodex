import { captureInitialSelectionBaseline, finalizeInitialModelSelection } from "../../providers/initial-model-selection-runtime";
import { captureModelDiscoveryBaseline, finalizeModelDiscovery, projectSupersededModelDiscovery } from "../../providers/new-model-policy-runtime";
import { CatalogGatherBusyError } from "../../codex/catalog/routed-gather";
import { observeModelCacheRevision, readableSupersededModelDiscovery } from "../../codex/model-cache";
import { initialModelSelectionPending } from "../../providers/initial-model-selection";
import { isPassiveRead } from "../../lib/passive-read";
import type { CatalogModel } from "../../codex/catalog";
import { uniqueCatalogModelsForPublicList } from "../../codex/catalog";
import { getProviderRegistryEntry, providerMatchesRegistryTransport } from "../../providers/registry";
import type { OcxClaudeDesktopProfile, OcxConfig, OcxProviderConfig } from "../../types";
import type { DesktopProfileModel } from "../../claude/desktop-profile";

export function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function parseDebugLogQuery(url: URL): { after: number; limit: number } {
  const after = Number(url.searchParams.get("after") ?? url.searchParams.get("since") ?? "0");
  const limit = Number(url.searchParams.get("limit") ?? "500");
  return {
    after: Number.isFinite(after) && after > 0 ? after : 0,
    limit: Number.isFinite(limit) && limit > 0 ? Math.min(limit, 2000) : 500,
  };
}

export type {
  CostEstimateReason,
  CostResult,
  DecodeTimingBasis,
  DecodeTokPerSecondResult,
  MetricSource,
  MetricUnavailableReason,
  TokPerSecondResult,
} from "./log-display-metrics";
export {
  costResult,
  decodeTokPerSecondResult,
  publicLogUsage,
  requestLogDto,
  tokPerSecondResult,
  unavailableCostReason,
} from "./log-display-metrics";

export async function fetchAllModels(
  config: OcxConfig,
  options: {
    /** Filled with each provider's content revision as of the moment its rows were chosen. */
    providerContentRevisions?: Map<string, string>;
    /** The response renders visibility from this detached state. */
    publishProjection?: (projection: OcxConfig) => void;
    allowSuperseded?: boolean;
  } = {},
): Promise<CatalogModel[]> {
  // A Remote Link read: no upstream, no initial selection, no write (#6959).
  if (isPassiveRead()) return [];
  const { gatherRoutedModels } = await import("../../codex/catalog");
  const baseline = captureInitialSelectionBaseline(config);
  const discoveryBaseline = captureModelDiscoveryBaseline(config);
  const revisions = options.providerContentRevisions ?? new Map<string, string>();
  const outcomes: Array<{ provider: string; state: "authoritative" | "degraded" }> = [];
  const models = await gatherRoutedModels(config, {
    providerModelOutcomes: outcomes,
    providerContentRevisions: revisions,
  });
  const authoritative = new Set(outcomes.filter(outcome => outcome.state === "authoritative").map(outcome => outcome.provider));
  const superseded = [...revisions].filter(([provider, revision]) => observeModelCacheRevision(provider) !== revision);
  if (superseded.length > 0) {
    const { allowSuperseded, publishProjection } = options;
    if (!allowSuperseded || !publishProjection) throw new CatalogGatherBusyError();
    for (const [provider, revision] of superseded) {
      const readable = readableSupersededModelDiscovery(provider, revision);
      if (readable === null) throw new CatalogGatherBusyError();
      if (readable === "caller-local") authoritative.add(provider);
    }
    const projection = projectSupersededModelDiscovery(config, discoveryBaseline, models,
      [...authoritative]);
    if (!projection) throw new CatalogGatherBusyError();
    publishProjection(projection);
    return models;
  }
  finalizeInitialModelSelection(config, baseline, uniqueCatalogModelsForPublicList(models), [...authoritative]);
  let publicationConfig = config;
  if (!finalizeModelDiscovery(config, discoveryBaseline, models, [...authoritative], revisions,
    projection => { publicationConfig = projection; options.publishProjection?.(projection); })) {
    throw new CatalogGatherBusyError();
  }
  if (publicationConfig !== config && !options.publishProjection) {
    // Other consumers keep their live config, so only return rows visible under the projection.
    const { filterCatalogVisibleModels } = await import("../../codex/catalog");
    return filterCatalogVisibleModels(models, publicationConfig);
  }
  return models;
}

export interface GrokCandidateModel {
  id: string;
  contextWindow?: number;
  native: boolean;
}

/** Configuration pickers may retain disabled choices, but never offer provisional models. */
export async function fetchInitializedModels(config: OcxConfig): Promise<CatalogModel[]> {
  return (await fetchAllModels(config)).filter(model => !initialModelSelectionPending(config.providers[model.provider]));
}

/**
 * The model list `syncGrokConfig` would inject, BEFORE the user's exclusions. The Grok
 * page needs this to show a switch for a model the user has already excluded — such a
 * model is absent from the fence, so readGrokStatus alone could never list it. Built
 * from the same two sources as the sync so the two can never disagree.
 */
export async function fetchGrokCandidateModels(config: OcxConfig): Promise<GrokCandidateModel[]> {
  const { filterCatalogVisibleModels, nativeContextLimits, nativeOpenAiContextWindow, visibleNativeSlugs } = await import("../../codex/catalog");
  const routed = filterCatalogVisibleModels(await fetchAllModels(config), config);
  return [
    ...visibleNativeSlugs(config).map(id => {
      const contextWindow = nativeOpenAiContextWindow(id, nativeContextLimits(config));
      return { id, native: true, ...(contextWindow !== undefined ? { contextWindow } : {}) };
    }),
    ...routed.map(m => ({
      id: m.alias ?? `${m.provider}/${m.id}`,
      native: false,
      ...(m.contextWindow !== undefined ? { contextWindow: m.contextWindow } : {}),
    })),
  ];
}

export function stripRegistryOnlyStaticHeaders(name: string, provider: OcxProviderConfig): OcxProviderConfig {
  const entry = providerMatchesRegistryTransport(name, provider) ? getProviderRegistryEntry(name) : undefined;
  if (!entry?.staticHeaders || !provider.headers) return provider;
  const headerEntries = Object.entries(provider.headers);
  const staticEntries = Object.entries(entry.staticHeaders);
  if (headerEntries.length !== staticEntries.length) return provider;
  const matchesRegistryStaticHeaders = staticEntries.every(([key, value]) => provider.headers?.[key] === value);
  if (!matchesRegistryStaticHeaders) return provider;
  const { headers: _headers, ...rest } = provider;
  return rest;
}

/** Shared Desktop profile DTO builder for the management API and CLI. */
export async function buildClaudeDesktopState(config: OcxConfig, stored?: OcxClaudeDesktopProfile) {
  const { filterCatalogVisibleModels, nativeContextLimits, nativeOpenAiContextWindow, desktopVisibleNativeSlugs } = await import("../../codex/catalog");
  const { routeSupportsOneMillion } = await import("../../claude/long-context");
  const { reconcileDesktopProfile, renderDesktopProfile } = await import("../../claude/desktop-profile");
  const { isDesktop3pLabelValid } = await import("../../claude/desktop-3p-guard");
  const { configuredRoutedModelLabel } = await import("../../codex/catalog/model-hints");
  const routed = filterCatalogVisibleModels(await fetchAllModels(config), config);
  const profileModels: DesktopProfileModel[] = [
    // Native rows carry their real context window from the same accessor the Grok sync
    // uses — otherwise Sol's 372k and gpt-5.5's 272k render as blank on Desktop.
    ...desktopVisibleNativeSlugs(config).map(id => {
      const contextWindow = nativeOpenAiContextWindow(id, nativeContextLimits(config));
      return { route: `native/${id}`, label: `${id} (native)`,
        ...(contextWindow !== undefined ? { contextWindow } : {}) };
    }),
    ...routed.map(model => ({
      route: `${model.provider}/${model.id}`,
      label: configuredRoutedModelLabel(config, model.provider, model.id, isDesktop3pLabelValid) ?? `${model.id} (${model.provider})`,
      ...(typeof model.contextWindow === "number" ? { contextWindow: model.contextWindow } : {}),
    })),
  ];
  const profile = reconcileDesktopProfile(stored ?? config.claudeCode?.desktopProfile, profileModels);
  if (config.claudeCode?.desktopNativeModels === false) {
    for (const route of Object.keys(profile.assignments)) {
      if (route.startsWith("native/")) delete profile.assignments[route];
    }
    for (const family of ["opus", "fable", "sonnet", "haiku"] as const) {
      const current = profile.defaults[family];
      if (current?.startsWith("native/")) {
        profile.defaults[family] = Object.keys(profile.assignments)
          .filter(route => profile.assignments[route]?.family === family)
          .sort()[0] ?? null;
      }
    }
  }
  const available = new Set(profileModels.map(model => model.route));
  const modelByRoute = new Map(profileModels.map(model => [model.route, model]));
  // Effort support: routed models with a non-empty reasoningEfforts ladder support effort;
  // native models always support it (Anthropic native effort).
  const effortByRoute = new Map<string, boolean>();
  for (const m of routed) {
    effortByRoute.set(`${m.provider}/${m.id}`, Array.isArray(m.reasoningEfforts) && m.reasoningEfforts.length > 0);
  }
  for (const id of desktopVisibleNativeSlugs(config)) {
    effortByRoute.set(`native/${id}`, true);
  }
  const { desktopRouteVisible, filterDesktopModelsByVisibility, readDesktopModelVisibility } = await import("../../claude/desktop-model-visibility");
  const visibility = readDesktopModelVisibility(config.claudeCode);
  const models = Object.keys(profile.assignments).sort().map(route => ({
    route,
    label: modelByRoute.get(route)?.label ?? route,
    available: available.has(route),
    // Desktop list membership (#7702), separate from the tier assignment below.
    visible: desktopRouteVisible(visibility, route),
    ...(modelByRoute.get(route)?.contextWindow ? { contextWindow: modelByRoute.get(route)!.contextWindow } : {}),
    effortSupported: effortByRoute.get(route) ?? false,
    // Read-only view of the 1M capability the written Desktop config already emits,
    // derived from the SAME predicate so the dashboard chip can never disagree.
    supports1m: routeSupportsOneMillion(route, modelByRoute.get(route)?.contextWindow),
    assignment: profile.assignments[route]!,
  }));
  const rendered = renderDesktopProfile(profile, profileModels);
  const selected = filterDesktopModelsByVisibility(
    rendered.map(model => ({ ...model, anthropicFamilyTier: model.family })),
    rendered.map(model => model.route),
    visibility,
  );
  // Match the writer's empty-selection fallback without changing the saved intent.
  const listed = selected.length > 0 ? selected : rendered;
  return {
    profile,
    models,
    rendered,
    visibility: visibility ?? null,
    // What the next apply writes, including generateDesktop3pModels' empty-selection fallback.
    listed: listed.map(({ route, name, label, family, isFamilyDefault }) => ({ route, name, label, family, isFamilyDefault: !!isFamilyDefault })),
    port: config.port,
  };
}

/**
 * The `/api/models` row list and its projection into export models.
 *
 * Extracted from model-routes.ts so `/api/client-config` and the integration
 * routes read the SAME visible-model list. Two callers computing "which models
 * does this user actually have" independently is how the export and the toggle
 * would quietly disagree about what a client was told.
 *
 * Bodies are unchanged from their previous home; only `export` was added.
 */
import { type ModelCapabilitySourceFields } from "./model-capability-sources";
import { CatalogModel } from "../../codex/catalog";
import { expireModelCache, getProviderDiscoveryStatus, observeModelCacheRevision } from "../../codex/model-cache";
import { catalogModelSlug, uniqueCatalogModelsForPublicList } from "../../codex/catalog";
import {
  effectiveModelDefaultReasoningEffort,
  effectiveModelReasoningEfforts,
  inheritedModelDefaultReasoningEffort,
  inheritedModelReasoningEfforts,
  reasoningOverrideFor,
  type CatalogLadderLookup,
} from "./model-reasoning";
export {
  effectiveModelDefaultReasoningEffort,
  effectiveModelReasoningEfforts,
  inheritedModelDefaultReasoningEffort,
  inheritedModelReasoningEfforts,
  reasoningOverrideFor,
  type CatalogLadderLookup,
};
import { SUPPORTED_NATIVE_OPENAI_SLUGS } from "../../codex/catalog/native-models";
import { knownReasoningSupport, knownToolsSupport, type EffectiveModelExportMetadata, type ExportModel } from "../../clients/config-export/contracts";
import { resolveExportReasoningAxes } from "../../clients/config-export/reasoning-metadata";
import { modelRecordValue, sanitizeCodexReasoningEfforts } from "../../reasoning-effort";
import { listManagementModelRows } from "./management-model-row-list";
export { listManagementModelRows };
import { OcxConfig } from "../../types";
import { enrichProviderFromRegistry } from "../../providers/derive";
import { CatalogGatherBusyError, gatherRoutedModels, type GatherRoutedModelsOptions } from "../../codex/catalog/routed-gather";
import { agyCatalogSelection } from "../../adapters/agy-acp/profiles";
import { isProviderDiscoveryInFlight, withProviderDiscoveryInFlight } from "../../codex/catalog/provider-models";
import { captureModelDiscoveryBaseline, finalizeModelDiscovery } from "../../providers/new-model-policy-runtime";
import { initialModelSelectionPending } from "../../providers/initial-model-selection";
import { captureInitialSelectionBaseline, finalizeInitialModelSelection } from "../../providers/initial-model-selection-runtime";
import { routedCatalogAuthority } from "../../router";
import { isKimiCodingCatalogProvider } from "../../providers/kimi-catalog-authority";
import { type ModelRowPrice } from "./model-row-price";

/** Admit one manual discovery without joining work started by any caller. */
export async function refreshProviderDiscovery(config: OcxConfig, name: string) {
  const provider = config.providers[name];
  if (!provider || provider.disabled || provider.adapter === "jev-decision") return undefined;
  if (isProviderDiscoveryInFlight(name)) return "in-progress" as const;
  const kimiCoding = isKimiCodingCatalogProvider(name, provider.baseUrl);
  let authority = provider.adapter === "agy-acp" ? agyCatalogSelection()?.authority : undefined;
  if (authority === undefined && kimiCoding) {
    // Compare scoped cooldowns against the current Kimi identity, not provider scope.
    try { authority = routedCatalogAuthority(name, provider); } catch { authority = undefined; }
  }
  // An unresolved Kimi identity (expired or reauth-required account) must not match a stored
  // scoped failure; keep the gather path so it can refresh the credential.
  if (!expireModelCache(name, authority, kimiCoding && authority === undefined)) {
    return getProviderDiscoveryStatus(name);
  }
  return withProviderDiscoveryInFlight(name, async () => {
    const baseline = captureModelDiscoveryBaseline(config);
    const initial = initialModelSelectionPending(provider) ? captureInitialSelectionBaseline(config) : null;
    const outcomes: NonNullable<GatherRoutedModelsOptions["providerModelOutcomes"]> = [];
    const revisions = new Map<string, string>();
    const models = await gatherRoutedModels(config, {
      onlyProvider: name, providerModelOutcomes: outcomes, providerContentRevisions: revisions,
    });
    // A later full gather can start while this action runs. Its publication is not this action's receipt.
    if (observeModelCacheRevision(name) !== revisions.get(name)) return undefined;
    const discovery = getProviderDiscoveryStatus(name);
    if (discovery?.status === "ok" && outcomes.some(outcome => outcome.state === "authoritative")) {
      if (initial) finalizeInitialModelSelection(config, { ...initial, providers: [name] },
        uniqueCatalogModelsForPublicList(models), [name]);
      if (!finalizeModelDiscovery(config, baseline, models, [name], revisions)) throw new CatalogGatherBusyError();
    }
    return discovery;
  });
}

/**
 * One row of the `/api/models` list. Routed rows spread a `CatalogModel`, so the shape is
 * that model plus the identity/visibility fields this boundary computes for every row
 * regardless of source. `disabled` is always present; the rest vary by row origin.
 */
export type ManagementModelRow = Partial<CatalogModel> & {
  provider: string;
  id: string;
  namespaced: string;
  disabled: boolean;
  /** The selector crosses a provider boundary through a configured blocked-model redirect. */
  compactionRecoveryRedirected?: true;
  initialSelectionPending?: boolean;
  native?: boolean;
  custom?: boolean;
  customId?: string;
  manualPricing?: boolean;
  /** Effective price and its source; absent when no tier can price the model. Never set on combos. */
  price?: ModelRowPrice;
  fastRowAvailable?: boolean;
  displayNameOverride?: string;
  displayNameSource?: "operator" | "provider" | "fallback";
  /**
   * The modality declaration a per-model editor writes, read from the same sources the runtime
   * consults. It is separate from the row's own `inputModalities` because that one is the
   * CATALOG value: an editor that pre-fills from the catalog while writing the declaration shows
   * one thing and saves another, so its own writes never appear to take.
   */
  inputModalitiesDeclared?: string[];
  /**
   * The runtime's verdict on whether the Vision Sidecar describes this model's images, from
   * the same predicate the request path consults (legacy `noVisionModels`, registry
   * enrichment, explicit declarations, custom rows). `inputModalitiesDeclared` cannot answer
   * this: a model covered ONLY by legacy `noVisionModels` has no declaration while its
   * advertised modalities are widened to image, so a client inferring consumer status from
   * declared-vs-advertised modalities misclassifies the row after reload.
   */
  visionSidecarConsumer?: boolean;
  /** Exact stored context override, distinct from the effective catalog window. */
  contextWindowDeclared?: number;
  /**
   * True when the provider config actually CHANGES reasoning for this model. A persisted key is
   * not proof of an operator edit — OpenCodex itself writes the registry ladder into the provider
   * config — so this compares values against what the model would inherit anyway.
   */
  reasoningOverridden?: boolean;
  /** Per-axis provenance and same-name estimates (`model-capability-sources.ts`); routed rows only. */
  capabilitySources?: ModelCapabilitySourceFields["capabilitySources"];
  inferredCapabilities?: ModelCapabilitySourceFields["inferredCapabilities"];
  /**
   * Tool support a canonical source positively asserts (native identity, a catalog row's
   * `"tools"` capability, or the parallel-call opt-in — the same evidence
   * `src/routing/capability.ts` counts). A row without positive evidence stays absent:
   * unknown is not false.
   */
  supportsTools?: boolean;
  /**
   * A canonical source's explicit capability, or positive evidence from reasoning efforts
   * or delivered summaries. Absent means unknown; an empty ladder alone says only that
   * effort is not adjustable, not that the model cannot reason.
   */
  supportsReasoning?: boolean;
  /**
   * Effective export projection for a row, resolved from canonical sources only — for a
   * custom row the full effective view (the raw override fields above stay exactly what the
   * editor wrote), for routed and native rows the authoritative declared default where the
   * row's own `defaultReasoningEffort` is the picker's preference order instead. Additive on
   * `/api/models`, and its PRESENCE is the authority signal: an absent field inside it means
   * "no declared value", never "fall back to the row".
   */
  exportMetadata?: EffectiveModelExportMetadata;
};

/** Resolve the exact text and source shown for one routed discovered model. */
export function effectiveManagementDisplayName(
  config: Pick<OcxConfig, "providers">,
  model: CatalogModel,
): Pick<ManagementModelRow, "displayName" | "displayNameOverride" | "displayNameSource"> {
  const provider = config.providers[model.provider];
  const configured = provider?.modelDisplayNames;
  if (configured && Object.hasOwn(configured, model.id)) {
    const displayName = configured[model.id]?.trim();
    if (displayName) {
      return { displayName, displayNameOverride: displayName, displayNameSource: "operator" };
    }
  }
  const providerDisplayName = model.displayName?.trim();
  if (providerDisplayName) return { displayName: providerDisplayName, displayNameSource: "provider" };
  return { displayName: catalogModelSlug(model), displayNameSource: "fallback" };
}

/**
 * The modality declaration an editor writes, resolved the way the runtime resolves it: an exact
 * `modelCapabilities` entry first, then the legacy `modelInputModalities` record, both after the
 * registry has filled in whatever the saved config predates.
 */
export function declaredModelInputModalities(
  config: OcxConfig,
  providerName: string,
  modelId: string,
): string[] | undefined {
  const provider = config.providers[providerName];
  if (!provider) return undefined;
  const enriched = {
    ...provider,
    ...(provider.modelInputModalities ? { modelInputModalities: { ...provider.modelInputModalities } } : {}),
    ...(provider.modelCapabilities ? { modelCapabilities: { ...provider.modelCapabilities } } : {}),
  };
  enrichProviderFromRegistry(providerName, enriched);
  const declared = enriched.modelCapabilities?.[modelId]?.inputModalities
    ?? modelRecordValue(enriched.modelInputModalities, modelId);
  return Array.isArray(declared) && declared.length > 0 ? [...declared] : undefined;
}

export function toExportModel(row: ManagementModelRow): ExportModel {
  const effective = row.exportMetadata;
  const contextWindow = effective?.contextWindow ?? row.contextWindow;
  const maxTokens = effective?.maxTokens ?? row.maxOutputTokens;
  const maxInputTokens = effective?.maxInputTokens ?? row.maxInputTokens;
  const inputModalities = effective?.inputModalities ?? row.inputModalities;
  const { supportsThinkingToggle, supportsReasoningEffort, defaultThinkingEnabled,
    reasoningEfforts, defaultReasoningEffort } = resolveExportReasoningAxes(effective, row);
  const supportsReasoningSummaries = effective?.supportsReasoningSummaries ?? row.supportsReasoningSummaries;
  // Projection first, then the row's own explicit boolean (an external producer may state
  // false, which is evidence), and only then derivation from positive evidence.
  const supportsTools = effective?.supportsTools
    ?? row.supportsTools
    ?? knownToolsSupport({
      capabilities: row.capabilities,
      parallelToolCalls: row.parallelToolCalls,
      native: row.native,
    });
  const supportsReasoning = effective?.supportsReasoning
    ?? row.supportsReasoning
    ?? knownReasoningSupport({ ...row, supportsThinkingToggle, supportsReasoningEffort,
      reasoningEfforts, supportsReasoningSummaries });
  return {
    namespaced: row.namespaced,
    provider: row.provider,
    id: row.id,
    fastRowAvailable: row.fastRowAvailable === true,
    ...(row.native ? { native: true } : {}),
    ...(row.displayName && row.displayNameSource !== "fallback" ? { displayName: row.displayName } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(maxInputTokens !== undefined ? { maxInputTokens } : {}),
    ...(inputModalities ? { inputModalities } : {}),
    // An empty array is a declaration ("no rungs"), and `[]` is truthy: it survives here.
    ...(reasoningEfforts ? { reasoningEfforts } : {}),
    ...(typeof supportsThinkingToggle === "boolean" ? { supportsThinkingToggle } : {}),
    ...(typeof supportsReasoningEffort === "boolean" ? { supportsReasoningEffort } : {}),
    ...(typeof defaultThinkingEnabled === "boolean" ? { defaultThinkingEnabled } : {}),
    ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
    // An explicit false is evidence and survives; only derivation is true-or-nothing.
    ...(typeof supportsTools === "boolean" ? { supportsTools } : {}),
    ...(typeof supportsReasoning === "boolean" ? { supportsReasoning } : {}),
    ...(supportsReasoningSummaries !== undefined ? { supportsReasoningSummaries } : {}),
  };
}

export {
  exportSnapshotIdentity,
  loadExportModels,
  previewExportModels,
  previewExportSnapshot,
  resetExportSnapshotForTests,
} from "./model-export-snapshot";

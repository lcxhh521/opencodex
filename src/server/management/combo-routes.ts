import { createHash, randomUUID } from "node:crypto";
import { handleComboPutRoute } from "./combo-put-route";
import { readFileSync } from "node:fs";
import type { CatalogModel } from "../../codex/catalog";
import { catalogModelSlug, invalidateCodexModelsCache, nativeModelRows, uniqueCatalogModelsForPublicList } from "../../codex/catalog";
import {
  DEFAULT_SUBAGENT_MODELS,
  codexAutoStartEnabled,
  deleteConfigTopLevelKey,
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
import { providerDestinationResolvedError } from "../../lib/destination-policy";
import { enrichProviderFromCatalog, listKeyLoginProviders } from "../../oauth/key-providers";
import { deriveProviderPresets } from "../../providers/derive";
import { providerCodexAccountMode } from "../../providers/registry";
import { routedSlug, slugEquals } from "../../providers/slug-codec";
import { clearProviderQuotaCache, fetchProviderQuotaReports } from "../../providers/quota";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import {
  CODEX_ACCOUNT_NAMESPACE_COMBO_ALIAS_COLLISION_ERROR,
  codexAccountNamespaceForModel,
} from "../../codex/account-namespace-match";
import { clearThreadAccountMap } from "../../codex/routing";
import { primeCodexPoolQuotas } from "../../codex/auth-api";
import { DEFAULT_PROVIDER_CONTEXT_CAP, globalContextCapValue, providerContextCap, providerContextCaps, setAllProviderContextCaps, setGlobalContextCapValue, setProviderContextCap } from "../../providers/context-cap";
import { resolveCodexHomeDir } from "../../codex/home";
import { readUsageEntries } from "../../usage/log";
import { getUsageDebugLogEntries } from "../../usage/debug";
import { parseRange, parseUsageSurface, summarizeUsage } from "../../usage/summary";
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
import { mergeModelCapabilities, modelCapabilitiesConfigError } from "../../config/provider-validation";
import { modelRecordValue } from "../../reasoning-effort";
import { commitProviderPatch } from "./provider-patch-transaction";
import { ConfigWritePublishedError } from "../../config/persist-unlocked";
import { readConfigFileSnapshot } from "../../config/diagnostics";
import { adoptPersistedCombos } from "../../config/live-reconcile";
import {
  customRowInputModalities,
  isVisionSidecarConsumer,
  modelAcceptsImageInput,
} from "../../vision/eligibility";
import type { OcxClaudeCodeConfig, OcxComboConfig, OcxConfig, OcxCustomModel, OcxProviderConfig, OcxComboCooldownWaitPolicy } from "../../types";
import { drainAndShutdown } from "../lifecycle";
import { notifyLiveConfigObservers, reconcileLiveStateStores } from "../../lib/state-store-registrations";
import { filterRequestLogs, getRequestLogEntries, type RequestLogEntry } from "../request-log";
import { estimateComboCost, estimateRequestCost, normalizeCostTokens, tokensPerSecond } from "../../usage/cost";
import type { PersistedUsageAttempt } from "../../usage/log";
import { isAllowedRequestOrigin, jsonResponse, providerManagementConfigError, publicProviderBaseUrl, safeConfigDTO } from "../auth-cors";
import { applySystemEnvToggle } from "../system-env";

import { isPlainRecord, parseDebugLogQuery, tokPerSecondResult, unavailableCostReason, costResult, requestLogDto, stripRegistryOnlyStaticHeaders, fetchAllModels } from "./shared";
import type { MetricUnavailableReason, TokPerSecondResult, CostEstimateReason, CostResult, MetricSource } from "./shared";
import type { ManagementContext } from "./context";
import { readManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";
import { shadowCallTargetError } from "./shadow-call-validation";
import { decisionModelRouteError, normalizeDecisionModelSelector } from "./decision-model-validation";
import { comboConfigIssues, resolveComboId } from "../../combos/types";
import { COMBO_DEFAULT_WAIT_FOR_COOLDOWN_MS } from "../../combos";


/**
 * Management wire shape: omit fields whose value is the default, so GET responses and
 * persisted config stay sparse. A default echoed here would be written straight back by
 * any client that round-trips GET into PUT, which is how an unset option ends up
 * materialized in every user's config.json.
 */
export function sparseComboConfig<T extends {
  cooldownMs?: number;
  waitForCooldownMs?: number;
  cooldownWaitPolicy?: OcxComboCooldownWaitPolicy | null;
  imageInput?: "auto" | "disabled";
  reasoningEffortMode?: "strict" | "adaptive";
  defaultEffortMode?: "fallback" | "force";
  jevEffortMode?: "decide" | "client";
  capabilityPolicy?: "intersection" | "union";
  contextWindowPolicy?: "min" | "max";
  onUnservable?: "degrade" | "reject";
}>(combo: T): Omit<T, "cooldownMs" | "waitForCooldownMs" | "cooldownWaitPolicy" | "imageInput" | "reasoningEffortMode" | "defaultEffortMode" | "jevEffortMode" | "capabilityPolicy" | "contextWindowPolicy" | "onUnservable"> & {
  cooldownMs?: number;
  waitForCooldownMs?: number;
  cooldownWaitPolicy?: OcxComboCooldownWaitPolicy;
  imageInput?: "disabled";
  reasoningEffortMode?: "adaptive";
  defaultEffortMode?: "force";
  jevEffortMode?: "client";
  capabilityPolicy?: "union";
  contextWindowPolicy?: "max";
  onUnservable?: "reject";
} {
  const {
    cooldownMs,
    waitForCooldownMs,
    cooldownWaitPolicy,
    imageInput,
    reasoningEffortMode,
    defaultEffortMode,
    jevEffortMode,
    capabilityPolicy,
    contextWindowPolicy,
    onUnservable,
    ...rest
  } = combo;
  return {
    ...rest,
    ...(cooldownMs !== undefined ? { cooldownMs } : {}),
    // #5691: the normalizer yields null for "unset"; persisting that would put a
    // meaningless key in every stored combo. Only the opt-in value is written.
    ...(cooldownWaitPolicy ? { cooldownWaitPolicy } : {}),
    ...(waitForCooldownMs !== undefined && waitForCooldownMs !== COMBO_DEFAULT_WAIT_FOR_COOLDOWN_MS
      ? { waitForCooldownMs }
      : {}),
    ...(imageInput === "disabled" ? { imageInput: "disabled" as const } : {}),
    ...(reasoningEffortMode === "adaptive" ? { reasoningEffortMode: "adaptive" as const } : {}),
    ...(defaultEffortMode === "force" ? { defaultEffortMode: "force" as const } : {}),
    ...(jevEffortMode === "client" ? { jevEffortMode: "client" as const } : {}),
    ...(capabilityPolicy === "union" ? { capabilityPolicy: "union" as const } : {}),
    ...(contextWindowPolicy === "max" ? { contextWindowPolicy: "max" as const } : {}),
    ...(onUnservable === "reject" ? { onUnservable: "reject" as const } : {}),
  };
}

interface VisionSidecarTarget {
  provider: string;
  model: string;
}

export function comboRevision(combo: OcxComboConfig): string {
  const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
    : isPlainRecord(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
  return createHash("sha256").update(JSON.stringify(canonical(combo))).digest("hex");
}

/** `stored` carries the persisted combos when the durable check refused the save. */
export class ComboRevisionConflict extends Error {
  constructor(readonly stored?: Readonly<Record<string, OcxComboConfig>>) { super("combo revision conflict"); }
}

/**
 * Nothing reloads the live config when another process edits the file, so the
 * dashboard's refresh after a durable conflict would read the same stale combo and
 * every retry would conflict again. Adopt the stored source and destination combos;
 * the next rebasing save would have adopted these unedited disk values anyway.
 * One disk edit can move a public model id (alias) between combos, so a live row that
 * would share an adopted row's public id is adopted too when its stored value differs;
 * otherwise two combos would advertise the same model and routing would pick the first.
 * Returns the ids whose live combo changed.
 */
export function adoptStoredCombos(config: OcxConfig, stored: Readonly<Record<string, OcxComboConfig>>, ids: readonly string[]): string[] {
  const differs = (comboId: string): boolean => {
    const durable = Object.hasOwn(stored, comboId) ? stored[comboId] : undefined;
    const live = config.combos?.[comboId];
    if (durable === undefined) return live !== undefined;
    return live === undefined || comboRevision(live) !== comboRevision(durable);
  };
  const publicId = (comboId: string, combo: OcxComboConfig): string =>
    (typeof combo.alias === "string" ? combo.alias.trim() : "") || `combo/${comboId}`;
  const adopt = new Set([...new Set(ids)].filter(differs));
  for (let grew = adopt.size > 0; grew;) {
    grew = false;
    const prospective: Record<string, OcxComboConfig> = { ...config.combos };
    for (const comboId of adopt) {
      if (Object.hasOwn(stored, comboId)) prospective[comboId] = stored[comboId]!;
      else delete prospective[comboId];
    }
    const owners = new Map<string, string[]>();
    for (const [comboId, combo] of Object.entries(prospective)) {
      const key = publicId(comboId, combo);
      owners.set(key, [...(owners.get(key) ?? []), comboId]);
    }
    for (const sharing of owners.values()) {
      if (sharing.length < 2 || !sharing.some(comboId => adopt.has(comboId))) continue;
      for (const comboId of sharing) {
        if (adopt.has(comboId) || !differs(comboId)) continue;
        adopt.add(comboId);
        grew = true;
      }
    }
  }
  const changed = [...adopt];
  if (changed.length > 0) adoptPersistedCombos(config, stored, changed);
  return changed;
}

/**
 * Request-only PUT field: combo members to declare text-only so the Vision Sidecar
 * covers them when the combo accepts images. Every entry must be an exact target of
 * the submitted combo, and the whole field is validated before any config mutation.
 * Nothing from here is persisted under config.combos.
 */
export function parseVisionSidecarTargets(
  raw: unknown,
  comboTargetKeys: ReadonlySet<string>,
): { targets?: VisionSidecarTarget[]; error?: string } {
  if (raw === undefined) return {};
  if (!Array.isArray(raw)) return { error: "visionSidecarTargets must be an array" };
  const seen = new Set<string>();
  const targets: VisionSidecarTarget[] = [];
  for (const entry of raw) {
    if (!isPlainRecord(entry)) return { error: "visionSidecarTargets entries must be objects" };
    const provider = typeof entry.provider === "string" ? entry.provider.trim() : "";
    const model = typeof entry.model === "string" ? entry.model.trim() : "";
    if (!provider || !model) {
      return { error: "visionSidecarTargets entries must have nonblank provider and model" };
    }
    const key = `${provider}/${model}`;
    if (!comboTargetKeys.has(key)) {
      return { error: `visionSidecarTargets entry "${key}" is not a target of this combo` };
    }
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push({ provider, model });
  }
  return { targets };
}

/** Handle the `/api/combos` management routes (list, save, delete and related combo endpoints), validating and preserving the opt-in quota signal fields; null when no route matches. */
export async function handleComboRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;

  // Only the Combos page reads the suggested combos' excluded-provider list; load it on demand.
  if (url.pathname === "/api/combo-suggestions" || url.pathname === "/api/combo-suggestions/save") {
    const { handleComboSuggestionRoutes } = await import("./combo-suggestion-routes");
    return handleComboSuggestionRoutes(ctx);
  }

  if (url.pathname === "/api/combos" && req.method === "GET") {
    const selectors = url.searchParams.getAll("fallbackTarget");
    if (selectors.length) {
      if (selectors.length > 64 || selectors.some(selector => selector.length > 512)) {
        return jsonResponse({ error: "Too many or oversized fallback targets" }, 400);
      }
      const { routeConcreteModel } = await import("../../router");
      const { comboTargetRequiresConsent } = await import("../responses/combo-admission-snapshot");
      const routes = Object.fromEntries([...new Set(selectors)].map(selector => {
        const slash = selector.indexOf("/");
        const provider = selector.slice(0, slash);
        const model = selector.slice(slash + 1);
        if (slash < 1 || !model || !Object.hasOwn(config.providers, provider) || config.providers[provider]?.disabled) return [selector, null];
        try {
          const route = routeConcreteModel(config, selector);
          return [selector, {
            provider: route.providerName, model: route.modelId,
            requiresConsent: comboTargetRequiresConsent(config, { provider, model }, true, route),
          }];
        } catch {
          return [selector, null];
        }
      }));
      return jsonResponse({ routes });
    }
    const { comboPublicModelId, getCombo, listComboIds } = await import("../../combos");
    const { configuredComboProviderBilling } = await import("../../combos/billing");
    return jsonResponse({
      combos: listComboIds(config).map(id => {
        const combo = getCombo(config, id)!;
        return {
          id,
          model: comboPublicModelId(id, combo),
          ...sparseComboConfig(combo),
          revision: comboRevision(config.combos![id]!),
        };
      }),
      // The dashboard labels targets with the billing class the quota-only dispatcher applies.
      providerBilling: Object.fromEntries(Object.entries(config.providers)
        .map(([name, provider]) => [name, configuredComboProviderBilling({ ...provider, name })])),
    });
  }

  {
    if (url.pathname === "/api/combos" && req.method === "PUT") return handleComboPutRoute(ctx);
  }

  if (url.pathname === "/api/combos" && req.method === "DELETE") {
    const id = url.searchParams.get("id")?.trim();
    if (!id) return jsonResponse({ error: "id query param is required" }, 400);
    if (!Object.hasOwn(config.combos ?? {}, id)) {
      return jsonResponse({ error: "unknown combo" }, 404);
    }
    const dependents = Object.entries(config.combos ?? {}).filter(([otherId, combo]) =>
      otherId !== id && typeof combo.decisionModel === "string"
      && resolveComboId(config, normalizeDecisionModelSelector(config, combo.decisionModel.trim())) === id,
    ).map(([otherId]) => otherId);
    if (dependents.length) {
      return jsonResponse({ error: `combo "${id}" is referenced by decisionModel in combos: ${dependents.join(", ")}`,
        code: "combo_has_dependent_combos", combos: dependents }, 409);
    }
    const { clearComboSelectionState, clearComboTargetCooldowns } = await import("../../combos");
    delete config.combos![id];
    if (Object.keys(config.combos!).length === 0) deleteConfigTopLevelKey(config, "combos");
    try {
      saveConfigPreservingClaudeCode(config);
    } catch (error) {
      if (error instanceof ConfigWritePublishedError) notifyLiveConfigObservers(config);
      throw error;
    }
    reconcileLiveStateStores();
    clearComboSelectionState(id);
    clearComboTargetCooldowns(id);
    const catalogRefresh = await convergeCodexCatalog();
    return jsonResponse({ success: true, id, catalogRefresh });
  }
  return null;
}

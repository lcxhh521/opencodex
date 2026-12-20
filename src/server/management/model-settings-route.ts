/**
 * PUT /api/model-settings. Model routes keep discovery, catalog and custom rows.
 */
import type { ManagementContext } from "./context";
import { saveConfigPreservingClaudeCode } from "../../config";
import { readDefaultReasoningEffort, readInputModalities, readReasoningEfforts, type DeclaredInputModality } from "./model-field-readers";
import {
  clearModelCache,
} from "../../codex/model-cache";
import {
  hasOwnProvider,
  isValidProviderName,
} from "../../config";
import {
  isValidModelDiscoveryModelId,
} from "../../providers/model-discovery-limits";
import {
  commitProviderPatch,
} from "./provider-patch-transaction";
import {
  pruneModelCapabilityProbes,
} from "../../config/provider-validation";
import {
  ConfigWritePublishedError,
} from "../../config/persist-unlocked";
import {
  CatalogDisposition,
} from "../../codex/convergence-types";
import {
  jsonResponse,
} from "../auth-cors";
import {
  isPlainRecord,
} from "./shared";
import {
  effectiveModelReasoningEfforts,
  inheritedModelReasoningEfforts,
} from "./model-rows";
import {
  readManagementJsonBody,
  rethrowManagementBodyTooLarge,
} from "./body";

export async function handleModelSettingsRoute(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  const persistConfig = deps.saveConfigPreservingClaudeCode ?? saveConfigPreservingClaudeCode;
  /*
   * Per-model overrides for a routed row, addressed by provider + upstream model id.
   *
   * Deliberately not a custom model. A custom model is a row the operator declares; this edits
   * facts about a row that already exists, through the provider-level per-model maps the runtime
   * already reads. Creating a custom model to change one field would replace the row's identity
   * and its discovery provenance, which is the opposite of what an edit means.
   *
   * Every field is optional and `null` CLEARS the declaration rather than writing a default: that
   * is what hands the fact back to the registry, the catalog and the provider, instead of pinning
   * today's answer as an override that silently outlives the data it came from.
   *
   * Display name is not here on purpose. The row already has a dedicated editor for it
   * (PUT /api/providers/{provider}/model-display-names) with its own provenance display; a second
   * control writing the same key is two statements that can drift, and this endpoint's job is the
   * capability axes nothing else edits.
   */
  if (url.pathname === "/api/model-settings" && req.method === "PUT") {
    let parsedBody: unknown;
    try { parsedBody = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    if (!isPlainRecord(parsedBody)) return jsonResponse({ error: "invalid model settings request" }, 400);
    const body = parsedBody;
    for (const key of Object.keys(body)) {
      if (!["provider", "modelId", "contextWindow", "inputModalities", "responsesCustomTools", "reasoningEfforts", "defaultReasoningEffort"].includes(key)) {
        return jsonResponse({ error: `unknown model settings field: ${key}` }, 400);
      }
    }
    const provider = typeof body.provider === "string" ? body.provider.trim() : "";
    const modelId = typeof body.modelId === "string" ? body.modelId : "";
    if (!provider || !modelId) return jsonResponse({ error: "provider and modelId are required" }, 400);
    if (!isValidModelDiscoveryModelId(modelId) || ["__proto__", "constructor", "prototype"].includes(modelId)) {
      return jsonResponse({ error: "modelId must be an exact non-reserved model id" }, 400);
    }
    if (!isValidProviderName(provider) || !hasOwnProvider(config.providers, provider)) {
      return jsonResponse({ error: "unknown model settings provider" }, 400);
    }
    // "openai" is the native passthrough lane and "combo" is a synthetic row: neither is a
    // provider whose per-model maps the runtime consults for these facts.
    if (provider === "openai" || provider === "combo") {
      return jsonResponse({ error: "model settings are only available for routed providers" }, 400);
    }

    const providerConfig = { ...config.providers[provider] };
    const storedLadder = providerConfig.modelReasoningEfforts?.[modelId];

    let contextWindow: number | null | undefined;
    if (body.contextWindow !== undefined) {
      if (body.contextWindow === null) contextWindow = null;
      else if (typeof body.contextWindow === "number" && Number.isSafeInteger(body.contextWindow) && body.contextWindow > 0) {
        contextWindow = body.contextWindow;
      } else return jsonResponse({ error: "contextWindow must be a positive safe integer or null" }, 400);
    }
    let modalities: DeclaredInputModality[] | null | undefined;
    if (body.inputModalities !== undefined) {
      if (body.inputModalities === null) modalities = null;
      else {
        const parsed = readInputModalities(body.inputModalities);
        if (parsed.error) return jsonResponse({ error: parsed.error }, 400);
        // An empty array means "cleared", exactly like null: a model that accepts no modality at
        // all is not a state this surface can express, and storing [] would advertise text-only
        // through a value the catalog then has to special-case.
        // Deduplicated before the unchanged check and before the write: `["text","text"]` against
        // a stored `["text","image"]` passes a length test and an every-member test, so the
        // operator's edit would be dropped as a no-op; when it did differ, the duplicates would be
        // persisted as submitted.
        const unique = parsed.values ? [...new Set(parsed.values)] : [];
        modalities = unique.length > 0 ? unique : null;
      }
    }
    let responsesCustomTools: boolean | null | undefined;
    if (body.responsesCustomTools !== undefined) {
      if (body.responsesCustomTools === null || typeof body.responsesCustomTools === "boolean") {
        responsesCustomTools = body.responsesCustomTools;
      } else return jsonResponse({ error: "responsesCustomTools must be a boolean or null" }, 400);
    }
    let ladder: string[] | null | undefined;
    if (body.reasoningEfforts !== undefined) {
      if (body.reasoningEfforts === null) ladder = null;
      else {
        const parsed = readReasoningEfforts(body.reasoningEfforts, true);
        if (parsed.error) return jsonResponse({ error: parsed.error }, 400);
        ladder = parsed.values ?? [];
      }
    }
    /*
     * Validated against the ladder this write leaves behind, not the one that happens to be stored:
     * a caller replacing both in one request must not be rejected for the value it is replacing, and
     * a default-only request must be judged against the ladder the model actually resolves — which
     * may be the provider-level, registry, native or catalog one, not only a per-model entry.
     * `inheritedModelReasoningEfforts` is what the clear case leaves behind: it removes the model's
     * entry from a copy before resolving, so it answers the post-write state.
     */
    const resultingLadder = ladder === undefined
      ? (Array.isArray(storedLadder) ? storedLadder : effectiveModelReasoningEfforts(config, provider, modelId))
      : (ladder ?? inheritedModelReasoningEfforts(config, provider, modelId));
    const defaultEffort = readDefaultReasoningEffort(body.defaultReasoningEffort, resultingLadder);
    if (defaultEffort.error) return jsonResponse({ error: defaultEffort.error }, 400);

    let changed = false;
    const writePerModel = (
      key: "modelContextWindows" | "modelReasoningEfforts" | "modelDefaultReasoningEfforts",
      value: unknown,
    ) => {
      if (value === undefined) return;
      const bag = providerConfig as unknown as Record<string, unknown>;
      const record: Record<string, unknown> = Object.assign(Object.create(null), (bag[key] as Record<string, unknown> | undefined) ?? {});
      const present = Object.prototype.hasOwnProperty.call(record, modelId);
      if (value === null) {
        if (!present) return;
        delete record[modelId];
        changed = true;
      } else {
        if (present && JSON.stringify(record[modelId]) === JSON.stringify(value)) return;
        record[modelId] = value;
        changed = true;
      }
      // An emptied map is removed rather than left as {}. The maps are optional config fields, and
      // an empty one is indistinguishable from a configured-but-blank state to every reader.
      if (Object.keys(record).length === 0) delete bag[key];
      else bag[key] = record;
    };
    writePerModel("modelContextWindows", contextWindow);
    writePerModel("modelReasoningEfforts", ladder);
    if (body.defaultReasoningEffort !== undefined) {
      writePerModel("modelDefaultReasoningEfforts", defaultEffort.value === undefined ? null : defaultEffort.value);
    } else if (ladder !== undefined) {
      /*
       * A ladder write can strand a stored default that the model can no longer select, and the
       * catalog would then publish a default outside its own ladder. The caller said nothing about
       * the default, so only one that cannot survive is cleared. With `ladder === null` the override
       * is gone and the ladder to test against is the inherited one — read from the config after the
       * write, which no longer carries the removed entry.
       */
      const storedDefault = providerConfig.modelDefaultReasoningEfforts?.[modelId];
      const nextConfig = { ...config, providers: { ...config.providers, [provider]: providerConfig } };
      const effectiveLadder = ladder ?? effectiveModelReasoningEfforts(nextConfig, provider, modelId);
      if (typeof storedDefault === "string" && !(effectiveLadder ?? []).includes(storedDefault)) {
        writePerModel("modelDefaultReasoningEfforts", null);
      }
    }
    if (modalities !== undefined || responsesCustomTools !== undefined) {
      const capabilities = Object.assign(Object.create(null), providerConfig.modelCapabilities ?? {}) as NonNullable<typeof providerConfig.modelCapabilities>;
      const row = { ...(capabilities[modelId] ?? {}) };
      let capabilitiesChanged = false;
      if (modalities !== undefined) {
        const declared = Array.isArray(row.inputModalities) ? [...row.inputModalities] : undefined;
        const unchanged = modalities === null
          ? declared === undefined
          : declared !== undefined
            && declared.length === modalities.length
            && modalities.every(modality => declared.includes(modality));
        if (!unchanged) {
          changed = true;
          capabilitiesChanged = true;
          if (modalities === null) delete row.inputModalities;
          else row.inputModalities = modalities;
        }
      }
      if (responsesCustomTools !== undefined) {
        const next = responsesCustomTools === null ? undefined : responsesCustomTools;
        if (row.responsesCustomTools !== next) {
          changed = true;
          capabilitiesChanged = true;
          if (next === undefined) delete row.responsesCustomTools;
          else row.responsesCustomTools = next;
        }
      }
      if (capabilitiesChanged) {
        if (Object.keys(row).length === 0) delete capabilities[modelId];
        else capabilities[modelId] = row;
        if (Object.keys(capabilities).length === 0) delete providerConfig.modelCapabilities;
        else providerConfig.modelCapabilities = capabilities;
      }
      /*
       * The legacy `modelInputModalities` record is the fallback `declaredModelInputModalities` and the
       * router read once the capability entry is gone. A clear that left its exact entry behind would
       * report "restored" while the old declaration stayed in force. Only the exact key is removed: a
       * family or case-folded key covers other models too, and stays a provider-level declaration.
       */
      const legacy = providerConfig.modelInputModalities;
      if (modalities === null && legacy && Object.hasOwn(legacy, modelId)) {
        const next: Record<string, string[]> = Object.assign(Object.create(null), legacy);
        delete next[modelId];
        changed = true;
        if (Object.keys(next).length === 0) delete providerConfig.modelInputModalities;
        else providerConfig.modelInputModalities = next;
      }
    }

    // Writing a probed axis here makes it a manual declaration: its probe provenance is dropped
    // even when the value is unchanged, and a flag whose declaration was cleared goes with it.
    if (pruneModelCapabilityProbes(providerConfig, [
      ...(modalities !== undefined ? [[modelId, "inputModalities"] as const] : []),
      ...(ladder !== undefined ? [[modelId, "reasoningEfforts"] as const] : []),
    ])) changed = true;
    const hasOverrides = [providerConfig.modelContextWindows, providerConfig.modelReasoningEfforts,
      providerConfig.modelDefaultReasoningEfforts, providerConfig.modelInputModalities]
      .some(map => map !== undefined && Object.hasOwn(map, modelId))
      || providerConfig.modelCapabilities?.[modelId]?.inputModalities !== undefined;
    const hasCapabilityOverrides = hasOverrides
      || providerConfig.modelCapabilities?.[modelId]?.responsesCustomTools !== undefined;
    const state = {
      ok: true as const,
      provider,
      modelId,
      hasOverrides: hasCapabilityOverrides,
      contextWindow: providerConfig.modelContextWindows?.[modelId] ?? null,
      inputModalities: providerConfig.modelCapabilities?.[modelId]?.inputModalities ?? null,
      responsesCustomTools: providerConfig.modelCapabilities?.[modelId]?.responsesCustomTools ?? null,
      reasoningEfforts: providerConfig.modelReasoningEfforts?.[modelId] ?? null,
      defaultReasoningEffort: providerConfig.modelDefaultReasoningEfforts?.[modelId] ?? null,
    };
    // A no-op can still retain stored declarations; `hasOverrides` reports that independently.
    if (!changed) return jsonResponse({ ...state, changed: false, saved: false,
      catalogRefresh: { status: "skipped", reason: "not-requested", retryable: false } });
    let publicationError = false;
    try {
      commitProviderPatch(config, () => { config.providers[provider] = providerConfig; }, persistConfig);
    } catch (error) {
      if (!(error instanceof ConfigWritePublishedError)) {
        return jsonResponse({ error: "model settings could not be saved" }, 500);
      }
      publicationError = true;
    }
    /*
     * Drop this provider's live `/models` cache before converging.
     *
     * The gather bakes the resolved hints into the rows it caches, and on a cache hit it re-applies
     * the config through `clampObservedModelLimits`, where a configured window may only LOWER the
     * observed one. A raised or cleared override would therefore keep reading back the previous
     * answer for the whole TTL, and a cleared modality or ladder would keep the baked one. Clearing
     * the entry is what makes the save visible on the next read, the same reason
     * `PUT /api/provider-context-caps` clears it per affected provider.
     */
    clearModelCache(provider);
    let catalogRefresh: CatalogDisposition;
    if (publicationError) catalogRefresh = { status: "skipped", reason: "not-requested", retryable: true };
    else {
      try { catalogRefresh = await convergeCodexCatalog(); }
      catch { catalogRefresh = { status: "failed", reason: "internal", phase: "gather", retryable: true, partialWrite: false }; }
    }
    return jsonResponse({ ...state, changed: true, saved: true, catalogRefresh });
  }
  return null;
}

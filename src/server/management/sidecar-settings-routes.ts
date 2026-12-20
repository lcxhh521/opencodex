/**
 * Web-search and vision sidecar settings routes.
 *
 * The rest of the settings surface stays in config-routes.ts, which calls this
 * before shadow-call settings. The write lives in sidecar-settings-put-route.ts.
 */
import type { OcxConfig } from "../../types";
import {
  resolveEffectiveVisionModel,
  resolveMaxDescriptionsPerTurn,
  resolveVisionBackend,
  resolveVisionTimeoutMs,
} from "../../vision";
import { normalizeVisionReasoningForModel } from "../../vision/reasoning";
import { visionModelOptionsFor } from "./vision-sidecar-options";
import {
  webSearchCandidateRows,
  webSearchModelOptionsFrom,
  sidecarAnthropicPoolOptions,
  sidecarOptionsAuth,
} from "./web-search-sidecar-options";
import { jsonResponse } from "../auth-cors";
import type { ManagementContext } from "./context";
import { handleSidecarSettingsPutRoute } from "./sidecar-settings-put-route";

export async function sidecarVisionResponseSettings(config: OcxConfig): Promise<{
  model: string;
  reasoning: string;
  models: Awaited<ReturnType<typeof visionModelOptionsFor>>;
}> {
  const vs = config.visionSidecar ?? {};
  // Match the runtime's one selected Anthropic executor for both backend fallback
  // and catalog reachability; resolving it once prevents the two projections drifting.
  const auth = sidecarOptionsAuth(config, vs.anthropicInstance);
  const anthropicSidecar = auth.isAnthropicAuth && auth.anthropicProviderName && auth.anthropicProvider
    ? { providerName: auth.anthropicProviderName, provider: auth.anthropicProvider, config } : undefined;
  // The routed backend reports its own namespaced model verbatim: it is the
  // dispatched value, and collapsing it through the legacy resolver would
  // display a describer the runtime is not using (roadmap 190).
  const routedActive = vs.backend === "routed" && !!vs.model && vs.model.includes("/");
  const backend = routedActive ? "routed" as const : resolveVisionBackend(vs.backend, anthropicSidecar);
  const model = routedActive && vs.model
    ? vs.model
    : resolveEffectiveVisionModel(config, backend === "routed" ? resolveVisionBackend(undefined, anthropicSidecar) : backend);
  const reasoning = normalizeVisionReasoningForModel(model, vs.reasoning) ?? "low";
  const models = await visionModelOptionsFor(config, anthropicSidecar);
  // Display-only grandfather: a persisted id stays selectable, but the write gate
  // remains stricter and rejects a model that is positively proven blind.
  if (!models.some(option => option.value === model)) {
    models.unshift({ value: model, label: model, backend });
  }
  return { model, reasoning, models };
}


export function publicVisionSidecarSettings(
  config: OcxConfig,
  vision: Awaited<ReturnType<typeof sidecarVisionResponseSettings>>,
) {
  const vs = config.visionSidecar ?? {};
  return {
    enabled: vs.enabled !== false,
    model: vision.model,
    backend: vs.backend,
    ...(vs.anthropicInstance ? { anthropicInstance: vs.anthropicInstance } : {}),
    anthropicPool: sidecarAnthropicPoolOptions(config, { ...vs, backend: vs.backend ?? (vision.models.find(row => row.value === vision.model)?.backend) }),
    reasoning: vision.reasoning,
    maxDescriptionsPerTurn: resolveMaxDescriptionsPerTurn(vs.maxDescriptionsPerTurn),
    timeoutMs: resolveVisionTimeoutMs(vs.timeoutMs),
  };
}

export async function handleSidecarSettingsRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config } = ctx;
  if (url.pathname === "/api/sidecar-settings" && req.method === "GET") {
    const ws = config.webSearchSidecar ?? {};
    const vision = await sidecarVisionResponseSettings(config);
    const webSearchCandidates = await webSearchCandidateRows(config);
    return jsonResponse({
      webSearch: {
        enabled: ws.enabled !== false,
        model: ws.model ?? "gpt-5.6-luna",
        backend: ws.backend,
        ...(ws.anthropicInstance ? { anthropicInstance: ws.anthropicInstance } : {}),
        anthropicPool: sidecarAnthropicPoolOptions(config, ws),
        streamRoutedModelOutput: ws.streamRoutedModelOutput === true,
        ...(ws.xSearch ? { xSearch: ws.xSearch } : {}),
      },
      vision: publicVisionSidecarSettings(config, vision),
      visionModels: vision.models,
      // ALWAYS present: the dashboard treats an omitted list as "no filter" and
      // falls back to the full model union, so empty must be [] (review B3).
      webSearchModels: webSearchModelOptionsFrom(config, webSearchCandidates),
    });
  }

  {
    if (url.pathname === "/api/sidecar-settings" && req.method === "PUT") return handleSidecarSettingsPutRoute(ctx);
  }

  return null;
}

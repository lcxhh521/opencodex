import { getProviderRegistryEntry, registryEntryForProviderDestination } from "../registry";
import { isCanonicalOllamaCloudUrl } from "../../adapters/ollama-native-url";
import { providerEgressFetchInit, resolveProviderEgress } from "../../lib/provider-egress";
import { configuredOutboundFetch } from "../../lib/proxy-env";
import { normalizeResetAt } from "../quota-wire";
import {
  keyReport,
  TERMINAL_QUOTA_FAILURE,
  type ProviderQuotaProbeResult,
} from "./report-cache";
import type { AccountQuotaMode } from "../quota-types";
import type { OcxProviderConfig } from "../../types";
import { volcengineArkPlanForBaseUrl } from "../volcengine-ark-plan";
import {
  isCanonicalCommandCodeBaseUrl,
  isCanonicalKimiCodeBaseUrl,
  normalizedBaseUrl,
} from "./canonical-code-base-url";
export { isCanonicalCommandCodeBaseUrl, isCanonicalKimiCodeBaseUrl, normalizedBaseUrl };
import { probeVolcenginePlanQuota } from "./volcengine";

// A quota probe must use the provider's inference route so it neither reports a false healthy path nor leaks a key through another exit.
import { fetchOllamaCloudQuota, parseOllamaCloudBalance, parseOllamaCloudQuota } from './vendor-probes-ollama';
export { fetchOllamaCloudQuota, parseOllamaCloudBalance, parseOllamaCloudQuota };
import { fetchZaiQuota, parseZaiQuotaLimits } from './vendor-probes-zai';
export { fetchZaiQuota, parseZaiQuotaLimits };
import { fetchMinimaxQuota } from './vendor-probes-minimax';
export { fetchMinimaxQuota };
import { fetchMoonshotQuota } from './vendor-probes-moonshot';
export { fetchMoonshotQuota };
import { fetchVeniceQuota } from './vendor-probes-venice';
export { fetchVeniceQuota };
import { fetchSyntheticQuota } from './vendor-probes-synthetic';
export { fetchSyntheticQuota };
import { fetchDeepInfraQuota } from './vendor-probes-deepinfra';
export { fetchDeepInfraQuota };
import { fetchNeuralwattQuota } from './vendor-probes-neuralwatt';
export { fetchNeuralwattQuota };
import { parseAbliterationCredits, fetchAbliterationQuota, isCanonicalAbliterationBaseUrl } from './vendor-probes-abliteration';
export { parseAbliterationCredits, fetchAbliterationQuota, isCanonicalAbliterationBaseUrl };
import { parseBf16AccountMe, fetchBf16Quota } from './vendor-probes-bf16';
export { parseBf16AccountMe, fetchBf16Quota };
import { fetchOpenRouterQuota } from './vendor-probes-openrouter';
export { fetchOpenRouterQuota };
import { fetchDeepSeekQuota } from './vendor-probes-deepseek';
export { fetchDeepSeekQuota };
import { fetchClineQuota } from './vendor-probes-cline';
export { fetchClineQuota };
import { fetchMistralQuota } from './vendor-probes-mistral';
export { fetchMistralQuota };
import { fetchOpenCodeGoQuota } from './vendor-probes-opencode-go';
export { fetchOpenCodeGoQuota };
import { fetchA6apiQuota } from './vendor-probes-a6api';
export { fetchA6apiQuota };
import { kimiCodeQuotaBaseUrl, resolveKimiQuotaBearer, fetchKimiQuota } from './vendor-probes-kimi';
export { kimiCodeQuotaBaseUrl, resolveKimiQuotaBearer, fetchKimiQuota };
import { resolveCommandCodeQuotaBearer, fetchCommandCodeQuota } from './vendor-probes-command-code';
export { resolveCommandCodeQuotaBearer, fetchCommandCodeQuota };
export async function quotaFetch(providerName: string, config: OcxProviderConfig, url: string, init: RequestInit): Promise<Response> {
  const egress = resolveProviderEgress({ providerName, provider: config, url });
  return configuredOutboundFetch(url, { ...init, ...providerEgressFetchInit(egress) });
}

export const A6API_BASE_URL = "https://api.a6api.com";
const OPENCODE_GO_BASE_URL = "https://opencode.ai/zen/go/v1";
export const OPENCODE_GO_USAGE_URL = `${OPENCODE_GO_BASE_URL}/usage`;
export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
export const DEEPSEEK_BASE_URL = "https://api.deepseek.com";
export const MISTRAL_BASE_URL = "https://api.mistral.ai";
export const CLINE_BASE_URL = "https://api.cline.bot";
const ZAI_BASE_URL = "https://api.z.ai";
export const ZAI_CN_BASE_URL = "https://open.bigmodel.cn";
export const MOONSHOT_BASE_URL = "https://api.moonshot.ai/v1";
export const VENICE_BASE_URL = "https://api.venice.ai/api/v1";
export const SYNTHETIC_BASE_URL = "https://api.synthetic.new/v2";
export const DEEPINFRA_BASE_URL = "https://api.deepinfra.com";
export const NEURALWATT_BASE_URL = "https://api.neuralwatt.com/v1";
const BF16_BASE_URL = "https://api.bf16.ai";
export const BF16_ME_URL = `${BF16_BASE_URL}/v1/me`;

export function isCanonicalA6apiBaseUrl(baseUrl: string): boolean {
  const normalized = normalizedBaseUrl(baseUrl);
  return normalized === A6API_BASE_URL || normalized === `${A6API_BASE_URL}/v1`;
}

export function isCanonicalOpenCodeGoBaseUrl(baseUrl: string): boolean {
  return normalizedBaseUrl(baseUrl) === OPENCODE_GO_BASE_URL;
}

export function isCanonicalOpenRouterBaseUrl(baseUrl: string): boolean {
  const normalized = normalizedBaseUrl(baseUrl);
  return normalized === OPENROUTER_BASE_URL;
}

export function isCanonicalDeepSeekBaseUrl(baseUrl: string): boolean {
  const normalized = normalizedBaseUrl(baseUrl);
  return normalized === DEEPSEEK_BASE_URL || normalized === `${DEEPSEEK_BASE_URL}/v1`;
}

/** Only the exact HTTPS origin, optionally with the `/v1` API root: no credentials, port, query or fragment. */
export function isCanonicalMistralBaseUrl(baseUrl: string): boolean {
  const normalized = normalizedBaseUrl(baseUrl);
  return normalized === MISTRAL_BASE_URL || normalized === `${MISTRAL_BASE_URL}/v1`;
}


export function isCanonicalClineBaseUrl(baseUrl: string): boolean {
  const normalized = normalizedBaseUrl(baseUrl);
  return normalized === CLINE_BASE_URL || normalized === `${CLINE_BASE_URL}/api/v1`;
}

export function isCanonicalOllamaCloudBaseUrl(baseUrl?: string): boolean {
  if (!baseUrl) return false;
  try {
    return isCanonicalOllamaCloudUrl(baseUrl);
  } catch {
    return false;
  }
}

export function zaiQuotaMonitorHost(baseUrl: string): string | null {
  // Admission and destination selection must share one mapping: admitting a new
  // international wire must never fall through to the CN host/authentication scheme.
  switch (normalizedBaseUrl(baseUrl)) {
    case ZAI_BASE_URL:
    case `${ZAI_BASE_URL}/api/coding/paas/v4`:
    case `${ZAI_BASE_URL}/api/anthropic`:
    case `${ZAI_BASE_URL}/api/v1`:
      return ZAI_BASE_URL;
    case ZAI_CN_BASE_URL:
    case `${ZAI_CN_BASE_URL}/api/coding/paas/v4`:
    case `${ZAI_CN_BASE_URL}/api/v1`:
      return ZAI_CN_BASE_URL;
    default:
      return null;
  }
}

export function isCanonicalZaiBaseUrl(baseUrl: string): boolean {
  return zaiQuotaMonitorHost(baseUrl) !== null;
}

export function isCanonicalMinimaxBaseUrl(baseUrl: string): boolean {
  const normalized = normalizedBaseUrl(baseUrl);
  return normalized === "https://api.minimax.io/v1" || normalized === "https://api.minimaxi.com/v1";
}

export function isCanonicalMoonshotBaseUrl(baseUrl: string): boolean {
  const normalized = normalizedBaseUrl(baseUrl);
  return normalized === MOONSHOT_BASE_URL || normalized === "https://api.moonshot.cn/v1";
}

export function isCanonicalVeniceBaseUrl(baseUrl: string): boolean {
  return normalizedBaseUrl(baseUrl) === VENICE_BASE_URL;
}

export function isCanonicalSyntheticBaseUrl(baseUrl: string): boolean {
  const normalized = normalizedBaseUrl(baseUrl);
  return normalized === SYNTHETIC_BASE_URL || normalized === "https://api.synthetic.new/openai/v1";
}

export function isCanonicalDeepInfraBaseUrl(baseUrl: string): boolean {
  const normalized = normalizedBaseUrl(baseUrl);
  return normalized === DEEPINFRA_BASE_URL || normalized === `${DEEPINFRA_BASE_URL}/v1/openai`;
}

export function isCanonicalNeuralwattBaseUrl(baseUrl: string): boolean {
  return normalizedBaseUrl(baseUrl) === NEURALWATT_BASE_URL;
}

export function isCanonicalBf16BaseUrl(baseUrl: string): boolean {
  const normalized = normalizedBaseUrl(baseUrl);
  return normalized === BF16_BASE_URL || normalized === `${BF16_BASE_URL}/v1`;
}

export function quotaResetAt(row: Record<string, unknown>): number | undefined {
  return normalizeResetAt(row.resetTime ?? row.resetAt ?? row.reset_time ?? row.reset_at);
}

type KeyQuotaReader = (name: string, provider: OcxProviderConfig) => Promise<ProviderQuotaProbeResult>;

/** Same selector drives cheap capabilities and uncached reads; never resolves credentials. */
export function keyQuotaReaderForProvider(name: string, provider: OcxProviderConfig): KeyQuotaReader | null {
  if (provider.disabled === true || (provider.authMode ?? "key") !== "key") return null;
  if (kimiCodeQuotaBaseUrl(provider)) {
    return async (id, config) => {
      const bearer = await resolveKimiQuotaBearer(config);
      return bearer ? fetchKimiQuota(id, config, bearer) : null;
    };
  }
  // The canonical-URL guard alone decides eligibility: a key-auth provider registered under any
  // name (e.g. a second Command Code account) still probes, and a lookalike host dispatches nothing.
  if (isCanonicalCommandCodeBaseUrl(provider.baseUrl)) {
    return async (id, config) => {
      const bearer = await resolveCommandCodeQuotaBearer(config);
      return bearer ? fetchCommandCodeQuota(id, config, bearer) : null;
    };
  }
  if (registryEntryForProviderDestination(provider)?.id === "opencode-go") return fetchOpenCodeGoQuota;
  if (isCanonicalA6apiBaseUrl(provider.baseUrl)) return fetchA6apiQuota;
  if (name === "openrouter" && isCanonicalOpenRouterBaseUrl(provider.baseUrl)) return fetchOpenRouterQuota;
  if (name === "deepseek" && isCanonicalDeepSeekBaseUrl(provider.baseUrl)) return fetchDeepSeekQuota;
  // The canonical-URL guard alone decides eligibility, so a custom provider name that points
  // at Mistral's own origin still probes, and a Mistral-named lookalike still dispatches nothing.
  if (isCanonicalMistralBaseUrl(provider.baseUrl)) return fetchMistralQuota;
  if (name === "cline-pass" && isCanonicalClineBaseUrl(provider.baseUrl)) return fetchClineQuota;
  if (isCanonicalOllamaCloudBaseUrl(provider.baseUrl ?? getProviderRegistryEntry(name)?.baseUrl)) return fetchOllamaCloudQuota;
  // #4201: the Responses preset is the same domestic GLM Coding Plan subscription on the OpenAI
  // Responses wire, so it reads the same monitor endpoint. Eligibility stays a name list AND the
  // canonical-URL guard: the guard is what keeps BigModel's bare-key Authorization from reaching a
  // lookalike host, so a same-named custom destination still dispatches nothing.
  if (["zai", "glm", "glm-cn", "zhipu-bigmodel-coding", "zhipu-bigmodel-responses"].includes(name) && isCanonicalZaiBaseUrl(provider.baseUrl)) return fetchZaiQuota;
  if (["minimax", "minimax-cn"].includes(name) && isCanonicalMinimaxBaseUrl(provider.baseUrl)) return fetchMinimaxQuota;
  if (name === "moonshot" && isCanonicalMoonshotBaseUrl(provider.baseUrl)) return fetchMoonshotQuota;
  // The canonical-URL guard alone decides eligibility so custom Venice aliases also probe.
  if (isCanonicalVeniceBaseUrl(provider.baseUrl)) return fetchVeniceQuota;
  if (name === "synthetic" && isCanonicalSyntheticBaseUrl(provider.baseUrl)) return fetchSyntheticQuota;
  if (name === "deepinfra" && isCanonicalDeepInfraBaseUrl(provider.baseUrl)) return fetchDeepInfraQuota;
  if (name === "neuralwatt" && isCanonicalNeuralwattBaseUrl(provider.baseUrl)) return fetchNeuralwattQuota;
  // Abliteration has no registry preset, so it is usually a custom provider under any name; the
  // canonical-URL guard alone decides eligibility and keeps the key off lookalike hosts.
  if (isCanonicalAbliterationBaseUrl(provider.baseUrl)) return fetchAbliterationQuota;
  // bf16.ai has no registry preset either; match strictly on the canonical api.bf16.ai origin.
  if (isCanonicalBf16BaseUrl(provider.baseUrl)) return fetchBf16Quota;
  if (volcengineArkPlanForBaseUrl(provider.baseUrl) !== null) {
    return async (id, config) => {
      const outcome = await probeVolcenginePlanQuota(id, config);
      if (outcome.kind === "terminal") return TERMINAL_QUOTA_FAILURE;
      if (outcome.kind === "unavailable") return null;
      return keyReport(id, outcome.source, outcome.quota, config, outcome.credentialId);
    };
  }
  return null;
}

export function providerApiKeyQuotaMode(name: string, provider: OcxProviderConfig): AccountQuotaMode {
  return keyQuotaReaderForProvider(name, provider) ? "probe" : "unsupported";
}

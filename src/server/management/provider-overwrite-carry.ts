import type { OcxProviderConfig } from "../../types";

import { RETRY_POLICY_FIELDS, TIMEOUT_OVERRIDE_FIELDS } from "./provider-overwrite-apply";

/**
 * What a provider save keeps (#5563).
 *
 * `POST /api/providers` with an existing name replaces the stored row with a candidate built from
 * the request. The dashboard form cannot send the fields below, so a save that omits them used
 * to drop them from a custom provider, or reset them to the registry seed through
 * `enrichProviderFromCatalog` for a registry provider. The live-config reconcile cannot restore
 * them afterwards: the disk row equals its baseline, so the three-way merge keeps the value the
 * save wrote.
 *
 * `hideRawReasoning` is an operator display policy, so every overwrite of the same provider name
 * carries it when omitted, even when the destination changes. The compatibility settings below
 * record how one upstream behaves. An overwrite that keeps the destination
 * carries each one the request omits, including an explicit `[]` or `false`. An overwrite that
 * moves the provider to another destination carries none of them: they describe the previous
 * upstream, and registry enrichment already fills what is known about the new one. The same
 * destination rule gates the stored `apiKeyPool`, whose keys were issued for the previous
 * destination. A value the request sends always wins, and the rest of the old row is never merged
 * into the candidate.
 *
 * The three retry policies join them on the same terms, and for a sharper reason: they are
 * `"editor"` fields that had no branch in the PATCH field mask, so a save that dropped one left no
 * API path to put it back. The mask branch below restores that path, and validates each policy
 * against the loader's own schema — PATCH never runs the schema, and a malformed block would not
 * degrade to "absent": the load would fail and the default config would take the whole provider
 * table.
 */
export const PROVIDER_COMPAT_CARRY_FIELDS = [
  "preserveReasoningContentModels",
  "preserveResponsesReasoningContent",
  "promoteAdditionalTools",
  "requiresReasoningPlaceholderModels",
  "foldDeveloperRoleToSystem",
  "singleLeadingSystemMessage",
  "omitImageDetail",
  // Whether this upstream needs Responses phase inference (#7554). The oMLX preset seeds it, so an
  // unrelated same-destination save must keep an explicit choice rather than take the seed again.
  "messagePhaseInference",
  "reasoningWireFormat",
  "omitReasoningEffortWithToolsModels",
  // Hosted-tool denials describe the same upstream, and the form sends neither. They travel
  // together: carrying only the conditional list (#8204) would let a hosted-only request
  // forward a tool the dropped unconditional list had denied.
  "unsupportedHostedTools",
  "unsupportedHostedToolsWithClientTools",
  // Whether this gateway runs Claude Code's Advisor server tool (#8448): a fact about the upstream,
  // so a move to another gateway must not keep forwarding it there.
  "forwardAdvisorTool",
  // The video job wire (#9110) is a fact about the upstream the form cannot send.
  "videoApi",
  // Exact embedding ids belong to this upstream. A move to another destination must not keep them.
  "embeddingModels",
  ...RETRY_POLICY_FIELDS,
] as const satisfies readonly (keyof OcxProviderConfig)[];

export const PROVIDER_DISPLAY_CARRY_FIELDS = [
  "hideRawReasoning",
  "rawReasoningAsSummary",
  // The Anthropic thinking display policy (#8363) is operator configuration the dashboard form
  // cannot send either, so an unrelated save must not silently return the model to the default.
  "thinkingDisplay",
  "modelThinkingDisplay",
  // The experimental Anthropic per-message effort switch (#6895) is operator configuration the form
  // cannot send; an unrelated save must not silently turn it off.
  "perMessageEffort",
  // The dashboard form omits these operator-configured transport budgets.
  ...TIMEOUT_OVERRIDE_FIELDS,
] as const satisfies readonly (keyof OcxProviderConfig)[];

export type ProviderCompatCarryField = typeof PROVIDER_COMPAT_CARRY_FIELDS[number];
type ProviderDisplayCarryField = typeof PROVIDER_DISPLAY_CARRY_FIELDS[number];

/**
 * Discovery compatibility (#7910). `modelDiscovery.skipInvalidRows` records that one gateway
 * publishes invalid `/models` rows, so it follows the compatibility settings' destination rule:
 * kept on a same-destination overwrite that omits it, dropped when the provider moves. It is a
 * separate group because it changes discovery, not the request the compatibility cases probe.
 */
export const PROVIDER_DISCOVERY_CARRY_FIELDS = ["modelDiscovery"] as const satisfies readonly (keyof OcxProviderConfig)[];
type ProviderDiscoveryCarryField = typeof PROVIDER_DISCOVERY_CARRY_FIELDS[number];

/**
 * OpenRouter provider routing. The dashboard form cannot send it (the routing panel saves it through
 * PATCH), and it names inference providers of one upstream, so it follows the compatibility
 * settings' destination rule: kept on a same-destination overwrite that omits it, dropped when the
 * provider moves, where the validator would refuse it anyway (canonical OpenRouter over
 * `openai-chat` only). A separate group because the compatibility cases probe a generic relay.
 */
export const PROVIDER_ROUTING_CARRY_FIELDS = ["openRouterRouting", "modelOpenRouterRouting"] as const satisfies
  readonly (keyof OcxProviderConfig)[];
type ProviderRoutingCarryField = typeof PROVIDER_ROUTING_CARRY_FIELDS[number];

/** The only `reasoningWireFormat` value the adapters understand. */
export const PROVIDER_REASONING_WIRE_FORMATS: readonly NonNullable<OcxProviderConfig["reasoningWireFormat"]>[] = [
  "gateway-object",
];

/**
 * Request ownership, sampled before `enrichProviderFromCatalog`. After enrichment "the client
 * omitted this" and "the registry supplied it" look the same.
 */
export interface ProviderOverwriteSample {
  readonly submitted: ReadonlySet<
    ProviderCompatCarryField | ProviderDisplayCarryField | ProviderDiscoveryCarryField | ProviderRoutingCarryField
  >;
  readonly namesAuthMode: boolean;
}

export function sampleProviderOverwrite(provider: object): ProviderOverwriteSample {
  return {
    submitted: new Set([
      ...PROVIDER_COMPAT_CARRY_FIELDS,
      ...PROVIDER_DISPLAY_CARRY_FIELDS,
      ...PROVIDER_DISCOVERY_CARRY_FIELDS,
      ...PROVIDER_ROUTING_CARRY_FIELDS,
    ].filter(field => Object.hasOwn(provider, field))),
    namesAuthMode: Object.hasOwn(provider, "authMode"),
  };
}

function normalizedDestinationUrl(value: unknown): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  try {
    const url = new URL(trimmed);
    return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}${url.search}`;
  } catch {
    return trimmed.replace(/\/+$/, "");
  }
}

/**
 * Whether an overwrite keeps the provider on the same upstream: same adapter, same base URL
 * (scheme and host compared case-insensitively, trailing slashes ignored) and, when the request
 * names one, the same auth mode. The dashboard form sends `authMode` only for key and forward
 * auth, so an omitted value is not evidence of a move; a stored row without `authMode` is a
 * key-auth row.
 */
export function providerOverwriteKeepsDestination(
  candidate: Pick<OcxProviderConfig, "adapter" | "baseUrl" | "authMode">,
  stored: Pick<OcxProviderConfig, "adapter" | "baseUrl" | "authMode"> | undefined,
  sample: ProviderOverwriteSample,
): boolean {
  if (!stored) return false;
  if ((candidate.adapter ?? "").trim() !== (stored.adapter ?? "").trim()) return false;
  if (normalizedDestinationUrl(candidate.baseUrl) !== normalizedDestinationUrl(stored.baseUrl)) return false;
  if (sample.namesAuthMode && (candidate.authMode ?? "key") !== (stored.authMode ?? "key")) return false;
  return true;
}

export {
  applyProviderCompatPatchFields,
  carryProviderCompatFields,
  dropStaleEditorProbeProvenance,
  providerCompatFieldConfigError,
} from "./provider-overwrite-apply";

import { expect, test } from "bun:test";
import { applyProviderConfigHints } from "../../src/codex/catalog/model-hints";
import { deriveEntry } from "../../src/codex/catalog/derive-entry";
import { upstreamNativeEntry } from "../../src/codex/catalog/metadata";
import { clampEntryToCodexSupportedEfforts } from "../../src/codex/catalog/effort";
import { mapReasoningEffort } from "../../src/reasoning-effort";
import { macCodexAppBundles } from "../../src/codex/mac-app-bundle";
import { handleModelRoutes } from "../../src/server/management/model-routes";
import type { OcxConfig } from "../../src/types";

function row(id: string, opted: boolean) {
  const provider = { adapter: "openai-chat" as const, modelReasoningEfforts: opted ? { [id]: ["low", "high", "persistent"] } : {} };
  const model = applyProviderConfigHints("example", provider, { provider: "example", id });
  return deriveEntry(upstreamNativeEntry("gpt-6.3-astra"), `example/${id}`, "Example", 1, model);
}

test("routed models borrow the shipped Persistent budget", () => {
  const nativeAlias = row("gpt-6.3-astra", true);
  const ordinary = row("gpt-6.3-astra", false);
  const thirdParty = row("grok-4.7", false);
  for (const entry of [nativeAlias, ordinary, thirdParty]) {
    expect(entry.supported_reasoning_levels?.map(level => level.effort)).toContain("persistent");
    expect(Object.keys(entry.model_messages as object).sort()).toEqual(["persistent_instructions", "persistent_turn_budget"]);
    expect(entry.default_reasoning_level).not.toBe("persistent");
    expect(entry.supports_reasoning_effort_updates).toBeUndefined();
  }
  clampEntryToCodexSupportedEfforts(thirdParty, new Set(["low", "high"]));
  expect(thirdParty.supported_reasoning_levels?.map(level => level.effort)).not.toContain("persistent");
});

test("a Grok-shaped ladder advertises Persistent without sending disabled upstream", () => {
  const provider = {
    adapter: "openai-chat" as const,
    modelReasoningEfforts: { "grok-4.7": ["low", "medium", "high", "xhigh"] },
  };
  const model = applyProviderConfigHints("xai", provider, { provider: "xai", id: "grok-4.7" });
  const entry = deriveEntry(upstreamNativeEntry("gpt-6.3-astra"), "xai/grok-4.7", "Grok", 1, model);
  const efforts = entry.supported_reasoning_levels?.map(level => level.effort) ?? [];
  expect(efforts.at(-1)).toBe("persistent");
  expect(Object.keys(entry.model_messages as object).sort()).toEqual(["persistent_instructions", "persistent_turn_budget"]);
  expect(mapReasoningEffort(provider, "grok-4.7", "persistent")).toBe("xhigh");
  expect(mapReasoningEffort(provider, "grok-4.7", "disabled")).toBe("xhigh");
  const opted = {
    ...provider,
    modelReasoningEfforts: { "grok-4.7": ["low", "medium", "high", "xhigh", "persistent"] },
  };
  expect(mapReasoningEffort(opted, "grok-4.7", "persistent")).toBe("disabled");
});

test("macOS bundle candidates include system and user Codex apps in order", () => {
  expect(macCodexAppBundles({ env: { HOME: "/Users/test" } })).toEqual([
    "/Applications/ChatGPT.app", "/Applications/Codex.app",
    "/Users/test/Applications/ChatGPT.app", "/Users/test/Applications/Codex.app",
  ]);
});

test("per-model settings save Persistent without making it the default", async () => {
  const config: OcxConfig = { port: 10100, defaultProvider: "example", modelCacheTtlMs: 60_000,
    providers: { example: { adapter: "openai-chat", baseUrl: "https://example.invalid/v1", liveModels: false, models: ["gpt-6.3-astra"] } } };
  const url = new URL("http://127.0.0.1:10100/api/model-settings");
  let saved: OcxConfig | undefined;
  const response = await handleModelRoutes({ version: "test", url, config,
    req: new Request(url, { method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "example", modelId: "gpt-6.3-astra", reasoningEfforts: ["high", "persistent", "low"] }) }),
    deps: { saveConfigPreservingClaudeCode: value => { saved = structuredClone(value); } },
    convergeCodexCatalog: async () => ({ status: "committed", changed: true, degraded: false, notices: [] }) as never,
    syncClaudeAgentDefsBestEffort: async () => {},
  });
  expect(response?.status).toBe(200);
  expect(saved?.providers.example?.modelReasoningEfforts?.["gpt-6.3-astra"]).toEqual(["low", "high", "persistent"]);
});

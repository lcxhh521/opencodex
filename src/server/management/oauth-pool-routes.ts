/**
 * OAuth pool settings and the Anthropic pool editor.
 */
import { handlePoolSettingsRoute } from "./pool-settings-route";
import { isAnthropicOAuthInstance, configuredAnthropicInstance, type AnthropicInstanceId } from "../../providers/anthropic-instance";
import { resolveAnthropicAccountPoolConfig } from "../../oauth/anthropic-pool-config";
import { persistAnthropicPoolPatch, writeAnthropicPoolSettings } from "./anthropic-pool-settings";
import { parseAnthropicModelRoutes, readAnthropicModelRoutes } from "../../oauth/anthropic-model-routes";
import { saveConfigPreservingClaudeCode } from "../../config";
import { normalizeAccountPoolStickyLimit, normalizeAccountPoolStrategy, parseAccountPoolStickyLimit, parseAccountPoolStrategy } from "../../codex/pool-rotation";
import { normalizeAccountPoolQuotaWindow, parseAccountPoolQuotaWindow } from "../../oauth/anthropic-routing";
import type { OcxConfig } from "../../types";
import { jsonResponse } from "../auth-cors";
import { isPlainRecord } from "./shared";
import type { ManagementContext } from "./context";
import { readManagementJsonBodyOr } from "./body";

export async function handleOauthPoolRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal } = ctx;
  if (url.pathname === "/api/pool/settings") {
    return handlePoolSettingsRoute(ctx);
  }

  if (url.pathname === "/api/oauth/accounts/pool" && req.method === "GET") {
    const provider = (url.searchParams.get("provider") ?? "").trim().toLowerCase();
    if (!isAnthropicOAuthInstance(provider)) {
      // Generic OAuth pool-settings contract (#695 slice 1): persisted per provider. `strategy`
      // and `autoSwitchThreshold` stay inert until the selector consumes them; `enabled` already
      // governs the pre-dispatch account preference. Codex keeps /api/codex-auth; api-key
      // providers have no pool.
      const { poolSettingsCapability, genericPoolSettingsDto } = await import("../../oauth/pool-settings-capability");
      const prov = config.providers[provider];
      if (!provider || !prov || poolSettingsCapability(provider, prov) !== "generic") {
        return jsonResponse({ error: "pool config is only supported for anthropic and generic OAuth providers" }, 400);
      }
      return jsonResponse(genericPoolSettingsDto(provider, prov, config.pool?.kernel === true));
    }
    if (provider === "anthropic2" && !configuredAnthropicInstance(config, provider)) return jsonResponse({ error: "Anthropic pool instance is not configured" }, 409);
    const pool = resolveAnthropicAccountPoolConfig(config, provider);
    return jsonResponse({
      provider,
      enabled: pool.enabled === true,
      autoSwitchThreshold: typeof pool.autoSwitchThreshold === "number" ? pool.autoSwitchThreshold : 80,
      strategy: normalizeAccountPoolStrategy(pool.strategy),
      stickyLimit: normalizeAccountPoolStickyLimit(pool.stickyLimit),
      quotaWindow: normalizeAccountPoolQuotaWindow(pool.quotaWindow),
      ...readAnthropicModelRoutes(pool.routes),
      nativeMessages: !Object.hasOwn(pool, "nativeMessages") || pool.nativeMessages === true,
      experimental: true,
    });
  }

  if (url.pathname === "/api/oauth/accounts/pool" && (req.method === "PUT" || req.method === "PATCH")) {
    const parsedBody = await readManagementJsonBodyOr(req, {});
    if (!isPlainRecord(parsedBody)) {
      return jsonResponse({ error: "body must be an object" }, 400);
    }
    const body = parsedBody as {
      provider?: unknown;
      enabled?: unknown;
      autoSwitchThreshold?: unknown;
      strategy?: unknown;
      stickyLimit?: unknown;
      quotaWindow?: unknown;
      maxConcurrentPerAccount?: unknown;
      routes?: unknown;
      nativeMessages?: unknown;
    };
    const provider = typeof body.provider === "string" ? body.provider.trim().toLowerCase() : "";
    if (Object.hasOwn(body, "nativeMessages")) {
      if (!isAnthropicOAuthInstance(provider)) return jsonResponse({ error: "nativeMessages is only part of the anthropic pool contract" }, 400);
      if (typeof body.nativeMessages !== "boolean") return jsonResponse({ error: "nativeMessages must be a boolean" }, 400);
    }
    if (!isAnthropicOAuthInstance(provider)) {
      const {
        poolSettingsCapability, genericPoolSettingsDto, parseGenericPoolStrategy, parseGenericAutoSwitchThreshold,
        parseGenericStickyLimit, parseKiroAccountCap,
      } = await import("../../oauth/pool-settings-capability");
      const prov = config.providers[provider];
      if (!provider || !prov || poolSettingsCapability(provider, prov) !== "generic") {
        return jsonResponse({ error: "pool config is only supported for anthropic and generic OAuth providers" }, 400);
      }
      if (Object.hasOwn(body, "routes")) return jsonResponse({ error: "routes are only part of the anthropic pool contract" }, 400);
      if (body.quotaWindow !== undefined) {
        return jsonResponse({ error: "quotaWindow is not part of the generic pool contract yet" }, 400);
      }
      const next = { ...(prov.oauthAccountFailover ?? {}) };
      if (body.enabled !== undefined) {
        if (typeof body.enabled !== "boolean") return jsonResponse({ error: "enabled must be a boolean" }, 400);
        next.enabled = body.enabled;
      }
      if (body.strategy !== undefined) {
        if (body.strategy === null) delete next.strategy;
        else {
          const parsed = parseGenericPoolStrategy(body.strategy, provider);
          if (parsed === null) return jsonResponse({ error: `strategy must be one of: quota, round-robin, fill-first, reset-first${provider === "kiro" ? ", least-loaded" : ""}` }, 400);
          next.strategy = parsed;
        }
      }
      if (body.autoSwitchThreshold !== undefined) {
        if (body.autoSwitchThreshold === null) delete next.autoSwitchThreshold;
        else {
          const parsed = parseGenericAutoSwitchThreshold(body.autoSwitchThreshold);
          if (parsed === null) return jsonResponse({ error: "autoSwitchThreshold must be an integer 0-100" }, 400);
          next.autoSwitchThreshold = parsed;
        }
      }
      if (body.stickyLimit !== undefined) {
        if (body.stickyLimit === null) delete next.stickyLimit;
        else {
          const parsed = parseGenericStickyLimit(body.stickyLimit);
          if (parsed === null) return jsonResponse({ error: "stickyLimit must be an integer 1-100" }, 400);
          next.stickyLimit = parsed;
        }
      }
      if (body.maxConcurrentPerAccount !== undefined) {
        if (provider !== "kiro") return jsonResponse({ error: "maxConcurrentPerAccount is only supported for Kiro OAuth" }, 400);
        const cap = body.maxConcurrentPerAccount === null ? null : parseKiroAccountCap(body.maxConcurrentPerAccount);
        if (cap === null && body.maxConcurrentPerAccount !== null) return jsonResponse({ error: "maxConcurrentPerAccount must be an integer 1-100 or null" }, 400);
        if (cap === null) delete next.maxConcurrentPerAccount;
        else next.maxConcurrentPerAccount = cap;
      }
      if (Object.keys(next).length > 0) prov.oauthAccountFailover = next;
      else delete prov.oauthAccountFailover;
      saveConfigPreservingClaudeCode(config);
      return jsonResponse({ ok: true, ...genericPoolSettingsDto(provider, prov, config.pool?.kernel === true) });
    }
    if (provider === "anthropic2" && !configuredAnthropicInstance(config, provider)) return jsonResponse({ error: "Anthropic pool instance is not configured" }, 409);
    let enabled = resolveAnthropicAccountPoolConfig(config, provider)?.enabled === true;
    if (body.enabled !== undefined) {
      if (typeof body.enabled !== "boolean") return jsonResponse({ error: "enabled must be a boolean" }, 400);
      enabled = body.enabled;
    }
    let threshold = resolveAnthropicAccountPoolConfig(config, provider)?.autoSwitchThreshold ?? 80;
    if (body.autoSwitchThreshold !== undefined) {
      if (
        typeof body.autoSwitchThreshold !== "number"
        || !Number.isInteger(body.autoSwitchThreshold)
        || body.autoSwitchThreshold < 0
        || body.autoSwitchThreshold > 100
      ) {
        return jsonResponse({ error: "autoSwitchThreshold must be an integer 0-100" }, 400);
      }
      threshold = body.autoSwitchThreshold;
    }
    let strategy = resolveAnthropicAccountPoolConfig(config, provider)?.strategy;
    if (body.strategy !== undefined) {
      const parsed = parseAccountPoolStrategy(body.strategy);
      if (parsed === null) {
        return jsonResponse({ error: "strategy must be one of: quota, round-robin, fill-first, reset-near-weighted" }, 400);
      }
      strategy = parsed;
    }
    let stickyLimit = resolveAnthropicAccountPoolConfig(config, provider)?.stickyLimit;
    if (body.stickyLimit !== undefined) {
      const parsed = parseAccountPoolStickyLimit(body.stickyLimit);
      if (parsed === null) {
        return jsonResponse({ error: "stickyLimit must be an integer 1-100" }, 400);
      }
      stickyLimit = parsed;
    }
    let quotaWindow = resolveAnthropicAccountPoolConfig(config, provider)?.quotaWindow;
    if (body.quotaWindow !== undefined) {
      const parsed = parseAccountPoolQuotaWindow(body.quotaWindow);
      if (parsed === null) {
        return jsonResponse({ error: "quotaWindow must be one of: five-hour, weekly, max-utilization" }, 400);
      }
      quotaWindow = parsed;
    }
    const parsedLegacyRoutes = Object.hasOwn(body, "routes") && body.routes !== null
      ? parseAnthropicModelRoutes(body.routes) : null;
    if (parsedLegacyRoutes && !parsedLegacyRoutes.ok) return jsonResponse({ error: parsedLegacyRoutes.error }, 400);
    const legacyPatch = (target: OcxConfig) => {
      const pool = { ...resolveAnthropicAccountPoolConfig(target, provider as AnthropicInstanceId) };
      if (body.enabled !== undefined) pool.enabled = enabled;
      else if (pool.enabled === undefined) pool.enabled = false;
      if (body.nativeMessages !== undefined) pool.nativeMessages = body.nativeMessages as boolean;
      if (body.autoSwitchThreshold !== undefined) pool.autoSwitchThreshold = threshold;
      else if (pool.autoSwitchThreshold === undefined) pool.autoSwitchThreshold = 80;
      if (body.strategy !== undefined) pool.strategy = strategy;
      if (body.stickyLimit !== undefined) pool.stickyLimit = stickyLimit;
      if (body.quotaWindow !== undefined) pool.quotaWindow = quotaWindow;
      if (Object.hasOwn(body, "routes")) {
        if (body.routes === null) delete pool.routes;
        else if (parsedLegacyRoutes?.ok) pool.routes = parsedLegacyRoutes.routes;
      }
      writeAnthropicPoolSettings(target, provider as AnthropicInstanceId, pool);
      return { changed: true, value: pool };
    };
    const saved = persistAnthropicPoolPatch(config, provider as AnthropicInstanceId, legacyPatch);
    if (saved.status === "failed") return saved.response;
    return jsonResponse({
      ok: true,
      provider,
      enabled: resolveAnthropicAccountPoolConfig(config, provider)?.enabled === true,
      autoSwitchThreshold: resolveAnthropicAccountPoolConfig(config, provider)?.autoSwitchThreshold ?? 80,
      strategy: normalizeAccountPoolStrategy(resolveAnthropicAccountPoolConfig(config, provider)?.strategy),
      stickyLimit: normalizeAccountPoolStickyLimit(resolveAnthropicAccountPoolConfig(config, provider)?.stickyLimit),
      quotaWindow: normalizeAccountPoolQuotaWindow(resolveAnthropicAccountPoolConfig(config, provider)?.quotaWindow),
      routes: resolveAnthropicAccountPoolConfig(config, provider)?.routes ?? null,
      nativeMessages: !Object.hasOwn(resolveAnthropicAccountPoolConfig(config, provider), "nativeMessages") || resolveAnthropicAccountPoolConfig(config, provider)?.nativeMessages === true,
      ...(saved.warning ? { warning: saved.warning } : {}),
      experimental: true,
    });
  }
  return null;
}

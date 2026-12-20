/**
 * GET, PUT, and PATCH /api/pool/settings.
 * The Anthropic account-pool editor stays in oauth-pool-routes.ts.
 */
import { type AnthropicInstanceId } from "../../providers/anthropic-instance";
import { resolveAnthropicAccountPoolConfig } from "../../oauth/anthropic-pool-config";
import { persistAnthropicPoolPatch, writeAnthropicPoolSettings } from "./anthropic-pool-settings";
import { parseAnthropicModelRoutes } from "../../oauth/anthropic-model-routes";
import { saveConfigPreservingClaudeCode } from "../../config";
import { reconcileLiveStateStores } from "../../lib/state-store-registrations";
import { parseAccountPoolStrategy } from "../../codex/pool-rotation";
import { parseCodexAccountPoolStrategy } from "../../codex/pool-rotation";
import { parseAccountPoolQuotaWindow } from "../../oauth/anthropic-routing";
import type { OcxConfig } from "../../types";
import { jsonResponse } from "../auth-cors";
import { isPlainRecord } from "./shared";
import type { ManagementContext } from "./context";
import { readManagementJsonBodyOr } from "./body";

export async function handlePoolSettingsRoute(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config } = ctx;
  if (url.pathname === "/api/pool/settings" && (req.method === "GET" || req.method === "PUT" || req.method === "PATCH")) {
    const {
      poolSettingsCapability, parseGenericPoolStrategy, parseGenericAutoSwitchThreshold, parseGenericStickyLimit, parseKiroAccountCap,
      unifiedPoolSettingsDto,
    } = await import("../../oauth/pool-settings-capability");
    const rawBody = req.method === "GET" ? {} : await readManagementJsonBodyOr(req, {});
    if (req.method !== "GET" && !isPlainRecord(rawBody)) {
      return jsonResponse({ error: "body must be an object" }, 400);
    }
    const fields = rawBody as { provider?: unknown; enabled?: unknown; strategy?: unknown; stickyLimit?: unknown; autoSwitchThreshold?: unknown; quotaWindow?: unknown; maxConcurrentPerAccount?: unknown; routes?: unknown; nativeMessages?: unknown };
    const provider = req.method === "GET"
      ? (url.searchParams.get("provider") ?? "").trim().toLowerCase()
      : (typeof fields.provider === "string" ? fields.provider.trim().toLowerCase() : "");
    const kind = provider ? poolSettingsCapability(provider, config.providers?.[provider]) : null;
    if (!provider || !kind) {
      return jsonResponse({ error: "pool settings are only available for the codex, anthropic and generic OAuth pools" }, 400);
    }
    if (Object.hasOwn(fields, "nativeMessages")) {
      if (kind !== "anthropic") return jsonResponse({ error: "nativeMessages is only part of the anthropic pool contract" }, 400);
      if (typeof fields.nativeMessages !== "boolean") return jsonResponse({ error: "nativeMessages must be a boolean" }, 400);
    }
    // Validate the strategy for this pool kind before any write.
    let strategy: string | undefined;
    if (fields.strategy !== undefined) {
      const parsed = kind === "codex" ? parseCodexAccountPoolStrategy(fields.strategy)
        : kind === "generic" ? parseGenericPoolStrategy(fields.strategy, provider)
        : parseAccountPoolStrategy(fields.strategy);
      if (parsed === null) {
        const extra = kind === "anthropic" ? "reset-near-weighted"
          : kind === "codex" ? "reset-first, reset-near-weighted, preserve-long-quota"
          : provider === "kiro" ? "reset-first, least-loaded" : "reset-first";
        return jsonResponse({ error: `strategy must be one of: quota, round-robin, fill-first, ${extra}` }, 400);
      }
      strategy = parsed;
    }
    let stickyLimit: number | undefined;
    if (fields.stickyLimit !== undefined) {
      const parsed = parseGenericStickyLimit(fields.stickyLimit);
      if (parsed === null) return jsonResponse({ error: "stickyLimit must be an integer 1-100" }, 400);
      stickyLimit = parsed;
    }
    let autoSwitchThreshold: number | undefined;
    if (fields.autoSwitchThreshold !== undefined) {
      const parsed = parseGenericAutoSwitchThreshold(fields.autoSwitchThreshold);
      if (parsed === null) return jsonResponse({ error: "autoSwitchThreshold must be an integer 0-100" }, 400);
      autoSwitchThreshold = parsed;
    }
    if (Object.hasOwn(fields, "routes") && kind !== "anthropic") return jsonResponse({ error: "routes are only part of the anthropic pool contract" }, 400);
    const parsedRoutes = Object.hasOwn(fields, "routes") && fields.routes !== null
      ? parseAnthropicModelRoutes(fields.routes) : null;
    if (parsedRoutes && !parsedRoutes.ok) return jsonResponse({ error: parsedRoutes.error }, 400);
    if (fields.quotaWindow !== undefined && kind !== "anthropic") {
      return jsonResponse({ error: "quotaWindow is only part of the anthropic pool contract" }, 400);
    }
    let quotaWindow: string | undefined;
    if (fields.quotaWindow !== undefined) {
      const parsed = parseAccountPoolQuotaWindow(fields.quotaWindow);
      if (parsed === null) return jsonResponse({ error: "quotaWindow must be one of: five-hour, weekly, max-utilization" }, 400);
      quotaWindow = parsed;
    }
    if (fields.enabled !== undefined) {
      if (kind === "codex") return jsonResponse({ error: "enabled is not part of the codex pool contract" }, 400);
      if (typeof fields.enabled !== "boolean") return jsonResponse({ error: "enabled must be a boolean" }, 400);
    }
    let accountCap: number | null | undefined;
    if (fields.maxConcurrentPerAccount !== undefined) {
      if (provider !== "kiro" || kind !== "generic") return jsonResponse({ error: "maxConcurrentPerAccount is only supported for Kiro OAuth" }, 400);
      accountCap = fields.maxConcurrentPerAccount === null ? null : parseKiroAccountCap(fields.maxConcurrentPerAccount);
      if (accountCap === null && fields.maxConcurrentPerAccount !== null) return jsonResponse({ error: "maxConcurrentPerAccount must be an integer 1-100 or null" }, 400);
    }

    if (req.method !== "GET") {
      if (kind === "codex") {
        if (strategy !== undefined) config.accountPoolStrategy = strategy as never;
        if (stickyLimit !== undefined) config.accountPoolStickyLimit = stickyLimit;
        if (autoSwitchThreshold !== undefined) config.autoSwitchThreshold = autoSwitchThreshold;
      } else if (kind === "anthropic") {
        const patchPool = (target: OcxConfig) => {
          const pool = { ...resolveAnthropicAccountPoolConfig(target, provider as AnthropicInstanceId) };
          if (fields.nativeMessages !== undefined) pool.nativeMessages = fields.nativeMessages as boolean;
          if (fields.enabled !== undefined) pool.enabled = fields.enabled as boolean;
          if (strategy !== undefined) pool.strategy = strategy as never;
          if (stickyLimit !== undefined) pool.stickyLimit = stickyLimit;
          if (autoSwitchThreshold !== undefined) pool.autoSwitchThreshold = autoSwitchThreshold;
          if (quotaWindow !== undefined) pool.quotaWindow = quotaWindow as never;
          if (Object.hasOwn(fields, "routes")) {
            if (fields.routes === null) delete pool.routes;
            else if (parsedRoutes?.ok) pool.routes = parsedRoutes.routes;
          }
          writeAnthropicPoolSettings(target, provider as AnthropicInstanceId, pool);
          return { changed: true, value: pool };
        };
        const saved = persistAnthropicPoolPatch(config, provider as AnthropicInstanceId, patchPool);
        if (saved.status === "failed") return saved.response;
        return jsonResponse({ ...unifiedPoolSettingsDto(config, provider, kind), ...(saved.warning ? { warning: saved.warning } : {}) });
      } else {
        const prov = config.providers[provider]!;
        const next = { ...(prov.oauthAccountFailover ?? {}) };
        if (fields.enabled !== undefined) next.enabled = fields.enabled as boolean;
        if (strategy !== undefined) next.strategy = strategy as never;
        if (accountCap === null) delete next.maxConcurrentPerAccount;
        else if (accountCap !== undefined) next.maxConcurrentPerAccount = accountCap;
        if (stickyLimit !== undefined) next.stickyLimit = stickyLimit;
        if (autoSwitchThreshold !== undefined) next.autoSwitchThreshold = autoSwitchThreshold;
        if (Object.keys(next).length > 0) prov.oauthAccountFailover = next;
        else delete prov.oauthAccountFailover;
      }
      saveConfigPreservingClaudeCode(config);
      reconcileLiveStateStores();
    }
    return jsonResponse(unifiedPoolSettingsDto(config, provider, kind));
  }
  return null;
}

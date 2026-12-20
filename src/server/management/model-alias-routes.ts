/**
 * Provider and model alias reads and writes.
 */
import { hasOwnProvider, isValidProviderName, saveConfigPreservingClaudeCode } from "../../config";
import { knownModelIdsForProvider } from "../../router";
import { effectiveModelAliases, MODEL_ALIAS_PATTERN, templateAliasPlan } from "../../providers/default-aliases";
import { aliasTemplateError } from "../../providers/alias-template";
import { comboPublicModelId } from "../../combos/types";
import { jsonResponse } from "../auth-cors";
import { isPlainRecord } from "./shared";
import type { ManagementContext } from "./context";
import { readManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";

export async function handleModelAliasRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  const persistConfig = deps.saveConfigPreservingClaudeCode ?? saveConfigPreservingClaudeCode;
  if (url.pathname === "/api/aliases" && req.method === "GET") {
    const providers: Record<string, string> = {};
    const models: Record<string, Record<string, { alias: string; source: "user" | "builtin" | "template"; stale?: boolean }>> = {};
    for (const [name, provider] of Object.entries(config.providers)) {
      if (provider.alias) providers[name] = provider.alias;
      const known = knownModelIdsForProvider(name, provider, config);
      const knownSet = new Set(known);
      const rows: Record<string, { alias: string; source: "user" | "builtin" | "template"; stale?: boolean }> = {};
      for (const [id, value] of effectiveModelAliases(config, provider, new Set([...known, ...Object.keys(provider.modelAliases ?? {})]), name)) {
        rows[id] = { ...value, ...(!knownSet.has(id) ? { stale: true } : {}) };
      }
      if (Object.keys(rows).length) models[name] = rows;
    }
    const templates = Object.fromEntries(Object.entries(config.providers)
      .filter(([, provider]) => typeof provider.aliasTemplate === "string").map(([name, provider]) => [name, provider.aliasTemplate]));
    return jsonResponse({ providers, models, templates, defaults: {
      global: config.defaultModelAliases ?? false,
      providers: Object.fromEntries(Object.entries(config.providers).filter(([, p]) => p.defaultAliases !== undefined).map(([n, p]) => [n, p.defaultAliases])),
    } });
  }

  const providerAliasMatch = url.pathname.match(/^\/api\/providers\/([^/]+)\/alias$/);
  if (providerAliasMatch && req.method === "PUT") {
    const name = decodeURIComponent(providerAliasMatch[1]!);
    // `keys` is not a provider name: `/api/providers/keys/alias` is the API-KEY POOL's rename
    // endpoint (oauth-account-routes.ts), and model routes are dispatched BEFORE it. Without
    // this guard the alias route matched `name = "keys"`, found no such provider, and returned
    // 404 for every key-pool rename.
    if (name === "keys") return null;
    // Own keys only: `__proto__` or `constructor` would otherwise resolve to Object.prototype.
    if (!hasOwnProvider(config.providers, name)) return jsonResponse({ error: `provider '${name}' not found` }, 404, req, config);
    const provider = config.providers[name]!;
    let raw: unknown;
    try { raw = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    if (!isPlainRecord(raw) || (raw.alias !== null && typeof raw.alias !== "string")) return jsonResponse({ error: "alias must be a string or null" }, 400, req, config);
    const alias = typeof raw.alias === "string" ? raw.alias.trim() : null;
    if (alias && !isValidProviderName(alias)) return jsonResponse({ error: "invalid provider alias" }, 400, req, config);
    const lower = alias?.toLowerCase();
    const collision = lower && Object.entries(config.providers).find(([other, p]) =>
      other !== name && (other.toLowerCase() === lower || p.alias?.toLowerCase() === lower));
    const comboCollision = lower && Object.entries(config.combos ?? {}).find(([, combo]) => comboPublicModelId("", combo).toLowerCase() === lower);
    const accountCollision = lower && Object.keys(config.codexAccountNamespaces ?? {}).find(value => value.toLowerCase() === lower);
    if (collision || comboCollision || accountCollision) return jsonResponse({ error: `alias conflicts with '${collision?.[0] ?? comboCollision?.[0] ?? accountCollision}'` }, 409, req, config);
    if (alias) provider.alias = alias; else delete provider.alias;
    persistConfig(config);
    const catalogRefresh = await convergeCodexCatalog();
    return jsonResponse({ ok: true, provider: name, alias, catalogRefresh });
  }

  const aliasTemplateMatch = url.pathname.match(/^\/api\/providers\/([^/]+)\/alias-template$/);
  if (aliasTemplateMatch && req.method === "PUT") {
    const name = decodeURIComponent(aliasTemplateMatch[1]!);
    if (name === "keys") return null;
    // Own keys only: `__proto__` or `constructor` would otherwise resolve to Object.prototype.
    if (!hasOwnProvider(config.providers, name)) return jsonResponse({ error: `provider '${name}' not found` }, 404, req, config);
    const provider = config.providers[name]!;
    let raw: unknown;
    try { raw = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    if (!isPlainRecord(raw) || (raw.template !== null && typeof raw.template !== "string")) {
      return jsonResponse({ error: "template must be a string or null" }, 400, req, config);
    }
    const template = typeof raw.template === "string" ? raw.template.trim() : null;
    const problem = template === null ? null : aliasTemplateError(template);
    if (problem) return jsonResponse({ error: problem }, 400, req, config);
    if (template) provider.aliasTemplate = template; else delete provider.aliasTemplate;
    persistConfig(config);
    const catalogRefresh = await convergeCodexCatalog();
    if (!template) return jsonResponse({ ok: true, provider: name, template: null, catalogRefresh });
    const known = knownModelIdsForProvider(name, provider, config);
    const existing = effectiveModelAliases(config, { ...provider, aliasTemplate: undefined }, known, name);
    const plan = templateAliasPlan(config, provider, name, known, existing);
    return jsonResponse({
      ok: true, provider: name, template,
      preview: { generated: plan.accepted.size, skipped: plan.skipped.slice(0, 50), skippedTotal: plan.skipped.length },
      catalogRefresh,
    });
  }

  const modelAliasMatch = url.pathname.match(/^\/api\/providers\/([^/]+)\/model-aliases$/);
  if (modelAliasMatch && req.method === "PUT") {
    const name = decodeURIComponent(modelAliasMatch[1]!);
    if (name === "keys") return null;
    // Own keys only: `__proto__` or `constructor` would otherwise resolve to Object.prototype.
    if (!hasOwnProvider(config.providers, name)) return jsonResponse({ error: `provider '${name}' not found` }, 404, req, config);
    const provider = config.providers[name]!;
    let raw: unknown;
    try { raw = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    if (!isPlainRecord(raw) || (raw.set !== undefined && !isPlainRecord(raw.set)) || (raw.remove !== undefined && !Array.isArray(raw.remove))) return jsonResponse({ error: "invalid model alias update" }, 400, req, config);
    const next = { ...(provider.modelAliases ?? {}) };
    for (const id of (raw.remove ?? []) as unknown[]) if (typeof id === "string") delete next[id];
    const conflicts: Array<{ alias: string; heldBy: string }> = [];
    const known = knownModelIdsForProvider(name, provider, config);
    for (const [id, value] of Object.entries((raw.set ?? {}) as Record<string, unknown>)) {
      if (typeof value !== "string" || !MODEL_ALIAS_PATTERN.test(value)) return jsonResponse({ error: `invalid model alias for '${id}'` }, 400, req, config);
      const lower = value.toLowerCase();
      const heldBy = Object.entries(next).find(([other, alias]) => other !== id && alias.toLowerCase() === lower)?.[0]
        ?? known.find(native => native.toLowerCase() === lower)
        ?? Object.entries(config.combos ?? {}).find(([, combo]) => comboPublicModelId("", combo).toLowerCase() === lower)?.[0];
      if (heldBy || /^(?:gpt-|o1-|o3-|o4-|codex-)/i.test(value)) conflicts.push({ alias: value, heldBy: heldBy ?? "native OpenAI family" });
      else next[id] = value;
    }
    if (conflicts.length) return jsonResponse({ error: "model alias collision", conflicts }, 409, req, config);
    provider.modelAliases = next;
    persistConfig(config);
    const catalogRefresh = await convergeCodexCatalog();
    return jsonResponse({ ok: true, aliases: next, catalogRefresh });
  }

  if (url.pathname === "/api/default-aliases" && req.method === "PUT") {
    let raw: unknown;
    try { raw = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    if (!isPlainRecord(raw) || typeof raw.enabled !== "boolean" || (raw.provider !== undefined && typeof raw.provider !== "string")) return jsonResponse({ error: "enabled must be boolean" }, 400, req, config);
    if (typeof raw.provider === "string") {
      // Own keys only, as in the alias routes above.
      if (!hasOwnProvider(config.providers, raw.provider)) return jsonResponse({ error: `provider '${raw.provider}' not found` }, 404, req, config);
      config.providers[raw.provider]!.defaultAliases = raw.enabled;
    } else config.defaultModelAliases = raw.enabled;
    persistConfig(config);
    const catalogRefresh = await convergeCodexCatalog();
    return jsonResponse({ ok: true, catalogRefresh });
  }
  return null;
}

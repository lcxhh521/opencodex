/**
 * Gateway /api/keys routes. Provider key-pool routes stay in provider-key-routes.ts.
 */
import type { ManagementContext } from "./context";
import { randomBytes } from "node:crypto";
import { saveConfigPreservingClaudeCode } from "../../config";
import { reconcileLiveStateStores } from "../../lib/state-store-registrations";
import { AUTH_MATRIX, jsonResponse } from "../auth-cors";
import { buildApiAccessEndpoints } from "./api-access";
import { abortApiKeyRotation, commitApiKeyRotation, removeExpiredApiKeyRotations, startApiKeyRotation } from "./api-key-rotation";
import { commitProviderPatch } from "./provider-patch-transaction";
import { issueApiKeyInProcess, readJsonBody, revokeApiKeyInProcess, validateKeyName } from "./provider-key-routes";

export async function handleApiKeyRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, principal } = ctx;
  // ---------------------------------------------------------------------------
  // API Keys management
  // ---------------------------------------------------------------------------
  if (url.pathname === "/api/keys" && req.method === "GET") {
    if (removeExpiredApiKeyRotations(config)) {
      saveConfigPreservingClaudeCode(config);
      reconcileLiveStateStores();
    }
    const keys = config.apiKeys ?? [];
    const endpoints = buildApiAccessEndpoints(config, {
      requestUrl: req.url,
      requestHost: req.headers.get("host"),
      requestOrigin: req.headers.get("origin"),
    });
    const { readApiKeyUsageRollup } = await import("./api-key-usage");
    const { rollup, attributionSince, historyTruncated, usageIncomplete, usageIncompleteReason } = await readApiKeyUsageRollup(keys.map(k => k.id), config.managementUsageMaxReadBytes);
    return jsonResponse({
      // 8 random hex past the fixed `ocx_data_` literal: enough to tell two keys
      // apart in a list, with 128 bits of the tail still unrevealed. Masking only
      // 8 characters showed `ocx_data...` for every key ever generated.
      keys: keys.map(k => ({
        id: k.id,
        name: k.name,
        prefix: k.key.slice(0, 17) + "...",
        createdAt: k.createdAt,
        // Scope is metadata, not secret: an operator has to be able to read
        // what a key may reach without minting a replacement to find out.
        ...(k.allowedProviders ? { allowedProviders: [...k.allowedProviders] } : {}),
        ...(k.allowedModels ? { allowedModels: [...k.allowedModels] } : {}),
        ...(k.pendingRotation ? { pendingRotation: {
          id: k.pendingRotation.id,
          createdAt: k.pendingRotation.createdAt,
          expiresAt: k.pendingRotation.expiresAt,
        } } : {}),
        usage: rollup.get(k.id) ?? { requests7d: 0, totalRequests: 0 },
      })),
      // Dataset-level and singular: it describes the usage log, not any one key.
      ...(attributionSince ? { attributionSince } : {}),
      ...(historyTruncated ? { historyTruncated: true } : {}),
      ...(usageIncomplete ? { usageIncomplete: true, usageIncompleteReason } : {}),
      authMatrix: AUTH_MATRIX,
      ...endpoints,
    }, 200, req, config);
  }

  if (url.pathname === "/api/keys/reveal" && req.method === "POST") {
    if (principal !== "gui-session") {
      return jsonResponse({ error: "dashboard session required" }, 403, req, config);
    }
    // Local page bootstrap is sufficient for the dashboard, not stored-secret disclosure.
    const authorized = () => ctx.sessionControl?.canRevealDataKeys?.(req, config) === true;
    const denied = () => jsonResponse({ error: "operator-authorized dashboard session required" }, 403, req, config);
    if (!authorized()) return denied();
    const body = await readJsonBody(req);
    // Body reception can outlive the session or its revocation; do not trust cached admission.
    if (!authorized()) return denied();
    if (!body || Object.keys(body).length !== 1 || typeof body.id !== "string" || !body.id) {
      return jsonResponse({ error: "invalid body" }, 400, req, config);
    }
    const entry = config.apiKeys?.find(key => key.id === body.id);
    if (!entry) return jsonResponse({ error: "key not found" }, 404, req, config);
    const response = jsonResponse({ key: entry.key }, 200, req, config);
    response.headers.set("Cache-Control", "no-store");
    return response;
  }

  if (url.pathname === "/api/keys/rotate" && req.method === "POST") {
    const body = await readJsonBody(req);
    if (!body || Object.keys(body).length !== 1 || typeof body.id !== "string" || !body.id) {
      return jsonResponse({ error: "invalid body" }, 400, req, config);
    }
    const keyId = body.id;
    let result: ReturnType<typeof startApiKeyRotation> | undefined;
    try {
      commitProviderPatch(config, () => {
        result = startApiKeyRotation(config, keyId);
      }, next => {
        if (result && !("error" in result)) saveConfigPreservingClaudeCode(next);
      });
    } catch {
      return jsonResponse({ error: "Could not save settings" }, 500, req, config);
    }
    if (!result || "error" in result) {
      return jsonResponse({ error: result?.error === "not-found" ? "key not found" : "rotation already pending" }, result?.error === "not-found" ? 404 : 409, req, config);
    }
    reconcileLiveStateStores();
    return jsonResponse(result, 201, req, config);
  }

  if (url.pathname === "/api/keys/rotate/commit" && req.method === "POST") {
    const body = await readJsonBody(req);
    if (!body || Object.keys(body).length !== 2 || typeof body.id !== "string" || !body.id
      || typeof body.rotationId !== "string" || !body.rotationId) {
      return jsonResponse({ error: "invalid body" }, 400, req, config);
    }
    const keyId = body.id;
    const rotationId = body.rotationId;
    let result: ReturnType<typeof commitApiKeyRotation> | undefined;
    try {
      commitProviderPatch(config, () => {
        result = commitApiKeyRotation(config, keyId, rotationId);
      }, next => {
        if (result && (!("error" in result) || result.error === "expired")) {
          saveConfigPreservingClaudeCode(next);
        }
      });
    } catch {
      return jsonResponse({ error: "Could not save settings" }, 500, req, config);
    }
    if (!result || "error" in result) {
      return jsonResponse({ error: result?.error === "not-found" ? "key rotation not found" : `rotation ${result?.error}` }, result?.error === "not-found" ? 404 : 409, req, config);
    }
    reconcileLiveStateStores();
    return jsonResponse({ ok: true }, 200, req, config);
  }

  if (url.pathname === "/api/keys/rotate" && req.method === "DELETE") {
    const body = await readJsonBody(req);
    if (!body || Object.keys(body).length !== 2 || typeof body.id !== "string" || !body.id
      || typeof body.rotationId !== "string" || !body.rotationId) {
      return jsonResponse({ error: "invalid body" }, 400, req, config);
    }
    const keyId = body.id;
    const rotationId = body.rotationId;
    let aborted = false;
    try {
      commitProviderPatch(config, () => {
        aborted = abortApiKeyRotation(config, keyId, rotationId);
      }, next => {
        if (aborted) saveConfigPreservingClaudeCode(next);
      });
    } catch {
      return jsonResponse({ error: "Could not save settings" }, 500, req, config);
    }
    if (!aborted) {
      return jsonResponse({ error: "key rotation not found or mismatched" }, 409, req, config);
    }
    reconcileLiveStateStores();
    return jsonResponse({ ok: true }, 200, req, config);
  }

  if (url.pathname === "/api/keys" && req.method === "POST") {
    const body = await readJsonBody(req);
    if (!body) return jsonResponse({ error: "invalid body" }, 400, req, config);
    const nameField = validateKeyName(body.name, { required: false });
    if ("error" in nameField) return jsonResponse({ error: nameField.error }, 400, req, config);
    const name = nameField.value || "default";
    const entry = issueApiKeyInProcess(config, name); // shared helper uses randomBytes(20)
    return jsonResponse({ id: entry.id, name: entry.name, key: entry.key, createdAt: entry.createdAt }, 201, req, config);
  }

  if (url.pathname === "/api/keys" && req.method === "PATCH") {
    const body = await readJsonBody(req);
    if (!body) return jsonResponse({ error: "invalid body" }, 400, req, config);
    if (typeof body.id !== "string" || !body.id) return jsonResponse({ error: "id required" }, 400, req, config);
    const existing = (config.apiKeys ?? []).find(k => k.id === body.id);
    if (!existing) return jsonResponse({ error: "key not found" }, 404, req, config);
    const entry = { ...existing };
    // Rename and scope are independent edits. A scope-only PATCH must not have
    // to restate the name, and a rename must not silently widen a scope, so
    // each field is applied only when the caller actually sent it.
    const renaming = body.name !== undefined;
    const scopingProviders = body.allowedProviders !== undefined;
    const scopingModels = body.allowedModels !== undefined;
    if (!renaming && !scopingProviders && !scopingModels) {
      return jsonResponse({ error: "name, allowedProviders or allowedModels required" }, 400, req, config);
    }
    if (renaming) {
      const nameField = validateKeyName(body.name, { required: true });
      if ("error" in nameField) return jsonResponse({ error: nameField.error }, 400, req, config);
      entry.name = nameField.value;
    }
    for (const [field, sent] of [["allowedProviders", scopingProviders], ["allowedModels", scopingModels]] as const) {
      if (!sent) continue;
      const value = body[field];
      // `null` and `[]` both clear the list back to unrestricted; anything else
      // must be a list of non-empty strings, because a silently ignored malformed
      // scope would read as "allowed everything" to whoever set it.
      if (value === null) { delete entry[field]; continue; }
      if (!Array.isArray(value) || value.some(item => typeof item !== "string" || !item.trim() || item.length > 256)) {
        return jsonResponse({ error: `${field} must be a list of non-empty names` }, 400, req, config);
      }
      const normalized = [...new Set((value as string[]).map(item => item.trim()))];
      if (normalized.length === 0) delete entry[field];
      else entry[field] = normalized;
    }
    // Publish the validated replacement only after every field is accepted.
    config.apiKeys = config.apiKeys!.map(key => key === existing ? entry : key);
    saveConfigPreservingClaudeCode(config);
    reconcileLiveStateStores();
    // Never echo key material from a rename.
    return jsonResponse({
      id: entry.id,
      name: entry.name,
      createdAt: entry.createdAt,
      ...(entry.allowedProviders ? { allowedProviders: [...entry.allowedProviders] } : {}),
      ...(entry.allowedModels ? { allowedModels: [...entry.allowedModels] } : {}),
    }, 200, req, config);
  }

  if (url.pathname === "/api/keys" && req.method === "DELETE") {
    const body = await readJsonBody(req);
    if (!body) return jsonResponse({ error: "invalid body" }, 400, req, config);
    if (typeof body.id !== "string" || !body.id) return jsonResponse({ error: "id required" }, 400, req, config);
    // A stale id must not read as a successful revocation.
    if (!revokeApiKeyInProcess(config, body.id)) return jsonResponse({ error: "key not found" }, 404, req, config);
    return jsonResponse({ success: true }, 200, req, config);
  }

  return null;
}

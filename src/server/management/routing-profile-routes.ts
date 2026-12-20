/**
 * Routing-profile management API (RI-04).
 *
 * - `GET    /api/routing-profiles` - normalized profiles with revisions
 * - `PUT    /api/routing-profiles` - create or replace one validated profile
 * - `DELETE /api/routing-profiles?id=<id>` - remove one profile
 * - `POST   /api/routing-profiles/dry-run` - deterministic dry-run evaluation
 *   (never dispatches an upstream request)
 */

import { handleRoutingProfilePutRoute } from "./routing-profile-put-route";
import {
  getRoutingProfile,
  listRoutingProfileIds,
  policyPublicModelId,
} from "../../routing/profile";
import { evaluatePolicyProfile, type PolicyCandidateEvidence, type PolicyRequestEvidence } from "../../routing/evaluator";
import { assemblePolicyCandidateEvidence } from "../../routing/compatibility/assemble";
import { activateLab, labActivationRequired } from "../../lib/lab-activation";
import { quotaEvidenceForCandidate } from "../../routing/quota";
import { routedProviderConfig } from "../../router";
import { deleteConfigTopLevelKey, saveConfigPreservingClaudeCode, getConfigDir } from "../../config";
import { reconcileLiveStateStores } from "../../lib/state-store-registrations";
import { isPlainRecord } from "./shared";
import { readManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";
import { jsonResponse } from "../auth-cors";
import type { ManagementContext } from "./context";
import type { OcxConfig } from "../../types";

export function profileDto(config: Parameters<typeof getRoutingProfile>[0], id: string): Record<string, unknown> | null {
  const profile = getRoutingProfile(config, id);
  if (!profile) return null;
  return {
    id,
    alias: profile.alias,
    model: policyPublicModelId(id, profile),
    revision: profile.revision,
    candidates: profile.candidates,
    require: profile.require,
    optimize: profile.optimize,
    limits: profile.limits,
    unknownEvidence: profile.unknownEvidence,
    ...(profile.compatibility ? { compatibility: profile.compatibility } : {}),
  };
}

function parseEvidence(raw: unknown): { evidence: PolicyRequestEvidence; ok: boolean } {
  // Absent evidence is empty evidence, mirroring the absent-candidates case.
  if (raw === undefined) return { evidence: {}, ok: true };
  if (!isPlainRecord(raw)) return { evidence: {}, ok: false };
  const record = raw as Record<string, unknown>;
  const evidence: PolicyRequestEvidence = {};
  if (typeof record.contextWindow === "number" && Number.isFinite(record.contextWindow) && record.contextWindow >= 0) {
    evidence.contextWindow = record.contextWindow;
  }
  for (const key of ["toolsRequired", "imageInputRequired", "structuredOutputRequired", "encryptedCodexTask"] as const) {
    if (typeof record[key] === "boolean") evidence[key] = record[key];
  }
  if (typeof record.reasoningEffort === "string") evidence.reasoningEffort = record.reasoningEffort;
  if (typeof record.serviceTier === "string") evidence.serviceTier = record.serviceTier;
  return { evidence, ok: true };
}

function parseCandidateEvidence(raw: unknown, config: OcxConfig): PolicyCandidateEvidence[] | null {
  if (!Array.isArray(raw)) return null;
  const out: PolicyCandidateEvidence[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) return null;
    const provider = item.provider;
    const model = item.model;
    if (typeof provider !== "string" || typeof model !== "string") return null;
    out.push({
      provider,
      model,
      ...(typeof item.accountRef === "string" ? { accountRef: item.accountRef } : {}),
      ...(typeof item.codexAccountId === "string" ? { codexAccountId: item.codexAccountId } : {}),
      // Dry-run evidence is caller-supplied and echoed back in the result as
      // given; the trace's candidate rows carry only score/exclusions, which
      // the trace builder bounds. Structural casts keep the API permissive.
      ...(isPlainRecord(item.capability) ? { capability: item.capability as unknown as PolicyCandidateEvidence["capability"] } : {}),
      ...(isPlainRecord(item.health) ? { health: item.health as unknown as PolicyCandidateEvidence["health"] } : {}),
      ...(isPlainRecord(item.quota) ? { quota: item.quota as unknown as PolicyCandidateEvidence["quota"] } : {}),
      ...(isPlainRecord(item.cost) ? { cost: item.cost as unknown as PolicyCandidateEvidence["cost"] } : {}),
      // Derive account-scoped quota evidence from the documented refs when the
      // caller does not supply an explicit quota object, so a dry-run following
      // the documented shape reports the same cached account quota as routing.
      ...(item.quota === undefined && typeof item.codexAccountId === "string"
        ? { quota: quotaEvidenceForCandidate({ provider, model, codexAccountId: item.codexAccountId }, config) }
        : {}),
      ...(item.quota === undefined && typeof item.accountRef === "string" && typeof item.codexAccountId !== "string"
        ? { quota: quotaEvidenceForCandidate({ provider, model, accountRef: item.accountRef }, config) }
        : {}),
    });
  }
  return out;
}

function assembleCandidateEvidence(
  config: OcxConfig,
  profile: NonNullable<ReturnType<typeof getRoutingProfile>>,
  now: number,
): PolicyCandidateEvidence[] {
  return assemblePolicyCandidateEvidence(config, profile, now, {
    routedProviderConfig,
  });
}

export async function handleRoutingProfileRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, convergeCodexCatalog } = ctx;

  if (url.pathname === "/api/routing-profiles" && req.method === "GET") {
    const profiles = listRoutingProfileIds(config).map(id => profileDto(config, id)).filter(
      (profile): profile is Record<string, unknown> => profile !== null,
    );
    return jsonResponse({ profiles }, 200, req, config);
  }

  if (url.pathname === "/api/routing-profiles" && req.method === "PUT") {
    return handleRoutingProfilePutRoute(ctx);
  }

  if (url.pathname === "/api/routing-profiles" && req.method === "DELETE") {
    const id = url.searchParams.get("id")?.trim();
    if (!id) {
      return jsonResponse({ error: "id query param is required" }, 400, req, config);
    }
    if (!Object.hasOwn(config.routingProfiles ?? {}, id)) {
      return jsonResponse({ error: "unknown routing profile" }, 404, req, config);
    }

    const nextProfiles = { ...(config.routingProfiles ?? {}) };
    delete nextProfiles[id];
    if (Object.keys(nextProfiles).length > 0) config.routingProfiles = nextProfiles;
    else deleteConfigTopLevelKey(config, "routingProfiles");
    const saveConfigPreservingClaudeCodeSafe = deps.saveConfigPreservingClaudeCode ?? saveConfigPreservingClaudeCode;
    saveConfigPreservingClaudeCodeSafe(config);
    reconcileLiveStateStores();
    const catalogRefresh = await convergeCodexCatalog();
    return jsonResponse({ success: true, id, catalogRefresh }, 200, req, config);
  }

  if (url.pathname === "/api/routing-profiles/dry-run" && req.method === "POST") {
    let rawBody: unknown;
    try { rawBody = await readManagementJsonBody(req); } catch (error) {
      rethrowManagementBodyTooLarge(error);
      return jsonResponse({ error: "invalid JSON body" }, 400, req, config);
    }
    if (!isPlainRecord(rawBody)) {
      return jsonResponse({ error: "request body must be an object" }, 400, req, config);
    }
    const body = rawBody as Record<string, unknown>;
    const profile = typeof body.profile === "string" ? body.profile.trim() : "";
    if (!profile) {
      return jsonResponse({ error: { code: "missing_profile", message: "profile is required" } }, 400, req, config);
    }
    const resolvedProfile = getRoutingProfile(config, profile);
    if (!resolvedProfile) {
      return jsonResponse({ error: { code: "unknown_profile", message: `unknown routing profile: ${profile}` } }, 404, req, config);
    }
    const { evidence, ok } = parseEvidence(body.evidence);
    if (!ok) {
      return jsonResponse({ error: { code: "invalid_evidence", message: "evidence must be an object" } }, 400, req, config);
    }
    // One clock read for both assembly and evaluation keeps freshness, health,
    // and trace timestamps mutually consistent with the production router.
    const now = Date.now();
    // R3-1: dry-run assembles candidate evidence independently of the startup gate, so an
    // operator preview on a process started without profiles would silently omit
    // compatibility evidence and disagree with production. Activate first.
    if (labActivationRequired(config, getConfigDir())) activateLab(config, getConfigDir());
    const candidateEvidence = body.candidates === undefined
      ? assembleCandidateEvidence(config, resolvedProfile, now)
      : parseCandidateEvidence(body.candidates, config);
    if (candidateEvidence === null) {
      return jsonResponse({ error: { code: "invalid_candidates", message: "candidates must be an array of evidence objects" } }, 400, req, config);
    }
    const result = evaluatePolicyProfile(config, profile, evidence, candidateEvidence, now);
    return jsonResponse(result, 200, req, config);
  }

  return null;
}

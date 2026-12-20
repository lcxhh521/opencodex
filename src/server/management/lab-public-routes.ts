/**
 * Public Compatibility Lab evidence routes.
 * Authenticated lab reads stay in lab-routes.ts.
 *
 * - GET  /api/lab/public/community
 * - POST /api/lab/public/preview
 * - POST /api/lab/public/export
 * - POST /api/lab/public/verify
 * - POST /api/lab/public/community/import
 */
import {
  exportLocalPublicEvidence,
  importCommunityEvidenceValue,
  listCommunityEvidenceContext,
  parseStrictPublicJson,
  previewLocalPublicEvidence,
  summarizePublicEvidenceVerification,
  PublicEvidenceValidationError,
} from "../../lab/public";
import { jsonResponse } from "../auth-cors";
import type { ManagementContext } from "./context";
import { errorResponse, projectionErrorResponse } from "./lab-routes";

const MAX_PUBLIC_REQUEST_BYTES = 2 * 1024 * 1024;

async function readBoundedPublicJson(req: Request): Promise<unknown> {
  const lengthRaw = req.headers.get("content-length");
  if (lengthRaw) {
    const length = Number(lengthRaw);
    if (!Number.isFinite(length) || length < 0 || length > MAX_PUBLIC_REQUEST_BYTES) {
      throw new PublicEvidenceValidationError(
        "public_request_too_large",
        "public evidence request exceeds 2 MiB",
      );
    }
  }
  if (!req.body) {
    throw new PublicEvidenceValidationError("public_request_body", "JSON body is required");
  }
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_PUBLIC_REQUEST_BYTES) {
      await reader.cancel();
      throw new PublicEvidenceValidationError(
        "public_request_too_large",
        "public evidence request exceeds 2 MiB",
      );
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return parseStrictPublicJson(bytes, "public evidence request");
}

function publicEventIds(raw: unknown): string[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new PublicEvidenceValidationError("public_request_body", "request body must be an object");
  }
  const keys = Object.keys(raw);
  if (keys.length !== 1 || keys[0] !== "eventIds") {
    throw new PublicEvidenceValidationError("public_request_body", "only eventIds is accepted");
  }
  const eventIds = (raw as { eventIds?: unknown }).eventIds;
  if (!Array.isArray(eventIds) || !eventIds.every((value) => typeof value === "string")) {
    throw new PublicEvidenceValidationError("public_request_body", "eventIds must be a string array");
  }
  return eventIds as string[];
}

function publicBundleValue(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new PublicEvidenceValidationError("public_request_body", "request body must be an object");
  }
  const keys = Object.keys(raw);
  if (keys.length !== 1 || keys[0] !== "bundle") {
    throw new PublicEvidenceValidationError("public_request_body", "only bundle is accepted");
  }
  return (raw as { bundle?: unknown }).bundle;
}

function publicErrorResponse(err: unknown, ctx: ManagementContext): Response {
  if (err instanceof PublicEvidenceValidationError) {
    const status = err.code === "community_cache_busy" ? 503 : 400;
    const response = errorResponse(err.code, err.message, status, ctx);
    if (status === 503) response.headers.set("Retry-After", "1");
    return response;
  }
  const projected = projectionErrorResponse(err, ctx);
  if (projected) return projected;
  return errorResponse("public_evidence_internal", "internal public evidence failure", 500, ctx);
}

export async function handleLabPublicRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { url, req, config } = ctx;
  if (!url.pathname.startsWith("/api/lab/public")) return null;

  if (req.method === "GET" && url.pathname === "/api/lab/public/community") {
    try {
      return jsonResponse(listCommunityEvidenceContext(), 200, req, config);
    } catch (err) {
      return publicErrorResponse(err, ctx);
    }
  }

  if (req.method === "POST") {
    if (url.pathname === "/api/lab/public/preview") {
      try {
        const body = await readBoundedPublicJson(req);
        return jsonResponse(
          previewLocalPublicEvidence({ eventIds: publicEventIds(body) }),
          200,
          req,
          config,
        );
      } catch (err) {
        return publicErrorResponse(err, ctx);
      }
    }
    if (url.pathname === "/api/lab/public/export") {
      try {
        const body = await readBoundedPublicJson(req);
        return jsonResponse(
          exportLocalPublicEvidence({ eventIds: publicEventIds(body) }),
          200,
          req,
          config,
        );
      } catch (err) {
        return publicErrorResponse(err, ctx);
      }
    }
    if (url.pathname === "/api/lab/public/verify") {
      try {
        const body = await readBoundedPublicJson(req);
        const result = summarizePublicEvidenceVerification(publicBundleValue(body));
        return jsonResponse(
          result,
          result.status === "cryptographically_valid" ? 200 : 400,
          req,
          config,
        );
      } catch (err) {
        return publicErrorResponse(err, ctx);
      }
    }
    if (url.pathname === "/api/lab/public/community/import") {
      try {
        const body = await readBoundedPublicJson(req);
        return jsonResponse(
          importCommunityEvidenceValue(publicBundleValue(body)),
          200,
          req,
          config,
        );
      } catch (err) {
        return publicErrorResponse(err, ctx);
      }
    }
    return null;
  }

  return null;
}

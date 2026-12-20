/**
 * Lab observation, event, and artifact reads.
 * Status, catalog, verdicts, and subjects stay in lab-routes.ts.
 */
import { ARTIFACT_CLASSES } from "../../lab/constants";
import {
  queryLabArtifactByDigest,
  queryLabArtifacts,
  queryLabEventById,
  queryLabEvents,
  queryLabObservations,
} from "../../lab/query";
import { jsonResponse } from "../auth-cors";
import type { ManagementContext } from "./context";
import {
  decodePathSegment,
  errorResponse,
  paginatedEnvelope,
  parseEventKind,
  parseExecutionMode,
  parseLayer,
  parseLimit,
  parseOutcome,
  parseRange,
  projectionErrorResponse,
  rejectUnsafeId,
} from "./lab-routes";

export async function handleLabEvidenceRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { url, req, config } = ctx;
  if (req.method !== "GET") return null;

  if (url.pathname === "/api/lab/observations") {
    const limit = parseLimit(url.searchParams.get("limit"), ctx);
    if (limit instanceof Response) return limit;
    const range = parseRange(url.searchParams.get("from"), url.searchParams.get("to"), ctx);
    if (range instanceof Response) return range;
    const layer = parseLayer(url.searchParams.get("layer"), ctx);
    if (layer instanceof Response) return layer;
    const outcome = parseOutcome(url.searchParams.get("outcome"), ctx);
    if (outcome instanceof Response) return outcome;
    const executionMode = parseExecutionMode(url.searchParams.get("executionMode"), ctx);
    if (executionMode instanceof Response) return executionMode;
    try {
      const page = queryLabObservations({
        subjectId: url.searchParams.get("subjectId")?.trim() || undefined,
        layer,
        suiteId: url.searchParams.get("suiteId")?.trim() || undefined,
        scenarioId: url.searchParams.get("scenarioId")?.trim() || undefined,
        outcome,
        executionMode,
        from: range.from,
        to: range.to,
      }, url.searchParams.get("cursor"), limit);
      return jsonResponse(paginatedEnvelope(page, "observations"), 200, req, config);
    } catch (err) {
      const mapped = projectionErrorResponse(err, ctx);
      if (mapped) return mapped;
      return errorResponse("server_error", "internal lab read failure", 500, ctx);
    }
  }

  if (url.pathname === "/api/lab/events") {
    const limit = parseLimit(url.searchParams.get("limit"), ctx);
    if (limit instanceof Response) return limit;
    const range = parseRange(url.searchParams.get("from"), url.searchParams.get("to"), ctx);
    if (range instanceof Response) return range;
    const eventKind = parseEventKind(url.searchParams.get("eventKind"), ctx);
    if (eventKind instanceof Response) return eventKind;
    const excludedRaw = url.searchParams.get("excluded");
    if (excludedRaw !== null && excludedRaw !== "true" && excludedRaw !== "false") {
      return errorResponse("invalid_excluded", "excluded must be true or false", 400, ctx);
    }
    const excluded = excludedRaw === "true" ? true : excludedRaw === "false" ? false : undefined;
    try {
      const page = queryLabEvents({
        eventKind,
        subjectId: url.searchParams.get("subjectId")?.trim() || undefined,
        from: range.from,
        to: range.to,
        excluded,
      }, url.searchParams.get("cursor"), limit);
      return jsonResponse(paginatedEnvelope(page, "events"), 200, req, config);
    } catch (err) {
      const mapped = projectionErrorResponse(err, ctx);
      if (mapped) return mapped;
      return errorResponse("server_error", "internal lab read failure", 500, ctx);
    }
  }

  const eventMatch = url.pathname.match(/^\/api\/lab\/events\/([^/]+)$/);
  if (eventMatch) {
    const eventId = decodePathSegment(eventMatch[1]!);
    if (eventId === null) return errorResponse("not_found", "unknown resource", 404, ctx);
    const unsafe = rejectUnsafeId(eventId, ctx);
    if (unsafe) return unsafe;
    try {
      const event = queryLabEventById(eventId);
      if (!event) return errorResponse("not_found", "unknown event", 404, ctx);
      return jsonResponse({ event }, 200, req, config);
    } catch (err) {
      const mapped = projectionErrorResponse(err, ctx);
      if (mapped) return mapped;
      return errorResponse("server_error", "internal lab read failure", 500, ctx);
    }
  }

  if (url.pathname === "/api/lab/artifacts") {
    const limit = parseLimit(url.searchParams.get("limit"), ctx);
    if (limit instanceof Response) return limit;
    const statusRaw = url.searchParams.get("status")?.trim();
    const artifactClass = url.searchParams.get("artifactClass")?.trim() || undefined;
    if (statusRaw && !["present", "corrupt", "purged_unavailable"].includes(statusRaw)) {
      return errorResponse("invalid_status", "status must be present, corrupt, or purged_unavailable", 400, ctx);
    }
    if (artifactClass && !ARTIFACT_CLASSES.includes(artifactClass as (typeof ARTIFACT_CLASSES)[number])) {
      return errorResponse(
        "invalid_artifact_class",
        "artifactClass must be a supported artifact class",
        400,
        ctx,
      );
    }
    try {
      const page = queryLabArtifacts({
        status: statusRaw as "present" | "corrupt" | "purged_unavailable" | undefined,
        artifactClass: artifactClass as import("../../lab/constants").ArtifactClass | undefined,
      }, url.searchParams.get("cursor"), limit);
      return jsonResponse(paginatedEnvelope(page, "artifacts"), 200, req, config);
    } catch (err) {
      const mapped = projectionErrorResponse(err, ctx);
      if (mapped) return mapped;
      return errorResponse("server_error", "internal lab read failure", 500, ctx);
    }
  }

  const artifactMatch = url.pathname.match(/^\/api\/lab\/artifacts\/([^/]+)$/);
  if (artifactMatch) {
    const digest = decodePathSegment(artifactMatch[1]!);
    if (digest === null) return errorResponse("not_found", "unknown resource", 404, ctx);
    const unsafe = rejectUnsafeId(digest, ctx);
    if (unsafe) return unsafe;
    try {
      const artifact = queryLabArtifactByDigest(digest);
      if (!artifact) return errorResponse("not_found", "unknown artifact", 404, ctx);
      return jsonResponse({ artifact }, 200, req, config);
    } catch (err) {
      const mapped = projectionErrorResponse(err, ctx);
      if (mapped) return mapped;
      return errorResponse("server_error", "internal lab read failure", 500, ctx);
    }
  }

  return null;
}

/**
 * Request-shape checks for Codex prompt layers, before any file access.
 *
 * The route module re-exports these and still owns the HTTP status mapping.
 */
import {
  composeProjection,
  findInvalidCharacter,
  normalizeBody,
  type CustomLayer,
} from "../../codex/prompt-layers";
import { MAX_BODY_BYTES, MAX_TITLE_CHARS, utf8Bytes } from "./codex-prompt-routes";

const MAX_LAYERS = 32;
export const MAX_COMPOSED_BYTES = 128 * 1024;
const LAYER_ID = /^[a-z0-9]{6}$/;

/**
 * Request validation, entirely before any file access. WP1 validates characters
 * and normalizes; shape and size policy is the route's, and the GUI's identical
 * client-side rules are courtesy — this is the boundary.
 */
type ValidationError = { code: string; message: string; extra?: Record<string, unknown> };

export function validateLayers(raw: unknown): { layers: CustomLayer[] } | { error: ValidationError } {
  if (!Array.isArray(raw)) return { error: { code: "invalid_body", message: "layers must be an array" } };
  if (raw.length > MAX_LAYERS) {
    return { error: { code: "too_many_layers", message: `at most ${MAX_LAYERS} layers` } };
  }
  const seen = new Set<string>();
  const layers: CustomLayer[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return { error: { code: "invalid_body", message: "each layer must be an object" } };
    }
    const v = entry as Record<string, unknown>;
    if (typeof v.id !== "string" || !LAYER_ID.test(v.id)) {
      return { error: { code: "invalid_layer_id", message: "id must be six lowercase alphanumerics" } };
    }
    if (seen.has(v.id)) {
      return { error: { code: "duplicate_layer_id", message: `duplicate id ${v.id}` } };
    }
    seen.add(v.id);
    if (typeof v.title !== "string" || v.title.trim().length === 0
      || v.title.length > MAX_TITLE_CHARS || /[\r\n]/.test(v.title)) {
      return { error: { code: "invalid_title", message: "title must be 1-80 characters on a single line" } };
    }
    if (typeof v.body !== "string") {
      return { error: { code: "invalid_body", message: "body must be a string" } };
    }
    if (typeof v.enabled !== "boolean") {
      return { error: { code: "invalid_body", message: "enabled must be a boolean" } };
    }
    // Normalize first, then measure and scan: tabs and CRLF are normalized rather
    // than rejected, so the cap must apply to what would actually be stored.
    const body = normalizeBody(v.body);
    if (utf8Bytes(body) > MAX_BODY_BYTES) {
      return { error: { code: "body_too_large", message: `layer ${v.id} exceeds ${MAX_BODY_BYTES} bytes` } };
    }
    const invalid = findInvalidCharacter(body);
    if (invalid !== null) {
      return {
        error: {
          code: "invalid_characters",
          message: `layer ${v.id}: code point ${invalid.position} is a ${invalid.reason}`,
          extra: { layerId: v.id, position: invalid.position, reason: invalid.reason },
        },
      };
    }
    layers.push({ id: v.id, title: v.title, body, enabled: v.enabled });
  }
  const composed = composeProjection(layers);
  if (utf8Bytes(composed) > MAX_COMPOSED_BYTES) {
    return { error: { code: "composed_too_large", message: `composed prompt exceeds ${MAX_COMPOSED_BYTES} bytes` } };
  }
  return { layers };
}

export function revisionOf(body: Record<string, unknown>): string | null {
  return typeof body.revision === "string" && body.revision.length > 0 ? body.revision : null;
}


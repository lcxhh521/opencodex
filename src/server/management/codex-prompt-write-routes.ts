/**
 * Codex prompt writes. Reads stay in codex-prompt-routes.ts.
 *
 * The parent checks the dashboard session before calling this handler.
 */
import { jsonResponse } from "../auth-cors";
import type { ManagementContext } from "./context";
import {
  LAYER_INVENTORY,
  adoptDeveloperInstructions,
  normalizeBody,
  previewAdopt,
  readPromptLayers,
  selectBaseVariant,
  setToggle,
  writeBaseVariant,
  writeCustomLayers,
  type BaseSelection,
} from "../../codex/prompt-layers";
import {
  MAX_BODY_BYTES,
  adoptCapFailure,
  fail,
  paths,
  readBody,
  revisionOf,
  settle,
  utf8Bytes,
  validateLayers,
} from "./codex-prompt-routes";

export async function handleCodexPromptWriteRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url } = ctx;
  if (url.pathname === "/api/codex-prompt/toggle" && req.method === "PUT") {
    const body = await readBody(ctx);
    if (!body) return fail(ctx, "invalid_body", 400, "expected a JSON object");
    const id = body.id;
    if (typeof id !== "string") return fail(ctx, "invalid_body", 400, "id must be a string");
    // `null` is the restore-the-default verb: it deletes the line instead of
    // writing the documented default back as a literal, so a later upstream
    // change to the default still reaches this file.
    if (typeof body.enabled !== "boolean" && body.enabled !== null) {
      return fail(ctx, "invalid_body", 400, "enabled must be a boolean or null");
    }
    const revision = revisionOf(body);
    if (!revision) return fail(ctx, "stale_revision", 409, "revision required");

    // Derived from the inventory, not a hand-maintained deny-list: classes base,
    // feature-gated, runtime-conditional and extension-unknown are all covered by
    // one rule, and a new upstream layer is protected the day WP1 lists it. The
    // check must precede setToggle, which collapses every non-toggle id into
    // unknown_layer.
    const descriptor = LAYER_INVENTORY.find(d => d.id === id);
    if (!descriptor) return fail(ctx, "unknown_layer", 400, `no layer ${id}`);
    if (descriptor.class !== "config-toggle") {
      return fail(ctx, "layer_not_toggleable", 409, `${id} is ${descriptor.class} and has no switch`, {
        layerClass: descriptor.class,
      });
    }
    return settle(ctx, setToggle(id, body.enabled, revision, paths(ctx)));
  }

  if (url.pathname === "/api/codex-prompt/custom" && req.method === "PUT") {
    const body = await readBody(ctx);
    if (!body) return fail(ctx, "invalid_body", 400, "expected a JSON object");
    const revision = revisionOf(body);
    if (!revision) return fail(ctx, "stale_revision", 409, "revision required");
    const validated = validateLayers(body.layers);
    if ("error" in validated) {
      const status = validated.error.code === "invalid_characters" ? 400 : 400;
      return fail(ctx, validated.error.code, status, validated.error.message, validated.error.extra);
    }
    return settle(ctx, writeCustomLayers(validated.layers, revision, paths(ctx)));
  }

  if (url.pathname === "/api/codex-prompt/base/select" && req.method === "PUT") {
    const body = await readBody(ctx);
    if (!body) return fail(ctx, "invalid_body", 400, "expected a JSON object");
    const revision = revisionOf(body);
    if (!revision) return fail(ctx, "stale_revision", 409, "revision required");
    const kind = body.kind;
    // `external` is a state we REPORT, never one a caller may ask for: selecting it
    // would mean writing a path we do not own.
    if (kind !== "default" && kind !== "variant") {
      return fail(ctx, "invalid_body", 400, 'kind must be "default" or "variant"');
    }
    let selection: BaseSelection;
    if (kind === "default") {
      selection = { kind: "default" };
    } else {
      if (typeof body.id !== "string") return fail(ctx, "invalid_body", 400, "id must be a string");
      selection = { kind: "variant", id: body.id };
    }
    return settle(ctx, selectBaseVariant(selection, revision, paths(ctx)));
  }

  if (url.pathname === "/api/codex-prompt/base" && req.method === "PUT") {
    const body = await readBody(ctx);
    if (!body) return fail(ctx, "invalid_body", 400, "expected a JSON object");
    const revision = revisionOf(body);
    if (!revision) return fail(ctx, "stale_revision", 409, "revision required");
    // A null id CREATES; a string id edits. `default` is not an id, and the writer
    // rejects it independently - this check only makes the refusal legible.
    const id = body.id === null || body.id === undefined ? null : body.id;
    if (id !== null && typeof id !== "string") return fail(ctx, "invalid_body", 400, "id must be a string or null");
    if (id === "default") return fail(ctx, "unknown_layer", 400, "the default variant has no stored body");
    if (body.delete === true) {
      if (typeof id !== "string") return fail(ctx, "invalid_body", 400, "delete requires an id");
      return settle(ctx, writeBaseVariant({ id, delete: true }, revision, paths(ctx)));
    }
    if (typeof body.title !== "string") return fail(ctx, "invalid_body", 400, "title must be a string");
    if (typeof body.body !== "string") return fail(ctx, "invalid_body", 400, "body must be a string");
    const normalized = normalizeBody(body.body);
    if (utf8Bytes(normalized) > MAX_BODY_BYTES) {
      return fail(ctx, "body_too_large", 400, `base variant exceeds ${MAX_BODY_BYTES} bytes`);
    }
    return settle(ctx, writeBaseVariant({ id, title: body.title, body: normalized }, revision, paths(ctx)));
  }

  if (url.pathname === "/api/codex-prompt/adopt" && req.method === "POST") {
    const body = await readBody(ctx);
    if (!body) return fail(ctx, "invalid_body", 400, "expected a JSON object");
    // An unreadable file must say so. Both adopt and repair inspect read-derived
    // state before ever reaching WP1's own `config_unreadable`, so without this
    // the user was told "nothing to adopt" about a file we could not open.
    const readState = readPromptLayers(paths(ctx));
    if (!readState.readable) {
      return fail(ctx, "config_unreadable", 409, "the configuration file exists but could not be read", {
        path: readState.configPath,
      });
    }
    const preview = previewAdopt(paths(ctx));

    if (preview.reason === "nothing_to_adopt") {
      return fail(ctx, "nothing_to_adopt", 409, "developer_instructions is absent or already owned", {
        path: preview.path,
      });
    }
    if (preview.reason === "unsupported_form") {
      // Translated here because adoptDeveloperInstructions collapses this into
      // developer_instructions_not_owned, which would tell the user nothing about
      // where their text is or why it cannot be imported.
      return fail(ctx, "adopt_unsupported_form", 409, preview.detail, {
        path: preview.path,
        line: preview.line,
        rawLine: preview.rawLine,
      });
    }
    if (preview.reason === "invalid_characters") {
      return fail(ctx, "invalid_characters", 400, preview.detail, { path: preview.path, line: preview.line });
    }

    const capFailure = adoptCapFailure(ctx, preview.decodedBody ?? "");
    if (capFailure) return capFailure;

    if (body.confirm !== true) {
      // Preview writes nothing, by construction: previewAdopt is a pure read.
      return jsonResponse({
        ok: true,
        changed: false,
        preview: {
          rawLine: preview.rawLine,
          decodedBody: preview.decodedBody,
          path: preview.path,
          line: preview.line,
        },
      }, 200, req, ctx.config);
    }

    const revision = revisionOf(body);
    if (!revision) return fail(ctx, "stale_revision", 409, "revision required");
    return settle(ctx, adoptDeveloperInstructions(revision, paths(ctx)));
  }

  return null;
}

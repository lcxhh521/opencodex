/**
 * POST /api/codex-prompt/base/import. The other prompt routes stay in codex-prompt-routes.ts.
 */
import { jsonResponse } from "../auth-cors";
import type { ManagementContext } from "./context";
import {
  MAX_BODY_BYTES,
  MAX_TITLE_CHARS,
  fail,
  ok,
  paths,
  readBody,
  revisionOf,
  settle,
  utf8Bytes,
} from "./codex-prompt-routes";
import {
  MAX_BASE_VARIANTS,
  importBaseVariant,
  previewBaseImport,
  readPromptLayers,
} from "../../codex/prompt-layers";

export async function handleCodexPromptBaseImportRoute(ctx: ManagementContext): Promise<Response | null> {
  const { req, url } = ctx;
  if (url.pathname === "/api/codex-prompt/base/import" && req.method === "POST") {
    // The adopt flow for `model_instructions_file`: preview first, write only on
    // confirmation. The verb exists because /base/select refuses the `external`
    // state by design — that refusal is about SILENT retargeting, and an
    // explicit, previewed import is precisely the opt-in it protects.
    //
    // The preview carries the SERIALIZED variant file — `# {title}\n{body}` —
    // not just the body: the heading is part of what Codex will read, so the
    // thing confirmed must be the whole stored text, title included. Both byte
    // counts are reported and separately named: `bodyBytes` is the budget the
    // 64 KiB cap applies to, `serializedBytes` is the complete file.
    const body = await readBody(ctx);
    if (!body) return fail(ctx, "invalid_body", 400, "expected a JSON object");
    const readState = readPromptLayers(paths(ctx));
    if (!readState.readable) {
      return fail(ctx, "config_unreadable", 409, "the configuration file exists but could not be read", { path: readState.configPath });
    }
    // The title is validated before anything is previewed or written: a caller
    // that supplies one gets the same contract as a custom-layer title —
    // 1-80 characters on a single line.
    if (body.title !== undefined) {
      const t = body.title;
      if (typeof t !== "string" || t.trim().length === 0
        || t.length > MAX_TITLE_CHARS || /[\r\n]/.test(t)) {
        return fail(ctx, "invalid_title", 400, "title must be 1-80 characters on a single line");
      }
    }
    const preview = previewBaseImport(paths(ctx), typeof body.title === "string" ? body.title : undefined);
    if (preview.reason === "nothing_to_import") {
      return fail(ctx, "nothing_to_import", 409,
        "model_instructions_file is absent or already points at a managed variant");
    }
    if (preview.reason === "unsupported_form") {
      return fail(ctx, "import_unsupported_form", 409, preview.detail, {
        path: preview.rawPath,
      });
    }
    if (preview.reason === "file_unreadable") {
      return fail(ctx, "import_file_unreadable", 409, preview.detail, {
        path: preview.resolvedPath ?? preview.rawPath,
      });
    }
    if (preview.reason === "invalid_characters") {
      return fail(ctx, "invalid_characters", 400, preview.detail, { path: preview.resolvedPath });
    }
    // Same boundary as every other write to this key: the 64 KiB cap applies to
    // the BODY alone — the title heading lives outside that budget, unchanged
    // from the managed-variant contract.
    if (preview.reason === "body_too_large" || utf8Bytes(preview.body!) > MAX_BODY_BYTES) {
      return fail(ctx, "body_too_large", 400, `the file body exceeds ${MAX_BODY_BYTES} bytes`, {
        path: preview.resolvedPath,
      });
    }
    if (preview.reason === "slots_full") {
      return fail(ctx, "variant_slots_full", 409,
        `at most ${MAX_BASE_VARIANTS} base variants; delete one first`, {
          maxBaseVariants: MAX_BASE_VARIANTS,
          serialized: preview.serialized,
          resolvedPath: preview.resolvedPath,
        });
    }
    if (body.confirm !== true) {
      // Preview writes nothing, by construction: previewBaseImport is a pure read.
      return jsonResponse({
        ok: true,
        changed: false,
        preview: {
          rawPath: preview.rawPath,
          resolvedPath: preview.resolvedPath,
          serialized: preview.serialized,
          serializedBytes: utf8Bytes(preview.serialized!),
          bodyBytes: utf8Bytes(preview.body!),
          suggestedTitle: preview.suggestedTitle,
          effectiveTitle: preview.effectiveTitle,
          previewSha256: preview.previewSha256,
        },
      }, 200, req, ctx.config);
    }
    const revision = revisionOf(body);
    if (!revision) return fail(ctx, "stale_revision", 409, "revision required");
    // The preview hash is REQUIRED — a confirm that does not name exactly what
    // was previewed (serialized text, title included) cannot be checked against
    // it and is refused without writing.
    const previewSha256 = body.previewSha256;
    if (typeof previewSha256 !== "string" || !/^[0-9a-f]{64}$/.test(previewSha256)) {
      return fail(ctx, "import_preview_required", 400,
        "confirm requires the previewSha256 returned by a preview of the same title");
    }
    if (previewSha256 !== preview.previewSha256) {
      // The file or the selected title moved between preview and confirm. Refuse
      // rather than import a serialization nobody previewed.
      return fail(ctx, "import_body_changed", 409,
        "the preview no longer matches; preview it again", {
          resolvedPath: preview.resolvedPath,
        });
    }
    return settle(ctx, importBaseVariant(
      { title: typeof body.title === "string" ? body.title : undefined, previewSha256 },
      revision,
      paths(ctx),
    ));
  }

  return null;
}

/**
 * POST /api/codex-prompt/repair. The other prompt routes stay in codex-prompt-routes.ts.
 */
import { jsonResponse } from "../auth-cors";
import type { ManagementContext } from "./context";
import { adoptCapFailure, fail, paths, readBody, revisionOf, settle } from "./codex-prompt-routes";
import {
  adoptDeveloperInstructions,
  composeProjection,
  previewAdopt,
  previewSalvage,
  readPromptLayers,
  recoverPromptJournal,
  salvageProjection,
  writeCustomLayers,
} from "../../codex/prompt-layers";

export async function handleCodexPromptRepairRoute(ctx: ManagementContext): Promise<Response | null> {
  const { req, url } = ctx;
  if (url.pathname === "/api/codex-prompt/repair" && req.method === "POST") {
    const body = await readBody(ctx);
    if (!body) return fail(ctx, "invalid_body", 400, "expected a JSON object");
    const snapshot = readPromptLayers(paths(ctx));
    const drift = snapshot.drift;
    if (!snapshot.readable) {
      return fail(ctx, "config_unreadable", 409, "the configuration file exists but could not be read", {
        path: snapshot.configPath,
      });
    }
    if (drift === null) return fail(ctx, "nothing_to_repair", 409, "no drift is present");

    const confirm = body.confirm === true;
    const revision = revisionOf(body);

    if (drift === "projection-stale") {
      if (!confirm) {
        return jsonResponse({
          ok: true,
          changed: false,
          preview: { drift, projection: composeProjection(snapshot.custom) },
        }, 200, req, ctx.config);
      }
      if (!revision) return fail(ctx, "stale_revision", 409, "revision required");
      return settle(ctx, writeCustomLayers(snapshot.custom, revision, paths(ctx)));
    }

    if (drift === "store-missing") {
      const preview = previewSalvage(paths(ctx));
      if (preview.reason !== "ok") {
        return fail(ctx, "nothing_to_repair", 409, "no live projection to salvage");
      }
      if (!confirm) {
        // backupDir, not a filename: a read-only preview must not reserve one.
        return jsonResponse({
          ok: true,
          changed: false,
          preview: {
            drift,
            body: preview.body,
            backupDir: preview.backupDir,
            unrecoverable: preview.unrecoverable,
          },
        }, 200, req, ctx.config);
      }
      if (!revision) return fail(ctx, "stale_revision", 409, "revision required");
      // Pre-check the revision against the snapshot we just read.
      // `salvageProjection` writes its durable backup BEFORE entering the
      // transaction that validates the revision (prompt-layers.ts:942-955), so a
      // stale tab would otherwise leave an orphan .salvage-*.txt behind on a
      // request that changes nothing. This closes the ordinary path; the narrow
      // race between this check and WP1's own is documented in devlog 021 §8.1
      // and is deliberately NOT fixed by reaching into WP1's write path.
      if (revision !== snapshot.revision) {
        return fail(ctx, "stale_revision", 409, "the configuration moved since it was read");
      }
      return settle(ctx, salvageProjection(revision, paths(ctx)));
    }

    if (drift === "owned-malformed") {
      const mode = body.mode;
      // Whitelist, not a single-value denial: an arbitrary or missing mode used to
      // fall through to adopt, so a client that sent `mode: "reset"` mutated the
      // file through a verb the contract never offered.
      if (mode !== undefined && mode !== "adopt" && mode !== "replace") {
        return fail(ctx, "invalid_body", 400, "mode must be \"adopt\" or \"replace\"", { drift });
      }
      if (mode === "replace") {
        // No WP1 export performs this. Writing one here would put a second write
        // path beside the journal transaction, in the one place in this unit where
        // a bug destroys a user's configuration.
        return fail(ctx, "repair_unsupported", 409,
          "replacing a reshaped developer_instructions is not supported from this route; edit the line by hand or adopt it", {
            drift, path: snapshot.configPath,
          });
      }
      const preview = previewAdopt(paths(ctx));
      if (preview.reason === "unsupported_form") {
        return fail(ctx, "adopt_unsupported_form", 409, preview.detail, {
          drift, path: preview.path, line: preview.line, rawLine: preview.rawLine,
        });
      }
      if (preview.reason !== "ok") {
        return fail(ctx, "nothing_to_repair", 409, "nothing to adopt", { drift });
      }
      if (!confirm) {
        return jsonResponse({
          ok: true,
          changed: false,
          preview: { drift, rawLine: preview.rawLine, decodedBody: preview.decodedBody, line: preview.line },
        }, 200, req, ctx.config);
      }
      if (!revision) return fail(ctx, "stale_revision", 409, "revision required");
      // Same import, same caps. This branch reaches adoptDeveloperInstructions
      // exactly as /adopt does, so skipping the size policy here would mean the
      // policy is bypassable by choosing the other endpoint. Proven by driving
      // the "BOTH import paths" test red with this call deleted.
      const capFailure = adoptCapFailure(ctx, preview.decodedBody ?? "");
      if (capFailure) return capFailure;
      return settle(ctx, adoptDeveloperInstructions(revision, paths(ctx)));
    }

    if (drift === "journal-present") {
      // Recovery as its own locked operation — never a disguised layers write.
      // The GUI used to replay recovery through a byte-identical custom PUT,
      // which projected custom=[] over a config still carrying instructions
      // whenever the store file was missing.
      if (!confirm) {
        return jsonResponse({
          ok: true,
          changed: false,
          preview: { drift, storePath: snapshot.storePath },
        }, 200, req, ctx.config);
      }
      if (!revision) return fail(ctx, "stale_revision", 409, "revision required");
      if (revision !== snapshot.revision) {
        return fail(ctx, "stale_revision", 409, "the configuration moved since it was read");
      }
      return settle(ctx, recoverPromptJournal(paths(ctx)));
    }

    // A drift kind this build does not repair: name it rather than guess.
    return fail(ctx, "repair_unsupported", 409,
      "this drift has no repair on this route", {
        drift, storePath: snapshot.storePath,
      });
  }

  return null;
}

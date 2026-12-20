/**
 * POST /api/oauth/accounts/import. The other account routes stay in oauth-account-routes.ts.
 */
import { ACCOUNT_IMPORT_DEADLINE_MS, ACCOUNT_IMPORT_MAX_REQUEST_BYTES } from "../../oauth/account-import";
import { readBoundedJsonRequestBody } from "../request-decompress";
import { ANTIGRAVITY_RISK_PROVIDER, ANTIGRAVITY_RISK_REFUSAL_CODE, hasAntigravityRiskAcknowledgement } from "../../oauth/antigravity-risk";
import { reconcileLiveStateStores } from "../../lib/state-store-registrations";
import { jsonResponse } from "../auth-cors";
import { isPlainRecord } from "./shared";
import type { ManagementContext } from "./context";
import { clearQuotaCachesAfterAccountMutation } from "./oauth-account-routes";

// ACCOUNT_IMPORT_DEADLINE_MS is the shared CLI/server import window. Individual
// provider requests keep their own shorter timeouts; this is only the server-side
// backstop for the admitted batch. A disconnected request aborts immediately
// through req.signal below.

export async function handleOauthAccountsImportRoute(ctx: ManagementContext): Promise<Response | null> {
  const { req, url } = ctx;
  if (url.pathname === "/api/oauth/accounts/import" && req.method === "POST") {
    const controller = new AbortController();
    const abortRequest = () => controller.abort();
    if (req.signal.aborted) abortRequest();
    else req.signal.addEventListener("abort", abortRequest, { once: true });
    const deadline = setTimeout(abortRequest, ACCOUNT_IMPORT_DEADLINE_MS);
    try {
      let rawBody: unknown;
      try {
        rawBody = await readBoundedJsonRequestBody(
          req,
          ACCOUNT_IMPORT_MAX_REQUEST_BYTES,
          undefined,
          { signal: controller.signal },
        );
      } catch {
        if (controller.signal.aborted) return jsonResponse({ code: "import_cancelled" }, 408);
        return jsonResponse({ code: "invalid_document" }, 400);
      }
      if (!isPlainRecord(rawBody)) return jsonResponse({ code: "invalid_document" }, 400);
      const provider = typeof rawBody.provider === "string" ? rawBody.provider : "";
      const format = typeof rawBody.format === "string" ? rawBody.format : "";
      // An imported Antigravity credential carries the same account risk as a fresh login. Import
      // admits only the exact provider id, so the gate matches it exactly too; other spellings
      // keep their unsupported_provider answer.
      if (provider === ANTIGRAVITY_RISK_PROVIDER && !hasAntigravityRiskAcknowledgement(rawBody)) {
        return jsonResponse({ code: ANTIGRAVITY_RISK_REFUSAL_CODE }, 403);
      }
      const { importAccounts } = await import("../../oauth/account-import");
      const imported = await importAccounts({
        provider,
        format,
        document: rawBody.document,
        signal: controller.signal,
      });
      const changed = imported.ok
        ? imported.result.importedCount > 0 || imported.result.updatedCount > 0
        : imported.changed === true;
      if (changed) {
        reconcileLiveStateStores();
        const { clearModelCache } = await import("../../codex/model-cache");
        const { clearGatherRoutedModelsInflight } = await import("../../codex/catalog");
        clearModelCache(provider);
        clearGatherRoutedModelsInflight();
        clearQuotaCachesAfterAccountMutation(provider, true);
      }
      if (!imported.ok) return jsonResponse({ code: imported.code }, imported.status);
      return jsonResponse(imported.result);
    } finally {
      clearTimeout(deadline);
      req.signal.removeEventListener("abort", abortRequest);
    }
  }

  return null;
}

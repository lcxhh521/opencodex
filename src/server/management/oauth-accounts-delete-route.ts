/**
 * DELETE /api/oauth/accounts. The other account routes stay in oauth-account-routes.ts.
 */
import { isAnthropicOAuthInstance } from "../../providers/anthropic-instance";
import { clearLoginState, isPublicOAuthProvider } from "../../oauth";
import { oauthCredentialSiblingsOf, oauthCredentialSlot } from "../../oauth/credential-siblings";
import { reconcileLiveStateStores } from "../../lib/state-store-registrations";
import { jsonResponse } from "../auth-cors";
import type { ManagementContext } from "./context";
import {
  clearDevinCloudDirectCaches,
  clearQuotaCachesAfterAccountMutation,
  isDevinCloudDirectProvider,
} from "./oauth-account-routes";

export async function handleOauthAccountsDeleteRoute(ctx: ManagementContext): Promise<Response | null> {
  const { req, url } = ctx;
  if (url.pathname === "/api/oauth/accounts" && req.method === "DELETE") {
    const provider = oauthCredentialSlot((url.searchParams.get("provider") ?? "").trim().toLowerCase());
    const id = url.searchParams.get("id") ?? "";
    if (!isPublicOAuthProvider(provider)) return jsonResponse({ error: "unknown oauth provider" }, 400);
    if (!id) return jsonResponse({ error: "missing id" }, 400);
    const retryReset = url.searchParams.get("retryAffinityReset");
    if (retryReset !== null && retryReset !== "true" && retryReset !== "false") {
      return jsonResponse({ error: "retryAffinityReset must be true or false" }, 400);
    }
    if (retryReset === "true" && !isAnthropicOAuthInstance(provider)) {
      return jsonResponse({ error: "session-affinity reset is only supported for Anthropic OAuth instances" }, 400);
    }
    const { removeAccount, getAccountSet } = await import("../../oauth/store");
    if (!(await removeAccount(provider, id))) return jsonResponse({ error: "account not found" }, 404);
    reconcileLiveStateStores();
    let affinityReset: Promise<boolean> | undefined;
    if (isAnthropicOAuthInstance(provider)) {
      const { anthropicRoutingFor } = await import("../../oauth/anthropic-routing");
      const routing = anthropicRoutingFor(provider);
      routing.clearAnthropicAccountCooldown(id);
      routing.clearAnthropicSessionAffinityForAccount(id);
      affinityReset = retryReset === "true" ? routing.resetAnthropicSessionAffinityConfirmed()
        : routing.flushAnthropicManualSelectionReset();
    }
    if (!getAccountSet(provider)) clearLoginState(provider);
    const { clearModelCache } = await import("../../codex/model-cache");
    const { clearGatherRoutedModelsInflight } = await import("../../codex/catalog");
    clearModelCache(provider);
    for (const row of oauthCredentialSiblingsOf(provider)) clearModelCache(row);
    clearGatherRoutedModelsInflight();
    clearQuotaCachesAfterAccountMutation(provider, true);
    // Same reasoning as logout. Removing the last account for a provider used to
    // leave the JWT and catalog in memory, because only the logout route cleared
    // them.
    if (isDevinCloudDirectProvider(provider)) await clearDevinCloudDirectCaches();
    if (affinityReset && !await affinityReset) {
      return jsonResponse({ code: "affinity_reset_not_persisted", provider, accountId: id,
        deletionCommitted: true, retryable: true }, 503);
    }
    return jsonResponse({ ok: true, ...(retryReset === "true" ? { affinityResetConfirmed: true } : {}) });
  }

  return null;
}

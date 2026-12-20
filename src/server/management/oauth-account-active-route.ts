/**
 * PUT /api/oauth/accounts/active. The account route handler decides when to call this.
 */
import { clearGatherRoutedModelsInflight } from "../../codex/catalog";
import { clearModelCache } from "../../codex/model-cache";
import { configuredAnthropicInstance, isAnthropicOAuthInstance } from "../../providers/anthropic-instance";
import { isPublicOAuthProvider } from "../../oauth";
import { jsonResponse } from "../auth-cors";
import { readManagementJsonBodyOr } from "./body";
import type { ManagementContext } from "./context";
import { oauthCredentialSiblingsOf, oauthCredentialSlot } from "../../oauth/credential-siblings";
import { clearQuotaCachesAfterAccountMutation } from "./oauth-account-routes";

export async function handleOauthAccountActiveRoute(ctx: ManagementContext): Promise<Response> {
  const { req, config } = ctx;
    const body = await readManagementJsonBodyOr(req, {}) as { provider?: string; accountId?: string };
    const provider = oauthCredentialSlot((body.provider ?? "").trim().toLowerCase());
    if (!isPublicOAuthProvider(provider)) return jsonResponse({ error: "unknown oauth provider" }, 400);
    if (provider === "anthropic2" && !configuredAnthropicInstance(config, provider)) return jsonResponse({ error: "Anthropic pool instance is not configured" }, 409);
    if (!body.accountId) return jsonResponse({ error: "missing accountId" }, 400);
    const { getAccountCredentialWithStatus, setActiveAccount } = await import("../../oauth/store");
    const current = getAccountCredentialWithStatus(provider, body.accountId);
    if (!current) return jsonResponse({ error: "account not found" }, 404);
    if (current.paused) return jsonResponse({ error: "account is paused" }, 409);
    if (!(await setActiveAccount(provider, body.accountId))) {
      const latest = getAccountCredentialWithStatus(provider, body.accountId);
      if (!latest) return jsonResponse({ error: "account not found" }, 404);
      return jsonResponse({ error: latest.paused ? "account is paused" : "account selection changed" }, 409);
    }
    const { forgetGenericFailoverRoster, seedGenericPoolSelection } = await import("../../oauth/generic-account-failover");
    forgetGenericFailoverRoster(provider);
    // Seed the rotation cursor on the operator's pick, or a sticky round-robin ring hands the
    // very next dispatch back to whatever the pool had chosen. forgetGenericFailoverRoster
    // only drops the presence count; it has never touched the cursor. Same defect the Codex
    // side carries resetCodexRoutingForManualSelection for.
    seedGenericPoolSelection(provider, body.accountId);
    const anthropicRouting = isAnthropicOAuthInstance(provider)
      ? (await import("../../oauth/anthropic-routing")).anthropicRoutingFor(provider) : undefined;
    anthropicRouting?.resetAnthropicRoutingForManualSelection(body.accountId);
    const affinityReset = anthropicRouting?.flushAnthropicManualSelectionReset();
    const { clearModelCache } = await import("../../codex/model-cache");
    const { clearGatherRoutedModelsInflight } = await import("../../codex/catalog");
    clearModelCache(provider);
    // A shared-login row (kimi-responses) caches its roster under its own name.
    for (const row of oauthCredentialSiblingsOf(provider)) clearModelCache(row);
    clearGatherRoutedModelsInflight();
    clearQuotaCachesAfterAccountMutation(provider, false);
    if (affinityReset && !await affinityReset) {
      return jsonResponse({ error: "Account selection was saved, but its session-affinity reset was not persisted. Retry the selection.",
        code: "affinity_reset_not_persisted", provider, activeAccountId: body.accountId,
        selectionCommitted: true, retryable: true }, 503);
    }
    return jsonResponse({ ok: true, provider, activeAccountId: body.accountId });
}

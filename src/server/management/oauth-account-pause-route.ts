/**
 * Pause and resume one OAuth account.
 */
import { isAnthropicOAuthInstance } from "../../providers/anthropic-instance";
import { isPublicOAuthProvider } from "../../oauth";
import { oauthCredentialSiblingsOf, oauthCredentialSlot } from "../../oauth/credential-siblings";
import { jsonResponse } from "../auth-cors";
import { isPlainRecord } from "./shared";
import { genericOAuthProviderConfig } from "./oauth-account-routes";
import type { ManagementContext } from "./context";
import { readManagementJsonBodyOr } from "./body";
import { clearQuotaCachesAfterAccountMutation } from "./oauth-account-routes";

export async function handleOauthAccountPauseRoute(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config } = ctx;
    if (url.pathname === "/api/oauth/accounts/pause" && req.method === "PUT") {
      const body = await readManagementJsonBodyOr(req, {});
      if (!isPlainRecord(body)) return jsonResponse({ error: "body must be an object" }, 400);
      const provider = oauthCredentialSlot(typeof body.provider === "string" ? body.provider.trim().toLowerCase() : "");
      if (!isPublicOAuthProvider(provider)) return jsonResponse({ error: "unknown oauth provider" }, 400);
      if (typeof body.accountId !== "string" || body.accountId.length === 0) {
        return jsonResponse({ error: "missing accountId" }, 400);
      }
      if (typeof body.paused !== "boolean") return jsonResponse({ error: "paused must be a boolean" }, 400);
      if (body.retryAffinityReset !== undefined && typeof body.retryAffinityReset !== "boolean") {
        return jsonResponse({ error: "retryAffinityReset must be a boolean" }, 400);
      }
      if (body.ifHealthy !== undefined && typeof body.ifHealthy !== "boolean") {
        return jsonResponse({ error: "ifHealthy must be a boolean" }, 400);
      }
      if (body.ifHealthy === true && body.paused !== false) {
        return jsonResponse({ error: "ifHealthy applies only to a resume (paused: false)" }, 400);
      }

      const { isGenericFailoverProvider } = await import("../../oauth/generic-account-failover");
      const effectiveProvider = genericOAuthProviderConfig(provider, config);
      if (!effectiveProvider || !(isAnthropicOAuthInstance(provider) && effectiveProvider.authMode === "oauth"
        || isGenericFailoverProvider(provider, effectiveProvider))) {
        return jsonResponse({ error: "account pause is not supported for this OAuth provider" }, 400);
      }

      const { setAccountPaused } = await import("../../oauth/store");
      let resumeGuard: { generation: string; pauseRevision: string | undefined } | undefined;
      if (body.ifHealthy === true) {
        // Explicit resume gated on an account-bound health read (#8398); an unpaused account needs none.
        const { checkOAuthResumeHealth } = await import("../../oauth/account-resume-health");
        const verdict = await checkOAuthResumeHealth(provider, body.accountId);
        if (verdict && !verdict.ok) {
          return jsonResponse({ error: `account was not resumed: ${verdict.reason}`, code: "resume_refused", reason: verdict.reason,
            provider, accountId: body.accountId }, 409);
        }
        if (!verdict) {
          // Not paused when checked: write nothing, so a pause that lands meanwhile is never cleared unchecked.
          const { getAccountSet } = await import("../../oauth/store");
          const set = getAccountSet(provider);
          if (!set?.accounts.some(account => account.id === body.accountId)) return jsonResponse({ error: "account not found" }, 404);
          return jsonResponse({ ok: true, provider, accountId: body.accountId, paused: false, unchanged: true,
            activeAccountId: set.activeAccountId, activeAccountChanged: false });
        }
        resumeGuard = { generation: verdict.generation, pauseRevision: verdict.pauseRevision };
      }
      const result = await setAccountPaused(provider, body.accountId, body.paused, undefined, resumeGuard);
      if (result.status === "not-found") return jsonResponse({ error: "account not found" }, 404);
      if (result.status === "changed") {
        return jsonResponse({ error: "account was not resumed: account_changed", code: "resume_refused", reason: "account_changed",
          provider, accountId: body.accountId }, 409);
      }

      const anthropicRouting = isAnthropicOAuthInstance(provider)
        ? (await import("../../oauth/anthropic-routing")).anthropicRoutingFor(provider) : undefined;
      let affinityReset: Promise<boolean> | undefined;
      // Explicit retries rebuild reset intent after a server restart lost the in-memory marker.
      if (anthropicRouting && result.activeAccountChanged) {
        anthropicRouting.resetAnthropicRoutingForManualSelection(result.activeAccountId);
        affinityReset = anthropicRouting.flushAnthropicManualSelectionReset();
      } else if (anthropicRouting && body.retryAffinityReset === true) {
        affinityReset = anthropicRouting.resetAnthropicSessionAffinityConfirmed();
      }
      if (result.activeAccountChanged) {
        if (!anthropicRouting) {
          const { seedGenericPoolSelection } = await import("../../oauth/generic-account-failover");
          seedGenericPoolSelection(provider, result.activeAccountId);
        }
        const { clearModelCache } = await import("../../codex/model-cache");
        const { clearGatherRoutedModelsInflight } = await import("../../codex/catalog");
        clearModelCache(provider);
        for (const row of oauthCredentialSiblingsOf(provider)) clearModelCache(row);
        clearGatherRoutedModelsInflight();
        clearQuotaCachesAfterAccountMutation(provider, false);
      }

      // Inactive pauses also publish invalidation before success; an unchanged retry drains it.
      affinityReset ??= anthropicRouting?.flushAnthropicAccountPause();
      if (affinityReset && !await affinityReset) {
        return jsonResponse({ error: "Account pause was saved, but its session-affinity reset was not persisted. Retry with the same pause state and retryAffinityReset: true.",
          code: "affinity_reset_not_persisted", provider, accountId: body.accountId, paused: body.paused,
          activeAccountId: result.activeAccountId, activeAccountChanged: result.activeAccountChanged,
          pauseCommitted: true, retryable: true }, 503);
      }
      return jsonResponse({
        ok: true,
        provider,
        accountId: body.accountId,
        paused: body.paused,
        activeAccountId: result.activeAccountId,
        activeAccountChanged: result.activeAccountChanged,
      });
    }
  return null;
}

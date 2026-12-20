/**
 * GET /api/oauth/accounts. Account mutations stay in oauth-account-routes.ts.
 */
import { runPassiveReadSync } from "../../lib/passive-read";
import { isAnthropicOAuthInstance, type AnthropicInstanceId } from "../../providers/anthropic-instance";
import { effectiveAnthropicAccountThresholdForInstance } from "../../oauth/anthropic-account-threshold";
import { normalizeAccountPriority } from "../../oauth/pool-kernel";
import { getLoginStatus, isPublicOAuthProvider } from "../../oauth";
import { oauthCredentialSlot } from "../../oauth/credential-siblings";
import { accountDisplayLabel, emailMaskingEnabled, maskedAccountLabel } from "../../lib/privacy";
import { fetchProviderAccountQuotas, providerOAuthAccountQuotaMode, readPassiveProviderAccountQuotas } from "../../providers/quota";
import { jsonResponse } from "../auth-cors";
import type { ManagementContext } from "./context";
import { genericOAuthProviderConfig } from "./oauth-account-routes";

export async function handleOauthAccountsGetRoute(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, principal } = ctx;
  if (url.pathname === "/api/oauth/accounts" && req.method === "GET") {
    const provider = oauthCredentialSlot((url.searchParams.get("provider") ?? "").trim().toLowerCase());
    if (!isPublicOAuthProvider(provider)) return jsonResponse({ error: "unknown oauth provider" }, 400);
    const showOrganizationName = principal === "gui-session" || principal === "admin-token";
    const quotaMode = providerOAuthAccountQuotaMode(provider);
    const quotaProvider = config.providers[provider];
    const { getAccountSet } = await import("../../oauth/store");
    const { isGenericFailoverProvider, kiroAutoSelection } = await import("../../oauth/generic-account-failover");
    const effectiveProvider = genericOAuthProviderConfig(provider, config);
    const supportsPause = effectiveProvider !== undefined
      && (isAnthropicOAuthInstance(provider) && effectiveProvider.authMode === "oauth"
        || isGenericFailoverProvider(provider, effectiveProvider));
    const {
      oauthAccountHealthFields,
      projectOAuthAccountHealth,
      projectStoredOAuthAccountHealth,
    } = await import("../../oauth/health");
    const projectAccounts = () => {
      const set = getAccountSet(provider);
      const maskEmails = emailMaskingEnabled(config);
      const current = getLoginStatus(provider, maskEmails);
      return {
        ...(provider === "anthropic2" ? { provider } : {}), activeAccountId: current.activeAccountId ?? null,
        accounts: (current.accounts ?? []).map(({ organizationName, ...summary }) => {
          const full = set?.accounts.find(account => account.id === summary.id);
          const health = full
            ? projectStoredOAuthAccountHealth(provider, full)
            : projectOAuthAccountHealth({
              needsReauth: summary.needsReauth === true,
              reauthReason: summary.needsReauth === true ? "refresh_failed" : undefined,
            });
          const maskedLabel = maskedAccountLabel(full?.credential.email);
          // `maskedLabel` stays masked for tray surfaces; `accountLabel` follows privacy.maskEmails.
          const accountLabel = accountDisplayLabel(full?.credential.email, maskEmails);
          return { ...summary, ...(maskedLabel ? { maskedLabel } : {}), ...(accountLabel ? { accountLabel } : {}),
            ...(showOrganizationName && organizationName ? { organizationName } : {}),
            ...oauthAccountHealthFields(provider, summary.id, health), quotaMode,
            ...(supportsPause ? { paused: full?.paused === true, ...(full?.pauseDetails ? { pauseDetails: full.pauseDetails,
              ...(full.pauseEvidence ? { pauseEvidence: full.pauseEvidence } : {}) } : {}) } : {}),
            ...(isAnthropicOAuthInstance(provider) && supportsPause ? { autoSwitchThresholdOverride: full?.autoSwitchThresholdOverride ?? null,
              effectiveAutoSwitchThreshold: effectiveAnthropicAccountThresholdForInstance(provider as AnthropicInstanceId, config, full),
              autoSwitchThreshold: effectiveAnthropicAccountThresholdForInstance(provider as AnthropicInstanceId, config),
              priority: normalizeAccountPriority(full?.priority) } : {}),
            ...(provider === "kiro" && full ? kiroAutoSelection(full) : {}) };
        }),
      };
    };
    // Per-account rate limits: Anthropic reports usage per credential, so every logged-in
    // account can show its own 5h/weekly bars (not just the active one). Opt-in via ?quota=1
    // so the plain account list stays a cheap local read; ?refresh=1 bypasses the TTL.
    const wantQuota = url.searchParams.get("quota") === "1" && quotaMode === "probe";
    // Meta publishes no quota endpoint: its usage is observed in-band on streaming turns
    // and read back from the cache here. `?refresh=1` is accepted and ignored on this
    // path rather than rejected -- the GUI sends it for every provider on a manual
    // refresh, and a 400 would report an error for what is simply a no-op.
    const passiveQuota = url.searchParams.get("quota") === "1" && quotaMode === "passive";
    if (!wantQuota && !passiveQuota) {
      // The Antigravity CLI probe resolves its target through this GET before posting the probe.
      const projected = provider === "google-antigravity" ? runPassiveReadSync(projectAccounts) : projectAccounts();
      return jsonResponse(projected);
    }
    const forceRefresh = url.searchParams.get("refresh") === "1";
    // Probing may refresh the active credential and mark needsReauth — project health
    // from the post-probe store so the response is not stale.
    const rows = passiveQuota
      ? readPassiveProviderAccountQuotas(provider)
      : await fetchProviderAccountQuotas(provider, forceRefresh, quotaProvider, config);
    const byId = new Map(rows.map(row => [row.accountId, row]));
    const projected = projectAccounts();
    return jsonResponse({
      ...(provider === "anthropic2" ? { provider } : {}), activeAccountId: projected.activeAccountId,
      accounts: projected.accounts.map(account => {
        const row = byId.get(account.id);
        // #8397: a passive provider with no observation for this account yet says so.
        if (!row) return passiveQuota ? { ...account, quotaUnknownReason: "passive_not_observed" } : account;
        if (config.providers[provider] !== quotaProvider || row.isCurrent?.() === false) {
          return { ...account, quota: null, quotaUnavailable: true };
        }
        return {
          ...account,
          quota: row.quota,
          ...(quotaMode === "probe" ? { quotaUnavailable: row.unavailable === true,
            ...(row.unavailable && row.quotaFailure && row.quotaFailureIsCurrent?.() === true ? { quotaFailure: row.quotaFailure } : {}),
          } : {}),
        };
      }),
    });
  }
  return null;
}

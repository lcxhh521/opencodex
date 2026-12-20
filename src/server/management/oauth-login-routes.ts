/**
 * OAuth login, manual code, cancel, status, and logout.
 */
import { handleOauthLoginStartRoute } from "./oauth-login-start-route";
import { reconcileLiveConfigFromDisk } from "../../config";
import { clearLoginState, getLoginStatus, isCodeLoginFlow, isPublicOAuthProvider, loginFlowAccountId, submitLoginCode, submitManualLoginCode, waitForLoginSettled } from "../../oauth";
import { removeCredential } from "../../oauth/store";
import { oauthCredentialSiblingsOf, oauthCredentialSlot } from "../../oauth/credential-siblings";
import { cancelKiroDeviceLogin, kiroDeviceConfigBaseline, statusKiroDeviceLogin } from "../../oauth/kiro-device-login";
import { emailMaskingEnabled } from "../../lib/privacy";
import { reconcileLiveStateStores } from "../../lib/state-store-registrations";
import { jsonResponse } from "../auth-cors";
import { readManagementJsonBodyOr } from "./body";
import type { ManagementContext } from "./context";
import { clearDevinCloudDirectCaches, clearQuotaCachesAfterAccountMutation, isDevinCloudDirectProvider, metaMuseConsentRequired } from "./oauth-account-routes";

export async function handleOauthLoginRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, principal } = ctx;
  // OAuth login starts the flow and returns the auth URL. The provider loopback callback
  // captures the redirect in this process. The GUI opens the URL and polls /api/oauth/status.
  if (url.pathname === "/api/oauth/login" && req.method === "POST") {
    return handleOauthLoginStartRoute(ctx);
  }
  if (url.pathname === "/api/oauth/login/cancel" && req.method === "POST") {
    const body = await readManagementJsonBodyOr(req, {}) as { provider?: string; flowId?: unknown };
    const provider = (body.provider ?? "").trim().toLowerCase();
    if (!isPublicOAuthProvider(provider)) return jsonResponse({ error: "unknown oauth provider" }, 400);
    if (provider === "kiro" && body.flowId !== undefined) {
      if (typeof body.flowId !== "string") return jsonResponse({ error: "unknown login flow" }, 404);
      const result = cancelKiroDeviceLogin(body.flowId, principal ?? "admin-token");
      return result ? jsonResponse(result) : jsonResponse({ error: "unknown login flow" }, 404);
    }
    if ((provider === "m365-copilot" || (provider === "xai" && body.flowId !== undefined))
      && (typeof body.flowId !== "string" || !body.flowId.trim() || body.flowId.length > 128)) return jsonResponse({ error: "unknown login flow" }, 404);
    const { cancelLoginFlow } = await import("../../oauth");
    // Without a flow id this cancels the provider's newest in-flight login, which is what the
    // single-user GUI has always meant by "Cancel". A host running concurrent code logins for
    // several users passes the flowId it was given at /api/oauth/login.
    const cancelled = cancelLoginFlow(provider, typeof body.flowId === "string" ? body.flowId : undefined,
      { dismissSettledFailure: true });
    return jsonResponse({ ok: true, cancelled });
  }

  // Manual fallback when the browser cannot reach the loopback callback.
  // A code-display flow answers with the token-exchange outcome, not only acceptance.
  if (url.pathname === "/api/oauth/login/code" && req.method === "POST") {
    const body = await readManagementJsonBodyOr(req, {}) as { provider?: string; input?: string; code?: string; flowId?: unknown };
    const provider = (body.provider ?? "").trim().toLowerCase();
    if (!isPublicOAuthProvider(provider)) return jsonResponse({ error: "unknown oauth provider" }, 400);
    const consentRequired = metaMuseConsentRequired(provider, ctx);
    if (consentRequired) return consentRequired;
    if (provider === "m365-copilot") return jsonResponse({ ok: false, error: "no_pending_login" }, 409);
    const flowId = typeof body.flowId === "string" ? body.flowId : undefined;
    const maskEmails = emailMaskingEnabled(config);
    // Only a code flow of THIS provider gets the outcome-waiting contract; that flow is single-use,
    // so at most one request ever waits on it. A flow id naming anything else (a callback flow,
    // another provider's flow, nothing) has no code login to complete.
    const codeFlow = isCodeLoginFlow(provider, flowId);
    if (flowId !== undefined && !codeFlow) return jsonResponse({ ok: false, error: "no_pending_login" }, 409);
    const input = typeof body.input === "string" ? body.input : typeof body.code === "string" ? body.code : "";
    // Authorization responses are measured in hundreds of bytes; never accept the
    // generic management-body allowance here.
    if (input.length > 4096) {
      return codeFlow
        ? jsonResponse({ ok: false, error: "malformed_input" }, 400)
        : jsonResponse({ error: "input too long" }, 400);
    }
    if (!codeFlow) {
      const result = submitManualLoginCode(provider, input);
      if (!result.ok) return jsonResponse({ error: result.error }, 409);
      return jsonResponse({ ok: true });
    }
    const submitted = submitLoginCode(provider, input, flowId);
    // Rejected before any token request: the flow stays alive so the user can paste again.
    if (!submitted.ok) {
      return jsonResponse({ ok: false, error: submitted.code }, submitted.code === "no_pending_login" ? 409 : 400);
    }
    // The exchange itself times out at 30s inside the provider client; this only has to
    // outlast it so a hung socket surfaces as an answer rather than as a hung request.
    // Pinned to the flow this paste actually landed in: with several code logins in flight for
    // one provider, "the newest flow" by the time this resolves may be somebody else's.
    const settled = await waitForLoginSettled(provider, 60_000, submitted.flowId);
    const status = getLoginStatus(provider, maskEmails, submitted.flowId);
    if (!settled) return jsonResponse({ ok: false, error: "provider_unreachable" }, 400);
    if (status.error) {
      const failure = status.errorCode ?? "invalid_or_expired_code";
      return jsonResponse({ ok: false, error: failure }, failure === "no_pending_login" ? 409 : 400);
    }
    // A flow dropped while waiting (logout, clear) never completed, whatever the store now holds.
    if (status.status !== "complete") return jsonResponse({ ok: false, error: "no_pending_login" }, 409);
    // The account THIS flow wrote, which need not be the active one (reauth of an inactive account,
    // or a concurrent login that finished later).
    const savedId = loginFlowAccountId(provider, submitted.flowId);
    const account = savedId === undefined ? undefined : status.accounts?.find(entry => entry.id === savedId);
    return jsonResponse({ ok: true, ...(account ? { account: { id: account.id, email: account.email } } : {}) });
  }

  if (url.pathname === "/api/oauth/status" && req.method === "GET") {
    const provider = oauthCredentialSlot((url.searchParams.get("provider") ?? "").trim().toLowerCase());
    if (!isPublicOAuthProvider(provider)) return jsonResponse({ error: "unknown oauth provider" }, 400);
    if (provider === "kiro" && url.searchParams.has("flowId")) {
      const flowId = url.searchParams.get("flowId") ?? "";
      const baseline = kiroDeviceConfigBaseline(flowId, principal ?? "admin-token");
      const status = await statusKiroDeviceLogin(flowId, principal ?? "admin-token");
      if (!status) return jsonResponse({ error: "unknown login flow" }, 404);
      if (status.state === "done") {
        reconcileLiveConfigFromDisk(config, baseline ?? structuredClone(config));
        reconcileLiveStateStores();
      }
      return jsonResponse(status);
    }
    // Resolved here, at the request boundary that already holds the config, and passed down.
    // getLoginStatus stays free of config I/O. This route does not re-mask afterwards: it
    // consumes the already-projected status rather than redacting a second time.
    const flowId = url.searchParams.get("flowId") ?? undefined;
    if (provider === "m365-copilot") {
      const maskEmails = emailMaskingEnabled(config);
      if (flowId === undefined && url.searchParams.get("summary") === "1") {
        return jsonResponse(getLoginStatus(provider, maskEmails, ""));
      }
      if (!flowId || flowId.length > 128) return jsonResponse({ error: "unknown login flow" }, 404);
      const status = getLoginStatus(provider, maskEmails, flowId);
      return status.flowId === flowId ? jsonResponse(status) : jsonResponse({ error: "unknown login flow" }, 404);
    }
    const status = getLoginStatus(provider, emailMaskingEnabled(config), provider === "xai" ? flowId : undefined);
    return jsonResponse(status);
  }

  if (url.pathname === "/api/oauth/logout" && req.method === "POST") {
    // A sibling row (kimi-responses) has no login of its own: logging out of it removes the
    // active account of the shared slot, exactly as the neighbouring account routes map it.
    const provider = oauthCredentialSlot((url.searchParams.get("provider") ?? "").trim().toLowerCase());
    if (!isPublicOAuthProvider(provider)) return jsonResponse({ error: "unknown oauth provider" }, 400);
    await removeCredential(provider);
    reconcileLiveStateStores();
    clearLoginState(provider);
    const { clearModelCache } = await import("../../codex/model-cache");
    const { clearGatherRoutedModelsInflight } = await import("../../codex/catalog");
    clearModelCache(provider);
    for (const row of oauthCredentialSiblingsOf(provider)) clearModelCache(row);
    clearGatherRoutedModelsInflight();
    // Drop cached/last-good quota rows tied to the removed credential.
    clearQuotaCachesAfterAccountMutation(provider, true);
    // The cached user_jwt's payload contains the api_key, and the catalog is
    // keyed by that key. Without this they outlive the credential in process
    // memory until the JWT's own ~24 minute expiry. `devin-cli` is a deprecated
    // alias whose unmigrated rows share the one cache, so gating on `devin`
    // alone left a CLI-imported key's JWT resident after its own logout.
    if (isDevinCloudDirectProvider(provider)) await clearDevinCloudDirectCaches();
    return jsonResponse({ success: true });
  }

  return null;
}

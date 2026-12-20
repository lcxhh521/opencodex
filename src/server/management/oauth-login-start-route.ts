/**
 * POST /api/oauth/login. Cancel, code, status, and logout stay in oauth-login-routes.ts.
 */
import { randomUUID } from "node:crypto";
import { readConfigDiagnostics, reconcileLiveConfigFromDisk } from "../../config";
import { isPublicOAuthProvider, publicOAuthAuthenticationErrorMessage, startLoginFlow, supportsCodeLoginMode, supportsDeviceLoginMode } from "../../oauth";
import { OAuthMutationBusyError } from "../../oauth/store";
import { isOAuthCredentialSiblingOf } from "../../oauth/credential-siblings";
import { antigravityRiskRefusalBody, hasAntigravityRiskAcknowledgement, requiresAntigravityRiskAcknowledgement } from "../../oauth/antigravity-risk";
import { kiroDeviceConfigBaseline, selectKiroDeviceProfile, startKiroDeviceLogin, type KiroDeviceMethod } from "../../oauth/kiro-device-login";
import { parseKiroIamOptions } from "../../oauth/kiro-iam-identity-center";
import { reconcileLiveStateStores } from "../../lib/state-store-registrations";
import { jsonResponse } from "../auth-cors";
import { readManagementJsonBodyOr } from "./body";
import { codexAccountNamespaceProviderCollisionError } from "../../codex/account-namespace-match";
import type { ManagementContext } from "./context";
import { metaMuseConsentRequired } from "./oauth-account-routes";

export async function handleOauthLoginStartRoute(ctx: ManagementContext): Promise<Response> {
  const { req, config, principal } = ctx;
    const body = await readManagementJsonBodyOr(req, {}) as { provider?: string; row?: unknown; addAccount?: boolean; accountId?: string; reauth?: boolean; openBrowser?: unknown; method?: unknown; mode?: unknown; device?: unknown; startUrl?: unknown; region?: unknown; flowId?: unknown; profileArn?: unknown };
    const provider = (body.provider ?? "").trim().toLowerCase();
    if (!isPublicOAuthProvider(provider)) return jsonResponse({ error: "unknown oauth provider" }, 400);
    // `row`: the sibling provider row this login publishes (Kimi (Responses) through the Kimi login).
    if (body.row !== undefined && (typeof body.row !== "string" || !isOAuthCredentialSiblingOf(body.row, provider))) {
      return jsonResponse({ error: "row must be a provider that shares this login" }, 400);
    }
    // Antigravity sign-in can get the Google account disabled. Every client asks first; this is
    // the check none of them can skip, and it runs before any flow state is created.
    if (requiresAntigravityRiskAcknowledgement(provider) && !hasAntigravityRiskAcknowledgement(body)) {
      return jsonResponse(antigravityRiskRefusalBody(), 403);
    }
    if (provider === "m365-copilot") {
      const { shouldOpenBrowserForLogin } = await import("../../oauth/open-browser-choice");
      if (!shouldOpenBrowserForLogin(body.openBrowser, config)) {
        return jsonResponse({ error: "Microsoft 365 Copilot sign-in requires an isolated window in a supported local browser." }, 400);
      }
    }
    // Omitted mode is the localhost-callback flow this route has always run.
    if (body.mode !== undefined && body.mode !== "callback" && body.mode !== "code") {
      return jsonResponse({ error: "mode must be \"callback\" or \"code\"" }, 400);
    }
    const codeMode = body.mode === "code";
    if (codeMode && !supportsCodeLoginMode(provider)) {
      return jsonResponse({ error: "code_mode_unsupported" }, 400);
    }
    // `device: true` picks the provider's device grant over its browser callback (xAI).
    if (body.device !== undefined && body.device !== true) return jsonResponse({ error: "device must be true" }, 400);
    const device = body.device === true;
    if (device && (codeMode || !supportsDeviceLoginMode(provider))) {
      return jsonResponse({ error: "device_login_unsupported" }, 400);
    }
    // Muse may import a local Keychain credential or start a device grant; add-account
    // and reauth skip the import. All management login paths require the dashboard
    // principal before credential acquisition. A raw token proves administration,
    // not acknowledgement; caller-supplied headers are not consent evidence.
    const consentRequired = metaMuseConsentRequired(provider, ctx);
    if (consentRequired) return consentRequired;
    const namespaceCollision = codexAccountNamespaceProviderCollisionError(config.codexAccountNamespaces, provider);
    if (namespaceCollision) return jsonResponse({ error: namespaceCollision }, 409);
    const accountId = body.accountId?.trim();
    const reauth = body.reauth === true || Boolean(accountId);
    if (provider === "kiro") {
      if (reauth && !accountId) return jsonResponse({ error: "Kiro reauth requires an accountId" }, 400);
      if (body.flowId !== undefined) {
        if (reauth || body.method !== undefined || typeof body.flowId !== "string" || body.flowId.length > 128
          || typeof body.profileArn !== "string" || body.profileArn.length > 256) return jsonResponse({ error: "invalid Kiro profile selection" }, 400);
        const owner = principal ?? "admin-token";
        const baseline = kiroDeviceConfigBaseline(body.flowId, owner);
        const status = await selectKiroDeviceProfile(body.flowId, owner, body.profileArn);
        if (!status) return jsonResponse({ error: "unknown Kiro profile selection" }, 404);
        if (status.state === "done") {
          reconcileLiveConfigFromDisk(config, baseline ?? structuredClone(config));
          reconcileLiveStateStores();
        }
        return jsonResponse(status);
      }
      if (body.method !== undefined) {
        if (body.method !== "builder-id" && body.method !== "google" && body.method !== "github" && body.method !== "iam-identity-center") {
          return jsonResponse({ error: "invalid Kiro device method" }, 400);
        }
        if (reauth) return jsonResponse({ error: "native_login_is_add_only" }, 400);
        const iam = body.method === "iam-identity-center" ? parseKiroIamOptions(body) : undefined;
        if (body.method === "iam-identity-center" && !iam) return jsonResponse({ error: "invalid Kiro IAM portal or region" }, 400);
        try {
          return jsonResponse(await startKiroDeviceLogin(body.method as KiroDeviceMethod, principal ?? "admin-token", readConfigDiagnostics().config, iam));
        } catch {
          return jsonResponse({ error: "Kiro device login could not start" }, 409);
        }
      }
    }
    try {
      if (accountId) {
        const { getAccountSet } = await import("../../oauth/store");
        const set = getAccountSet(provider);
        if (!set?.accounts.some(a => a.id === accountId)) {
          return jsonResponse({ error: "Unknown account for reauth" }, 404);
        }
      }
      // Use persisted state, not the live object, as the merge base: another management
      // request may already have mutated live config and yielded before its save.
      const persistedBaseline = readConfigDiagnostics().config;
      // addAccount / reauth forces a fresh browser identity (skips local-CLI token import).
      // The xAI device caller also needs its own flow identity for polling.
      const flowId = codeMode || provider === "m365-copilot" || (provider === "xai" && device) ? randomUUID() : undefined;
      const { url: authUrl, instructions, deviceCode, expiresAt } = await startLoginFlow(provider, {
        forceLogin: body.addAccount === true || reauth,
        ...(accountId ? { reauthAccountId: accountId } : {}),
        ...(codeMode ? { codeMode: true } : {}),
        ...(device ? { flow: "device" as const } : {}),
        ...(typeof body.row === "string" ? { publishRow: body.row } : {}),
      }, {
        ...(flowId ? { flowId } : {}),
        // startLoginFlow returns the authorization URL before background persistence completes.
        // Three-way reconcile settled disk changes so a failed login cannot leave a provider
        // live-only and an in-flight management mutation cannot be erased before it saves.
        onSettled: () => {
          reconcileLiveConfigFromDisk(config, persistedBaseline);
          reconcileLiveStateStores();
        },
      });
      // Open the browser server-side (the proxy runs on the user's machine) — the GUI's
      // window.open is popup-blocked because it runs after an await, not a direct click.
      //
      // The operator can decline, which is the only way to finish a login in a
      // browser profile other than the OS default, or on a different machine
      // than the proxy. Declining changes nothing else: the URL is still
      // returned below and every login surface renders it with a copy button.
      //
      // The launch outcome is returned rather than discarded, the same contract the Codex
      // account login already keeps: a login whose browser never opened otherwise reads as one
      // that did, and the dashboard can only say so if it is told. `openUrl` answers within its
      // short settle window and never rejects.
      const { shouldOpenBrowserForLogin } = await import("../../oauth/open-browser-choice");
      let browserLaunch: "started" | "failed" | "skipped" = "skipped";
      if (authUrl && !deviceCode && shouldOpenBrowserForLogin(body.openBrowser, config)) {
        const { openUrl } = await import("../../lib/open-url");
        browserLaunch = (await openUrl(authUrl)).status === "started" ? "started" : "failed";
      }
      return jsonResponse({
        url: authUrl,
        instructions,
        deviceCode,
        browserLaunch,
        ...(codeMode ? { mode: "code", flowId, expiresAt } : flowId ? { flowId } : {}),
      });
    } catch (err) {
      if (err instanceof OAuthMutationBusyError) throw err;
      const message = err instanceof Error ? err.message : String(err);
      const duplicateLoginMessage = `A login for ${provider} is already in progress`;
      return jsonResponse({
        error: message === duplicateLoginMessage
          ? duplicateLoginMessage
          : publicOAuthAuthenticationErrorMessage(err),
      }, 409);
    }

}

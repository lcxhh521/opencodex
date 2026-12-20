import {
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import {
  matchLeaseKey,
  type LeaseAdmissionKey,
} from "../lib/link-lease-keys";
import {
  extractAccountId,
} from "../oauth/chatgpt";
import {
  formatErrorResponse,
} from "../bridge";
import {
  normalizeProxyAddress,
  parseDashboardTrustedProxy,
} from "../config/dashboard-trusted-proxy";
import type {
  OcxConfig,
} from "../types";
import {
  isApiAuthRequired,
  isLoopbackHostname,
  isLoopbackOriginValue,
  isLoopbackRequestHost,
  isSameOriginAsRequest,
  parseHttpHost,
} from "./auth-cors-loopback";
export {
  isApiAuthRequired,
  isLoopbackHostname,
  isLoopbackOriginValue,
  isLoopbackRequestHost,
  isSameOriginAsRequest,
  parseHttpHost,
};
import {
  authorizationCredential,
} from "../lib/authorization-scheme";
import {
  noteTurnStateCaller,
} from "./turn-state-handles";

let _corsOrigin = "http://localhost:10100";
// Listener identity is process-local. Never infer this trust from forwarded headers: the
// request handler marks a Request only after resolving the actual Bun Server instance.
const trustedHubManagementRequests = new WeakSet<Request>();
export function isTrustedHubManagementRequest(req: Request): boolean { return trustedHubManagementRequests.has(req); }

export function markTrustedHubManagementRequest(req: Request): void {
  trustedHubManagementRequests.add(req);
}

export function inheritTrustedHubManagementRequest(source: Request, target: Request): void {
  if (trustedHubManagementRequests.has(source)) trustedHubManagementRequests.add(target);
  const peer = dashboardProxyPeers.get(source);
  if (peer !== undefined) dashboardProxyPeers.set(target, peer);
}

// #8338: the kernel-observed peer of a public-listener request, recorded by the serve layer the
// same way as the hub mark above. No header can create or change it.
const dashboardProxyPeers = new WeakMap<Request, string>();

export function markDashboardProxyPeer(req: Request, address: string | undefined): void {
  const normalized = address ? normalizeProxyAddress(address) : null;
  if (normalized) dashboardProxyPeers.set(req, normalized);
}

/** One forwarded value: undefined when absent, null when empty or a multi-hop list. */
function singleForwardedValue(req: Request, name: string): string | null | undefined {
  const value = req.headers.get(name);
  if (value === null) return undefined;
  const trimmed = value.trim();
  return trimmed && !trimmed.includes(",") ? trimmed : null;
}

function forwardedAuthorityHost(value: string): string | null {
  try {
    const url = new URL(`https://${value}`);
    return url.username || url.password || url.pathname !== "/" || url.search || url.hash ? null : url.host;
  } catch {
    return null;
  }
}

/**
 * The configured dashboard origin when, and only when, the configured proxy delivered this request
 * (#8338). The peer must be one of `proxyAddresses`; the browser host comes from Host, or from
 * X-Forwarded-Host when that header is trusted; X-Forwarded-Proto must say https when trusted. A
 * forwarded host or scheme that contradicts the configured origin refuses even when that header is
 * not trusted, so a forged value can never pass silently. Standalone with remote auth only: a
 * loopback bind must never hand local trust to whatever the proxy forwards.
 */
export function dashboardProxyOrigin(req: Request, config: OcxConfig): string | null {
  if (config.dashboardTrustedProxy === undefined) return null;
  const peer = dashboardProxyPeers.get(req);
  if (peer === undefined) return null;
  if ((config.runtimeRole ?? "standalone") !== "standalone" || !isApiAuthRequired(config)) return null;
  const settings = parseDashboardTrustedProxy(config.dashboardTrustedProxy);
  if (typeof settings === "string" || !settings.addresses.has(peer)) return null;
  const forwardedHost = singleForwardedValue(req, "X-Forwarded-Host");
  const forwardedProto = singleForwardedValue(req, "X-Forwarded-Proto");
  if (forwardedHost === null || forwardedProto === null) return null;
  if (forwardedHost !== undefined && forwardedAuthorityHost(forwardedHost) !== settings.host) return null;
  if (forwardedProto !== undefined && forwardedProto.toLowerCase() !== "https") return null;
  if (settings.trust.has("x-forwarded-proto") && forwardedProto === undefined) return null;
  const authority = settings.trust.has("x-forwarded-host") ? forwardedHost : req.headers.get("Host");
  return authority && forwardedAuthorityHost(authority) === settings.host ? settings.origin : null;
}

export function setCorsOrigin(port: number): void { _corsOrigin = `http://localhost:${port}`; }
/** The proxy's own listening port. No admission check uses it: both loopback predicates key on hostname alone. */
export function configuredPort(): string {
  try { return new URL(_corsOrigin).port; } catch { return "10100"; }
}

export function isAllowedRequestOrigin(req: Request, config: RequestPolicyView): boolean {
  const origin = req.headers.get("Origin");
  if (!isApiAuthRequired(config)) {
    if (!isLoopbackRequestHost(req.headers.get("Host"))) return false;
    return !origin || isLoopbackOriginValue(origin) || isExtraAllowedOrigin(origin, config);
  }
  return !origin || isLoopbackOriginValue(origin) || isSameOriginAsRequest(req, origin) || isExtraAllowedOrigin(origin, config);
}

function isExtraAllowedOrigin(origin: string, cfg: RequestPolicyView): boolean {
  if (!cfg.corsAllowOrigins?.length) return false;
  const parsedOrigin = comparableOrigin(origin);
  return cfg.corsAllowOrigins.some(allowed => {
    const parsedAllowed = comparableOrigin(allowed);
    return parsedOrigin !== null && parsedAllowed !== null
      ? parsedAllowed === parsedOrigin
      : allowed === origin;
  });
}

function comparableOrigin(value: string): string | null {
  try {
    const parsed = new URL(value);
    if (parsed.origin !== "null") return parsed.origin;
    // WHATWG URL exposes authority-based custom schemes (for example browser
    // extensions) as opaque `null` origins. Compare their scheme + authority so
    // one allowlisted extension cannot admit every other opaque origin.
    return parsed.host ? `${parsed.protocol}//${parsed.host}` : null;
  } catch {
    return null;
  }
}

export function managementRequestOrigin(req: Request, config: OcxConfig): string | null {
  // #8338: a request the configured dashboard proxy delivered speaks for the configured origin.
  const proxied = dashboardProxyOrigin(req, config);
  if (proxied) return proxied;
  const host = req.headers.get("Host");
  const parsedHost = parseHttpHost(host);
  if (!host || !parsedHost) return null;
  if (isLoopbackHostname(parsedHost.hostname)) {
    try {
      const protocol = new URL(req.url).protocol;
      if (protocol !== "http:" && protocol !== "https:") return null;
      return new URL(`${protocol}//${host}`).origin;
    } catch {
      return null;
    }
  }
  if (trustedHubManagementRequests.has(req)) {
    if (config.runtimeRole !== "hub") return null;
    const canonical = canonicalHubManagementOrigin(config.hub?.managementPublicOrigin);
    if (!canonical) return null;
    try {
      // The dedicated listener may receive HTTP from a local TLS terminator, so its URL
      // scheme is not authoritative. Host must still name exactly the configured public
      // authority; forwarded host/proto headers are deliberately ignored.
      const requestAuthority = new URL(`https://${host}`);
      if (requestAuthority.username || requestAuthority.password || requestAuthority.pathname !== "/"
        || requestAuthority.search || requestAuthority.hash || requestAuthority.host !== new URL(canonical).host) {
        return null;
      }
      return canonical;
    } catch {
      return null;
    }
  }
  if (!isApiAuthRequired(config)) return null;
  if (config.runtimeRole === "hub" && config.hub?.managementPublicOrigin) {
    try {
      const configured = new URL(config.hub.managementPublicOrigin);
      if (
        (configured.protocol === "http:" || configured.protocol === "https:")
        && !configured.username
        && !configured.password
        && configured.pathname === "/"
        && !configured.search
        && !configured.hash
      ) return configured.origin;
    } catch { /* malformed direct fixture: fall through to observed origin */ }
  }
  try {
    const protocol = new URL(req.url).protocol;
    if (protocol !== "http:" && protocol !== "https:") return null;
    return new URL(`${protocol}//${host}`).origin;
  } catch {
    return null;
  }
}

export function isAllowedManagementOrigin(req: Request, config: OcxConfig): boolean {
  const requestOrigin = managementRequestOrigin(req, config);
  if (!requestOrigin) return false;
  const origin = req.headers.get("Origin");
  // Exact match against the process-derived origin, or an operator-listed corsAllowOrigins
  // entry (covers TLS-terminator https://… when the process observes http://…).
  return !origin || origin === requestOrigin || isExtraAllowedOrigin(origin, config);
}

export function browserSecurityHeaders(): Record<string, string> {
  return {
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": "frame-ancestors 'none'",
  };
}

/**
 * Baseline data-plane request headers. ChatGPT-Account-Id is required for browser/Electron
 * ChatGPT & Codex App voice preflights (direct forward auth matches the bearer to this account
 * id). The OpenAI-Alpha .. X-OAI-Attestation block covers GPT-Live voice protocol headers
 * relayed by the /v1/live call-create path.
 */
const STATIC_ALLOWED_REQUEST_HEADERS =
  "Content-Type, Authorization, X-OpenCodex-API-Key, X-Api-Key, Anthropic-Version, Anthropic-Beta, ChatGPT-Account-Id, OpenAI-Alpha, X-Session-Id, Session-Id, Thread-Id, Originator, X-OAI-Attestation";

/**
 * A fixed allow-list cannot enumerate vendor telemetry headers: the OpenAI and Anthropic
 * browser SDKs send `X-Stainless-*` describing runtime and retry state, and the browser blocks
 * the real request when the preflight omits even one of them (#1773).
 *
 * Echo what an already-allowed origin asked for, and fall back to the static list otherwise.
 * The echo is deliberately gated on the origin check that ran first: this widens which headers
 * an admitted caller may send, never which origins are admitted, and it grants nothing to an
 * origin that would have been rejected anyway. Authentication is unchanged — the preflight
 * itself carries no credential and produces no auth or account-pool side effect.
 */
function allowedRequestHeaders(req?: Request): string {
  const requested = req?.headers.get("Access-Control-Request-Headers")?.trim();
  if (!requested) return STATIC_ALLOWED_REQUEST_HEADERS;
  const seen = new Set(STATIC_ALLOWED_REQUEST_HEADERS.split(",").map(h => h.trim().toLowerCase()));
  const extra: string[] = [];
  for (const raw of requested.split(",")) {
    const name = raw.trim();
    // Header names are case-insensitive on the wire, so normalize before de-duplicating;
    // echo the caller's spelling for the ones we add.
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    extra.push(name);
  }
  return extra.length === 0 ? STATIC_ALLOWED_REQUEST_HEADERS : `${STATIC_ALLOWED_REQUEST_HEADERS}, ${extra.join(", ")}`;
}

export function corsHeaders(req?: Request, config?: RequestPolicyView): Record<string, string> {
  const origin = req?.headers.get("Origin");
  const originAllowed = Boolean(origin && req && config && isAllowedRequestOrigin(req, config));
  const allowOrigin = originAllowed && origin ? origin : _corsOrigin;
  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": allowedRequestHeaders(originAllowed ? req : undefined),
    // A response that varies by the request's headers must say so, or a shared cache can
    // replay one client's allow-list to a client that asked for different headers.
    "Vary": "Origin, Access-Control-Request-Headers",
    ...browserSecurityHeaders(),
  };
}

export function managementCorsHeaders(req?: Request, config?: OcxConfig): Record<string, string> {
  const headers = corsHeaders();
  headers["Access-Control-Allow-Headers"] = `${STATIC_ALLOWED_REQUEST_HEADERS}, X-OpenCodex-GUI-Origin, X-OpenCodex-CSRF-Token`;
  const origin = req?.headers.get("Origin");
  if (origin && req && config && isAllowedManagementOrigin(req, config)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

export function withCors(response: Response, req: Request, config: RequestPolicyView): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(corsHeaders(req, config))) {
    headers.set(name, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function withManagementCors(response: Response, req: Request, config: OcxConfig): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(managementCorsHeaders(req, config))) {
    headers.set(name, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function jsonResponse(data: unknown, status = 200, req?: Request, config?: RequestPolicyView): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders(req, config) },
  });
}

// The parameter is vestigial — the token has always come from the environment — but callers
// pass a config, so keep accepting one. Typed as `unknown` rather than `OcxConfig` so a narrow
// policy view can reach it too (#1102); widening to OcxConfig here would force every caller in
// the admission path back to the full config.
export function configuredApiAuthToken(_config?: unknown): string | undefined {
  const token = process.env.OPENCODEX_API_AUTH_TOKEN?.trim();
  return token || undefined;
}

export function configuredAdminAuthToken(): string | undefined {
  const token = process.env.OPENCODEX_ADMIN_AUTH_TOKEN?.trim();
  return token || undefined;
}


/**
 * The slice of config that decides admission and CORS, and nothing else (#1102).
 *
 * The unauthenticated loopback listener shares this process with the public one: same routing,
 * same account pool, same drain. The only thing it must see differently is its own bind
 * address, because `isApiAuthRequired` reads `hostname` and the shared config says "0.0.0.0".
 *
 * Two ways to express that were rejected. Passing the whole config with `hostname` rewritten
 * and holding it for the listener's lifetime would go stale the moment the management API
 * changes a setting. Adding an `allowUnauthenticated` parameter to the resolvers would create a
 * callable admission bypass that the PUBLIC listener could also reach — the switch would exist
 * on the wrong side of the boundary.
 *
 * So this type is deliberately narrow: it cannot masquerade as a business config, and a policy
 * view that leaks into a routing path fails to typecheck rather than silently taking effect.
 */
export interface LinkIngressPolicy {
  allowedKeyIds: ReadonlySet<string>;
  /** Ephemeral lease keys (link.ephemeral/1): not config keys, admitted on this ingress alone, by fingerprint. */
  leaseKeys?: readonly LeaseAdmissionKey[];
}

export type RequestPolicyView = Pick<OcxConfig, "hostname" | "corsAllowOrigins" | "apiKeys"> & {
  linkIngress?: LinkIngressPolicy;
};

export type DataPlaneAdmissionOptions = {
  linkIngress?: ReadonlySet<string>;
  /** Link ingress only: the admissible ephemeral lease keys. */
  linkLeases?: readonly LeaseAdmissionKey[];
};

export function linkAdmissionOptions(config: RequestPolicyView): DataPlaneAdmissionOptions {
  return config.linkIngress
    ? { linkIngress: config.linkIngress.allowedKeyIds, ...(config.linkIngress.leaseKeys ? { linkLeases: config.linkIngress.leaseKeys } : {}) }
    : { linkIngress: undefined };
}

/** Derive the per-request policy view for a listener. Cheap enough to build per request. */
export function requestPolicyView(
  config: OcxConfig,
  bindHostname: string,
  linkIngress?: LinkIngressPolicy,
): RequestPolicyView {
  return {
    hostname: bindHostname,
    ...(config.corsAllowOrigins ? { corsAllowOrigins: config.corsAllowOrigins } : {}),
    ...(config.apiKeys ? { apiKeys: config.apiKeys } : {}),
    ...(linkIngress ? { linkIngress } : {}),
  };
}

export function assertServerAuthConfig(config: OcxConfig): void {
  const hasConfiguredDataCredential = !!configuredApiAuthToken(config)
    || (config.apiKeys ?? []).some(entry => !!entry.key.trim());
  if (isApiAuthRequired(config) && !hasConfiguredDataCredential) {
    throw new Error(
      "A data-plane credential (OPENCODEX_API_AUTH_TOKEN or config.apiKeys) is required when binding opencodex to a non-loopback hostname",
    );
  }
}

import { canonicalHubManagementOrigin } from './auth-admission';
export {
  resolveDataPlaneAdmissionSecret,
  contextPrincipalIdOf,
  isContextPrincipalCurrent,
  resolveContextPrincipal,
  resolveFilteredReplayPrincipal,
  resolveDurableReplayPrincipal,
  isDataPlaneAdmissionSecret,
  admissionFields,
  isManagementAdmissionSecret,
  isProxyAdmissionSecret,
  validateForwardAdmissionCredential,
  hasForwardableCodexBearer,
  resolveApiAuth,
  hasValidApiAuth,
  requireApiAuth,
  resolveResponsesApiAuth,
  requireResponsesApiAuth,
  AUTH_MATRIX,
  type ApiAuthDisposition,
  type ApiAuthMatrixRow,
  type DataPlaneAdmission,
  type DataPlaneAdmissionSource,
  ForwardAdmissionCredentialError,
} from './auth-admission';

export {
  REDACTED_PROVIDER_FIELDS,
  PROVIDER_EDITOR_DENIED_FIELDS,
  copyIfDefined,
  parseProviderEditorConfigDTO,
  providerEditorConfigDTO,
  providerManagementConfigError,
  publicProviderBaseUrl,
  safeConfigDTO,
  type ProviderEditorConfigDTO,
  type ProviderEditorConfigParseResult,
  type ProviderEditorProviderDTO,
} from "./provider-management-config";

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

function secretEquals(actual: string, expected: string | undefined): boolean {
  if (!expected) return false;
  const enc = new TextEncoder();
  const actualBytes = enc.encode(actual);
  const expectedBytes = enc.encode(expected);
  return expectedBytes.length === actualBytes.length && timingSafeEqual(actualBytes, expectedBytes);
}

/**
 * Which admission a data-plane request used.
 *
 * `configured` carries the matched key's id so a request can be attributed to
 * the key that opened it. The other two exist so an unattributed request is a
 * stated fact rather than a missing field: neither has a configured entry to
 * point at, and a sentinel string in the id would collide with a hand-edited
 * entry that happens to be named `loopback`.
 */
/**
 * HOW an admission credential was presented.
 *
 * The credential IDENTITY (which key matched) and its PRESENTATION (which header carried it)
 * are different facts, and #1686 needs both: a proxy secret arriving as a bearer on the
 * Responses transport is admissible, but only if the upstream credential is then guaranteed to
 * be substituted. Collapsing the two is what made that flow unexpressible.
 */
export type DataPlaneAdmissionSource = "loopback" | "dedicated" | "bearer" | "x-api-key";

/**
 * Process-local, salted identity of the admission secret that was actually matched.
 *
 * Context-relay ownership is partitioned by this value, so two operators holding different
 * keys cannot reach each other's sessions even when both resolve to the same upstream
 * workspace. `source` is deliberately excluded: the same key arriving as a bearer or in the
 * dedicated header is one principal. Rotating or replacing a secret mints a new principal and
 * drops continuity, which is the safe direction — a reused key id or a replaced environment
 * secret must not inherit the previous holder's sessions. Loopback admission carries no caller
 * identity and mints nothing, so the relay refuses it rather than treating every local process
 * as one user.
 */
const CONTEXT_PRINCIPAL_SALT = randomBytes(32);

function mintContextPrincipal(kind: string, keyId: string, credential: string): string {
  return createHmac("sha256", CONTEXT_PRINCIPAL_SALT)
    .update(kind).update("\0").update(keyId).update("\0").update(credential)
    .digest("hex");
}

export type DataPlaneAdmission = (
  | { kind: "configured"; keyId: string; source: DataPlaneAdmissionSource; contextPrincipalId?: string }
  | { kind: "environment"; source: DataPlaneAdmissionSource; contextPrincipalId?: string }
  | { kind: "loopback"; source: "loopback" }
) & { readonly callerPolicy?: import("../types/admission-policy").CapturedAdmissionPolicy };

/**
 * Which admission secret `token` is, or null when it is none of them.
 *
 * Identical comparisons in an identical order to the boolean form this replaces —
 * `secretEquals` still length-guards before `timingSafeEqual`. The only
 * difference is that the matched entry's id survives the loop instead of being
 * discarded, which is what makes per-key attribution possible without touching
 * the admission decision itself.
 */
export function resolveDataPlaneAdmissionSecret(
  token: string,
  config: Pick<OcxConfig, "apiKeys">,
  source: DataPlaneAdmissionSource = "dedicated",
  options: DataPlaneAdmissionOptions = {},
): DataPlaneAdmission | null {
  const actual = token.trim();
  if (!actual) return null;
  if (!options.linkIngress && secretEquals(actual, configuredApiAuthToken(config))) {
    return { kind: "environment", source, contextPrincipalId: mintContextPrincipal("environment", "", actual) };
  }
  for (const k of config.apiKeys ?? []) {
    if (options.linkIngress && !options.linkIngress.has(k.id)) continue;
    if (secretEquals(actual, k.key)) {
      return { kind: "configured", keyId: k.id, source, contextPrincipalId: mintContextPrincipal("configured", k.id, actual) };
    }
    const pending = k.pendingRotation;
    if (pending && Date.parse(pending.expiresAt) > Date.now() && secretEquals(actual, pending.key)) {
      return { kind: "configured", keyId: k.id, source, contextPrincipalId: mintContextPrincipal("configured", k.id, pending.key) };
    }
  }
  // An ephemeral lease key (link.ephemeral/1) is no config key: the Home holds only its fingerprint, and only the link
  // ingress admits it. Every other ingress, a key listing and a client's injected key never see it.
  if (options.linkIngress && options.linkLeases) {
    const keyId = matchLeaseKey(actual, options.linkLeases);
    if (keyId !== null) return { kind: "configured", keyId, source, contextPrincipalId: mintContextPrincipal("configured", keyId, actual) };
  }
  return null;
}

function canonicalHubManagementOrigin(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.pathname !== "/"
      || parsed.search || parsed.hash) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/** The principal an authenticated admission belongs to, or undefined for loopback. */
export function contextPrincipalIdOf(admission: DataPlaneAdmission | undefined): string | undefined {
  return admission && "contextPrincipalId" in admission ? admission.contextPrincipalId : undefined;
}

/**
 * Recheck a content-free loopback identity after its local-only header was discarded.
 * This only revokes retained replay identity; it never grants data-plane admission.
 */
export function isContextPrincipalCurrent(principal: string | undefined, config: Pick<OcxConfig, "apiKeys">): boolean {
  if (!principal) return false;
  const environment = configuredApiAuthToken(config);
  if (environment && mintContextPrincipal("environment", "", environment) === principal) return true;
  const matches = (keyId: string, secret: string): boolean => {
    if (!secret || mintContextPrincipal("configured", keyId, secret) !== principal) return false;
    // Preserve the resolver's precedence if an environment token or another key
    // now shadows this entry. The same key id with a replacement secret is not this owner.
    return contextPrincipalIdOf(resolveDataPlaneAdmissionSecret(secret, config) ?? undefined) === principal;
  };
  for (const key of config.apiKeys ?? []) {
    if (matches(key.id, key.key)) return true;
    const pending = key.pendingRotation;
    if (pending && Date.parse(pending.expiresAt) > Date.now() && matches(key.id, pending.key)) return true;
  }
  return false;
}

/**
 * The caller principal for a context-relay request, which is a stricter question than admission.
 *
 * The default bind is loopback, where admission deliberately never reads a token, so an admitted
 * request carries no caller identity. History ownership needs one, so the relay asks separately:
 * a caller that presents a real opencodex API key gets that key’s principal even on loopback,
 * and a caller that presents none gets nothing and is refused. This adds identity where the caller
 * volunteered it; it does not admit anyone who was not already admitted, and it does not change
 * which credential goes upstream.
 */
export function resolveContextPrincipal(req: Request, config: OcxConfig, admission: DataPlaneAdmission | undefined): string | undefined {
  const named = contextPrincipalIdOf(admission);
  if (named) return named;
  if (admission?.kind !== "loopback") return undefined;
  const dedicated = req.headers.get("x-opencodex-api-key")?.trim();
  const bearer = authorizationCredential(req.headers);
  const apiKey = req.headers.get("x-api-key")?.trim();
  for (const [token, source] of [[dedicated, "dedicated"], [bearer, "bearer"], [apiKey, "x-api-key"]] as const) {
    if (!token) continue;
    const resolved = resolveDataPlaneAdmissionSecret(token, config, source);
    const principal = contextPrincipalIdOf(resolved ?? undefined);
    if (principal) return principal;
  }
  return undefined;
}

/** Preserve only loopback replay identity removed by the forwarding-header filter. */
export function resolveFilteredReplayPrincipal(
  req: Request,
  config: OcxConfig,
  admission: DataPlaneAdmission,
  forwardHeaders: Headers,
): Readonly<{ clientPrincipalId: string }> | undefined {
  if (admission.kind !== "loopback"
    || !(req.headers.has("x-opencodex-api-key") || req.headers.has("x-api-key"))) return undefined;
  const principal = resolveContextPrincipal(req, config, admission);
  const forwardedPrincipal = resolveContextPrincipal(new Request(req.url, { headers: forwardHeaders }), config, admission);
  // A surviving bearer keeps its existing per-frame resolution and key-rotation semantics.
  if (principal && principal !== forwardedPrincipal) return Object.freeze({ clientPrincipalId: principal });
  return undefined;
}

/** Stable structural replay identity. This does not replace process-local opaque-state ownership. */
export function resolveDurableReplayPrincipal(
  req: Request,
  config: Pick<OcxConfig, "apiKeys">,
  admission: DataPlaneAdmission | undefined,
  signingKey: Uint8Array,
): string | undefined {
  if (!admission || signingKey.length !== 32) return undefined;
  // The managed client sends this dedicated local credential; a thread id, User-Agent,
  // loopback address or upstream bearer never establishes structural replay ownership.
  const token = req.headers.get("x-opencodex-api-key")?.trim();
  if (!token) return undefined;
  const resolved = resolveDataPlaneAdmissionSecret(token, config, "dedicated");
  if (!resolved) return undefined;
  if (admission.kind !== "loopback" && (admission.kind !== resolved.kind
    || (admission.kind === "configured" && (resolved.kind !== "configured" || admission.keyId !== resolved.keyId)))) return undefined;
  return createHmac("sha256", signingKey)
    .update("opencodex.structural-replay-principal.v1\0")
    .update(JSON.stringify([resolved.kind, resolved.kind === "configured" ? resolved.keyId : "", token]))
    .digest("hex");
}

/** Whether `token` is a data-plane admission secret. */
export function isDataPlaneAdmissionSecret(token: string, config: OcxConfig): boolean {
  return resolveDataPlaneAdmissionSecret(token, config) !== null;
}

/**
 * Split an admission into the fields a log row records.
 *
 * `apiKeyId` is set only for a configured key. The other two kinds have no
 * configured entry to name, and folding them into the id as sentinel strings
 * would collide with a hand-edited entry that happens to be called `loopback` —
 * ids are only validated as non-empty strings.
 *
 * Every admitted data-plane path builds its log context here, so this is also where the request's
 * caller is recorded for turn-state handle binding (src/server/turn-state-handles.ts).
 */
export function admissionFields(admission: DataPlaneAdmission): {
  admissionKind: DataPlaneAdmission["kind"];
  apiKeyId?: string;
} {
  noteTurnStateCaller(admission);
  return admission.kind === "configured"
    ? { admissionKind: "configured", apiKeyId: admission.keyId }
    : { admissionKind: admission.kind };
}

export type ApiAuthDisposition = "required" | "accepted" | "rejected";

export interface ApiAuthMatrixRow {
  endpoint: string;
  bearer: ApiAuthDisposition;
  dedicated: ApiAuthDisposition;
  xApiKey: ApiAuthDisposition;
}

/**
 * Which headers each data-plane endpoint actually accepts, shipped to the GUI so
 * it stops describing the rule from memory. The dashboard has been telling users
 * that Chat Completions takes `Authorization: Bearer`, which this file has never
 * allowed — that route uses the dedicated-header-only wrapper because
 * `Authorization` there may belong to Codex Direct passthrough.
 *
 * It lives next to the wrappers it describes, and a test drives real requests
 * against every cell rather than reading the table back to itself.
 */
export const AUTH_MATRIX: readonly ApiAuthMatrixRow[] = [
  { endpoint: "/v1/audio/transcriptions", bearer: "accepted", dedicated: "accepted", xApiKey: "accepted" },
  { endpoint: "/v1/live", bearer: "accepted", dedicated: "accepted", xApiKey: "accepted" },
  { endpoint: "/v1/realtime/calls", bearer: "accepted", dedicated: "accepted", xApiKey: "accepted" },
  // #1686: a bearer that is one of OUR admission secrets is now accepted here. It is safe
  // because materializeCodexUpstreamAuth substitutes the stored main credential rather than
  // forwarding it; a bearer that is NOT our secret stays unadmitted and remains Codex Direct
  // passthrough, so the two bearer domains still never mix. `x-api-key` is still rejected.
  { endpoint: "/v1/responses", bearer: "accepted", dedicated: "accepted", xApiKey: "rejected" },
  { endpoint: "/v1/chat/completions", bearer: "accepted", dedicated: "accepted", xApiKey: "rejected" },
  { endpoint: "/v1/embeddings", bearer: "accepted", dedicated: "accepted", xApiKey: "rejected" },
  { endpoint: "/v1/messages", bearer: "accepted", dedicated: "accepted", xApiKey: "accepted" },
  { endpoint: "/v1/models", bearer: "accepted", dedicated: "accepted", xApiKey: "accepted" },
  // #809: least-privilege catalog read for remote Codex clients. Same admission set as
  // /v1/models and for the same reason — it forwards no caller credential upstream — so a
  // remote client no longer needs an admin token just to read the model catalog.
  { endpoint: "/v1/catalog", bearer: "accepted", dedicated: "accepted", xApiKey: "accepted" },
  // #4236: the hub-state read a connected client uses instead of reporting its own empty
  // credential store. Same admission set and the same justification as the two rows above —
  // it forwards no caller credential upstream and its body is booleans plus model ids — and it
  // 404s on any host whose runtimeRole is not "hub", so no standalone install gains a surface.
  { endpoint: "/v1/hub-state", bearer: "accepted", dedicated: "accepted", xApiKey: "accepted" },
  // Usage additionally requires a configured key identity; unscoped environment keys are refused.
  { endpoint: "/v1/usage", bearer: "rejected", dedicated: "accepted", xApiKey: "rejected" },
  // #9414: the caller's own upstream Codex account key; the same configured-key-only admission as usage.
  { endpoint: "/v1/upstream-account", bearer: "rejected", dedicated: "accepted", xApiKey: "rejected" },
  // Usage windows require a configured, single-provider key with full model scope.
  { endpoint: "/v1/usage/windows", bearer: "accepted", dedicated: "accepted", xApiKey: "rejected" },
];

/** Whether `token` is the environment-provided management secret. */
export function isManagementAdmissionSecret(token: string): boolean {
  const actual = token.trim();
  return !!actual && secretEquals(actual, configuredAdminAuthToken());
}

/** Whether `token` is one of the proxy's own admission secrets and must never reach an upstream. */
export function isProxyAdmissionSecret(token: string, config: OcxConfig): boolean {
  const actual = token.trim();
  if (!actual) return false;
  if (/^ocx_(?:data|admin|session)_/.test(actual) || /^ocx_[0-9a-f]{40}$/.test(actual)) return true;
  return isDataPlaneAdmissionSecret(actual, config) || isManagementAdmissionSecret(actual);
}

export class ForwardAdmissionCredentialError extends Error {
  constructor() {
    super("OpenCodex admission credentials cannot be forwarded upstream");
    this.name = "ForwardAdmissionCredentialError";
  }
}

export function validateForwardAdmissionCredential(headers: Headers, config: OcxConfig): void {
  const bearer = authorizationCredential(headers);
  if (bearer && isProxyAdmissionSecret(bearer, config)) throw new ForwardAdmissionCredentialError();
}

/** Whether Authorization carries a caller-owned native Codex credential safe to forward. */
export function hasForwardableCodexBearer(headers: Headers, config: OcxConfig): boolean {
  const bearer = authorizationCredential(headers);
  const accountId = headers.get("chatgpt-account-id")?.trim()
    || (bearer ? extractAccountId(undefined, bearer) : undefined);
  return !!bearer && !!accountId && !isProxyAdmissionSecret(bearer, config);
}

/**
 * Resolving form of `hasValidApiAuth`: identical header precedence, identical
 * decision, but it names the admission instead of collapsing it to a boolean.
 */
export function resolveApiAuth(req: Request, config: RequestPolicyView): DataPlaneAdmission | null {
  // A loopback bind never reads a token at all, so there is no key to name.
  if (!isApiAuthRequired(config)) return { kind: "loopback", source: "loopback" };
  const dedicated = req.headers.get("x-opencodex-api-key")?.trim();
  if (dedicated) return resolveDataPlaneAdmissionSecret(dedicated, config, "dedicated", linkAdmissionOptions(config));
  const bearer = authorizationCredential(req.headers);
  if (bearer) return resolveDataPlaneAdmissionSecret(bearer, config, "bearer", linkAdmissionOptions(config));
  // Anthropic-SDK clients (Claude Code with ANTHROPIC_API_KEY) authenticate via x-api-key.
  const apiKey = req.headers.get("x-api-key")?.trim();
  if (apiKey) return resolveDataPlaneAdmissionSecret(apiKey, config, "x-api-key", linkAdmissionOptions(config));
  return null;
}

export function hasValidApiAuth(req: Request, config: RequestPolicyView): boolean {
  return resolveApiAuth(req, config) !== null;
}

export function requireApiAuth(req: Request, config: RequestPolicyView, _kind: "data-plane"): Response | null {
  if (hasValidApiAuth(req, config)) return null;
  return formatErrorResponse(401, "authentication_error", "opencodex API key required");
}

/**
 * Admission for OpenAI Responses transports whose Authorization header belongs to
 * Codex Direct. Remote binds must use the dedicated proxy header so the two bearer
 * domains can never be confused.
 */
export function resolveResponsesApiAuth(req: Request, config: RequestPolicyView): DataPlaneAdmission | null {
  if (!isApiAuthRequired(config)) return { kind: "loopback", source: "loopback" };
  // The dedicated header still WINS, because it is unambiguous.
  const dedicated = req.headers.get("x-opencodex-api-key")?.trim();
  if (dedicated) return resolveDataPlaneAdmissionSecret(dedicated, config, "dedicated", linkAdmissionOptions(config));
  // #1686: a bearer may also be one of OUR admission secrets. Rejecting it outright meant a
  // Codex client configured with `env_key` could not reach Direct at all. Admitting it is only
  // safe because the upstream credential is then SUBSTITUTED rather than forwarded -- see
  // materializeCodexUpstreamAuth. A bearer that is NOT our secret stays unadmitted here and
  // remains Codex Direct passthrough, so the two bearer domains still never mix.
  const bearer = authorizationCredential(req.headers);
  if (bearer) return resolveDataPlaneAdmissionSecret(bearer, config, "bearer", linkAdmissionOptions(config));
  // `x-api-key` is deliberately NOT accepted on this transport.
  return null;
}



export function requireResponsesApiAuth(req: Request, config: RequestPolicyView): Response | null {
  if (resolveResponsesApiAuth(req, config)) return null;
  return formatErrorResponse(401, "authentication_error", "opencodex API key required");
}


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

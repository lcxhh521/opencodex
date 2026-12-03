import type { Server } from "bun";
import type { PemKeyPair } from "../../claude/intercept/local-ca";
import { forwardHeadersForUpstream } from "../../claude/intercept/listener";
import { applyUpstreamRecoveryInit, cancelResponseBodyBestEffort, fetchWithProxyBlipRetry, fetchWithResetRetry, type UpstreamSendRecovery } from "../../lib/upstream-retry";
import { rewriteSurfaceFor, stripSendBlocksFromJson, stripSendBlocksFromSseLine } from "./rewrite";
import type { PreservedSendBlock, RewriteSurface } from "./rewrite";
import { handleWebSocketUpgrade, isRelayableUpgrade } from "./ws-relay";
import type { WsRelaySocketData } from "./ws-relay";
import type { DialUpstreamOptions } from "./ws-upstream";

/**
 * TLS listener for the ChatGPT desktop send-unblock intercept.
 *
 * Launched with `--host-resolver-rules="MAP chatgpt.com 127.0.0.1:<port>"`, the desktop app
 * dialls this listener believing it reached chatgpt.com. Requests are relayed verbatim to the
 * real upstream with the caller's own auth headers; responses pass through untouched except
 * that conversation payloads lose their client-side send-lock entries. Nothing is logged and
 * no credential is persisted -- the listener is a pipe, not a store.
 *
 * Only the exact host `chatgpt.com` is ever presented here. Subdomains (`ab.chatgpt.com`,
 * `codex-cloud-backend.chatgpt.com`) and `auth.openai.com` are not mapped by the launcher, so
 * login, telemetry and cloud sessions stay native.
 */

export const CHATGPT_UNBLOCK_UPSTREAM = "https://chatgpt.com";
export const CHATGPT_INTERCEPT_HOST = "chatgpt.com";

// fetch() transparently decodes the body, so the encoding headers would describe bytes the
// client never sees. `alt-svc` is dropped so the app never tries HTTP/3: QUIC is UDP, which
// the TCP listener cannot answer, and a stray attempt only costs the app a fallback delay.
const RESPONSE_STRIP_HEADERS = new Set([
  "connection", "keep-alive", "transfer-encoding", "content-encoding", "content-length", "alt-svc",
]);

/** Statuses that carry no body; constructing a Response with one throws. */
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

/**
 * Dot messaging, TBO, and Celsius WS bootstrap routes that can intermittently return 404
 * when a multi-node local proxy assigns a CONNECT tunnel to a restricted exit. Retrying
 * explicit HTTP 404s on fresh connections (`keepalive: false`) escapes the bad exit because
 * an explicit 404 proves the restricted exit rejected the route without processing it;
 * transport resets and 5xx on mutations are still never replayed, and bodies above
 * `DOT_BODY_404_BUFFER_MAX_BYTES` stream straight through without buffering.
 */
const DOT_404_FRESH_RETRY_MAX = 4;
const DOT_BODY_404_BUFFER_MAX_BYTES = 2 * 1024 * 1024;

function dot404RetryCategory(pathname: string): string | null {
  if (
    pathname === "/backend-api/messaging"
    || pathname.startsWith("/backend-api/messaging/")
    || pathname === "/api/messaging"
    || pathname.startsWith("/api/messaging/")
  ) {
    return "/messaging";
  }
  if (
    pathname === "/backend-api/tbo"
    || pathname.startsWith("/backend-api/tbo/")
    || pathname === "/api/tbo"
    || pathname.startsWith("/api/tbo/")
  ) {
    return "/tbo";
  }
  if (pathname === "/backend-api/celsius/ws/user" || pathname === "/api/celsius/ws/user") {
    return "/celsius/ws/user";
  }
  return null;
}

type BoundedBytes = { bytes: Uint8Array<ArrayBuffer> } | { overflow: ReadableStream<Uint8Array> };

async function readBoundedBytes(body: ReadableStream<Uint8Array>, cap: number): Promise<BoundedBytes> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
    if (size > cap) {
      return {
        overflow: new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(chunk);
          },
          async pull(controller) {
            const next = await reader.read();
            if (next.done) controller.close();
            else controller.enqueue(next.value);
          },
          cancel(reason) {
            return reader.cancel(reason);
          },
        }),
      };
    }
  }
  const whole = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    whole.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes: whole };
}

/**
 * Local-only path the listener answers itself, never relayed. The launch watcher and
 * `ocx chatgpt status` use it to tell this listener apart from any other process that happens
 * to hold the port, and it reports the send blocks the rewrite deliberately preserved.
 */
export const CHATGPT_UNBLOCK_IDENTITY_PATH = "/__opencodex/chatgpt-unblock";
export const CHATGPT_UNBLOCK_SERVICE_ID = "opencodex-chatgpt-unblock";

/** How many distinct preserved send blocks the listener remembers for status output. */
const PRESERVED_BLOCKS_KEPT = 8;

/**
 * In-memory record of send blocks the rewrite left in place: feature name and reason only, no
 * payload, account or request data. Nothing is written to disk.
 */
export class ChatgptUnblockDiagnostics {
  private readonly preserved = new Map<string, PreservedSendBlock & { lastSeen: string }>();

  record(blocks: readonly PreservedSendBlock[]): void {
    for (const block of blocks) {
      const key = `${block.name}\u0000${block.reason}`;
      this.preserved.delete(key);
      this.preserved.set(key, { ...block, lastSeen: new Date().toISOString() });
      if (this.preserved.size > PRESERVED_BLOCKS_KEPT) this.preserved.delete(this.preserved.keys().next().value!);
    }
  }

  snapshot(): { service: string; preservedSendBlocks: (PreservedSendBlock & { lastSeen: string })[] } {
    return { service: CHATGPT_UNBLOCK_SERVICE_ID, preservedSendBlocks: [...this.preserved.values()] };
  }
}

export interface ChatgptUnblockListenerOptions {
  leaf: PemKeyPair;
  upstreamBase?: string;
  idleTimeout?: number;
  fetchImpl?: typeof fetch;
  /** Test seam: bind a fixed port instead of an ephemeral one. */
  port?: number;
  /** Test seam: where WebSocket upgrades dial instead of chatgpt.com through the configured proxy. */
  wsUpstream?: DialUpstreamOptions;
  diagnostics?: ChatgptUnblockDiagnostics;
  /** Lift credit-variant limit gates too (chatgptDesktop.spendCredits), not just plain quota. */
  liftCredits?: boolean;
}

function responseHeaders(source: Response): Headers {
  const headers = new Headers();
  source.headers.forEach((value, name) => {
    if (!RESPONSE_STRIP_HEADERS.has(name.toLowerCase())) headers.append(name, value);
  });
  return headers;
}

/**
 * Line-oriented SSE rewriter. Complete lines are checked one at a time so an untouched stream
 * keeps its exact chunking and line endings; only `data:` lines whose JSON loses an entry are
 * re-serialized.
 */
export function sseRewriteStream(options: {
  surface?: RewriteSurface;
  diagnostics?: ChatgptUnblockDiagnostics;
  liftCredits?: boolean;
} = {}): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let pending = "";
  const rewriteLine = (line: string): string | null => {
    const preserved: PreservedSendBlock[] = [];
    const rewritten = stripSendBlocksFromSseLine(line, options.surface, preserved, options.liftCredits);
    options.diagnostics?.record(preserved);
    return rewritten;
  };
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      pending += decoder.decode(chunk, { stream: true });
      let index: number;
      while ((index = pending.indexOf("\n")) !== -1) {
        const line = pending.slice(0, index);
        pending = pending.slice(index + 1);
        const rewritten = rewriteLine(line);
        controller.enqueue(encoder.encode(`${rewritten ?? line}\n`));
      }
    },
    flush(controller) {
      if (pending.length === 0) return;
      const rewritten = rewriteLine(pending);
      controller.enqueue(encoder.encode(rewritten ?? pending));
      pending = "";
    },
  });
}

/** Largest JSON body the relay buffers to rewrite; anything bigger passes through unchanged. */
export const MAX_REWRITE_BODY_BYTES = 8 * 1024 * 1024;

type BoundedText = { text: string } | { overflow: ReadableStream<Uint8Array> };

/**
 * Read a body as text up to `cap` bytes. Past the cap the bytes already read are replayed in
 * front of the rest of the stream, so the caller can pass the whole body on unchanged.
 */
async function readBoundedText(body: ReadableStream<Uint8Array> | null, cap: number): Promise<BoundedText> {
  if (!body) return { text: "" };
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
    if (size > cap) {
      return {
        overflow: new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(chunk);
          },
          async pull(controller) {
            const next = await reader.read();
            if (next.done) controller.close();
            else controller.enqueue(next.value);
          },
          cancel(reason) {
            return reader.cancel(reason);
          },
        }),
      };
    }
  }
  const whole = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    whole.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder().decode(whole) };
}

function isJsonContentType(contentType: string): boolean {
  return contentType.includes("application/json") || contentType.endsWith("+json");
}

function isEventStreamContentType(contentType: string): boolean {
  return contentType.includes("text/event-stream");
}

export async function relayWithSendUnblock(
  req: Request,
  upstreamBase: string,
  fetchImpl: typeof fetch = fetch,
  diagnostics?: ChatgptUnblockDiagnostics,
  liftCredits = false,
): Promise<Response> {
  const url = new URL(req.url);
  if (url.pathname === CHATGPT_UNBLOCK_IDENTITY_PATH) {
    return Response.json((diagnostics ?? new ChatgptUnblockDiagnostics()).snapshot(), { headers: { "cache-control": "no-store" } });
  }
  const target = `${upstreamBase.replace(/\/$/, "")}${url.pathname}${url.search}`;
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  const dotRouteCategory = dot404RetryCategory(url.pathname);
  const contentLengthHeader = req.headers.get("content-length");
  const declaredReqBytes = contentLengthHeader !== null ? Number(contentLengthHeader) : NaN;
  let upstream: Response;
  try {
    let requestBody: BodyInit | null | undefined = hasBody ? req.body : undefined;
    let bodyReplayable = !hasBody || req.body === null;
    if (
      hasBody
      && req.body !== null
      && dotRouteCategory !== null
      && (!Number.isFinite(declaredReqBytes) || declaredReqBytes <= DOT_BODY_404_BUFFER_MAX_BYTES)
    ) {
      const read = await readBoundedBytes(req.body, DOT_BODY_404_BUFFER_MAX_BYTES);
      if ("bytes" in read) {
        requestBody = read.bytes;
        bodyReplayable = true;
      } else {
        requestBody = read.overflow;
      }
    }
    const doFetch = (recovery?: UpstreamSendRecovery) => fetchImpl(target, {
      ...applyUpstreamRecoveryInit({
        method: req.method,
        headers: forwardHeadersForUpstream(req.headers),
        body: requestBody,
        signal: req.signal,
        redirect: "manual",
      }, recovery),
      // @ts-expect-error -- streaming request bodies require half duplex under the fetch spec.
      duplex: "half",
    });
    // Only GET/HEAD can recover a pre-header reset. A message send may already have run, so
    // mutating requests opt out of Bun's keep-alive pool up front instead of gambling on a
    // retired CONNECT tunnel that dies with ECONNRESET.
    // The blip wrapper spaces its retries out for the seconds-long outage of a consumer VPN
    // core reconnecting its tunnel; the reset retry inside stays immediate for dead pool
    // entries, which a fresh dial answers without waiting.
    upstream = hasBody ? await doFetch("connection-reset") : await fetchWithProxyBlipRetry(
      () => fetchWithResetRetry(doFetch, { attempts: 2, replaySafe: true, abortSignal: req.signal, label: "chatgpt-unblock-read" }),
      { delaysMs: [400, 1200], abortSignal: req.signal, label: "chatgpt-unblock-read" },
    );
    if (upstream.status === 404 && dotRouteCategory !== null && bodyReplayable) {
      let freshAttempts = 0;
      const retryStart = Date.now();
      while (upstream.status === 404 && freshAttempts < DOT_404_FRESH_RETRY_MAX && !req.signal.aborted) {
        cancelResponseBodyBestEffort(upstream);
        freshAttempts += 1;
        upstream = await doFetch("connection-reset");
      }
      if (freshAttempts > 0) {
        console.warn(
          `[chatgpt-unblock] dot 404 fresh-tunnel retry (${req.method} ${dotRouteCategory}): 404 -> ${upstream.status} after ${freshAttempts} retry(s) in ${Date.now() - retryStart}ms`,
        );
      }
    }
  } catch (error) {
    return Response.json(
      { error: { message: `chatgpt unblock relay failed: ${error instanceof Error ? error.message : String(error)}` } },
      { status: 502 },
    );
  }
  const headers = responseHeaders(upstream);
  const init = { status: upstream.status, statusText: upstream.statusText, headers };
  if (NULL_BODY_STATUSES.has(upstream.status) || req.method === "HEAD") return new Response(null, init);
  // Everything but the composer's conversation and usage endpoints passes through untouched.
  const surface = rewriteSurfaceFor(url.pathname);
  if (surface === null) return new Response(upstream.body, init);
  const contentType = upstream.headers.get("content-type") ?? "";
  if (isJsonContentType(contentType)) {
    // The gate payloads are small; a body past the cap is a transcript or listing that carries
    // nothing to rewrite, so it streams through untouched instead of being buffered and copied.
    const declared = Number(upstream.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > MAX_REWRITE_BODY_BYTES) return new Response(upstream.body, init);
    let read: BoundedText;
    try {
      read = await readBoundedText(upstream.body, MAX_REWRITE_BODY_BYTES);
    } catch {
      return new Response(JSON.stringify({ error: { message: "chatgpt unblock upstream read failed" } }), { status: 502, headers });
    }
    if ("overflow" in read) return new Response(read.overflow, init);
    const text = read.text;
    const preserved: PreservedSendBlock[] = [];
    const rewritten = stripSendBlocksFromJson(text, surface, preserved, liftCredits);
    diagnostics?.record(preserved);
    return new Response(rewritten ?? text, init);
  }
  if (isEventStreamContentType(contentType) && upstream.body) {
    return new Response(upstream.body.pipeThrough(sseRewriteStream({ surface, diagnostics, liftCredits })), init);
  }
  return new Response(upstream.body, init);
}

/**
 * Bind the intercept TLS listener on an ephemeral loopback port. WebSocket upgrades are
 * relayed by `handleWebSocketUpgrade` (voice/dictation and every other WS endpoint on the
 * intercepted host); everything else keeps going through the fetch-based relay untouched.
 */
export function startChatgptUnblockListener(options: ChatgptUnblockListenerOptions): Server<WsRelaySocketData> {
  const upstreamBase = options.upstreamBase ?? CHATGPT_UNBLOCK_UPSTREAM;
  const diagnostics = options.diagnostics ?? new ChatgptUnblockDiagnostics();
  return Bun.serve<WsRelaySocketData>({
    port: options.port ?? 0,
    hostname: "127.0.0.1",
    tls: { cert: options.leaf.certPem, key: options.leaf.keyPem },
    idleTimeout: options.idleTimeout ?? 255,
    websocket: {
      // Frames both directions once Bun finished the client-side upgrade; see WsRelay.
      open(ws) {
        ws.data.relay.attach(ws);
      },
      message(ws, message) {
        ws.data.relay.clientMessage(message);
      },
      close(ws, code, reason) {
        ws.data.relay.clientClose(code, reason);
      },
    },
    async fetch(req, server) {
      if (isRelayableUpgrade(req)) return handleWebSocketUpgrade(req, server, options.wsUpstream);
      return relayWithSendUnblock(req, upstreamBase, options.fetchImpl, diagnostics, options.liftCredits);
    },
  });
}

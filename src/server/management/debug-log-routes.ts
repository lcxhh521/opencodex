/**
 * Debug log and debug-setting routes. Request logs and usage stay in logs-usage-routes.ts.
 */
import { getDebugLogEntries } from "../../lib/debug-log-buffer";
import { getInjectionDebugLogEntries } from "../../lib/injection-debug-log";
import {
  clearDebugSettings,
  clearDebugSetting,
  getDebugSettings,
  setDebugSettings,
  type DebugFlag,
} from "../../lib/debug-settings";
import { getUsageDebugLogEntries } from "../../usage/debug";
import { jsonResponse } from "../auth-cors";
import { readManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";
import type { ManagementContext } from "./context";
import { parseDebugLogQuery } from "./shared";

export async function handleDebugLogRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url } = ctx;
  if (url.pathname === "/api/debug" && req.method === "GET") {
    return jsonResponse(getDebugSettings());
  }

  if (url.pathname === "/api/debug/logs" && req.method === "GET") {
    const { after, limit } = parseDebugLogQuery(url);
    return jsonResponse(getDebugLogEntries({ after, limit }));
  }

  if (url.pathname === "/api/debug/usage-logs" && req.method === "GET") {
    const { after, limit } = parseDebugLogQuery(url);
    return jsonResponse(getUsageDebugLogEntries({ after, limit }));
  }

  if (url.pathname === "/api/claude/inbound-debug" && req.method === "GET") {
    const { getClaudeInboundDebugEntries } = await import("../../claude/inbound-debug");
    const { isClaudeDebugEnabled } = await import("../../lib/debug-settings");
    return jsonResponse({ enabled: isClaudeDebugEnabled(), entries: getClaudeInboundDebugEntries() });
  }

  if (url.pathname === "/api/debug/injection-logs" && req.method === "GET") {
    const { after, limit } = parseDebugLogQuery(url);
    return jsonResponse(getInjectionDebugLogEntries({ after, limit }));
  }

  if (url.pathname === "/api/debug" && req.method === "PUT") {
    let body: {
      debug?: unknown;
      usage?: unknown;
      injection?: unknown;
      claude?: unknown;
      cursorClientToolTrace?: unknown;
      reset?: unknown;
    };
    try { body = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    if (body.reset === true) return jsonResponse(clearDebugSettings());
    if (body.reset === "debug" || body.reset === "provider") return jsonResponse(clearDebugSetting("debug"));
    if (body.reset === "usage") return jsonResponse(clearDebugSetting("usage"));
    if (body.reset === "injection") return jsonResponse(clearDebugSetting("injection"));
    if (body.reset === "claude") return jsonResponse(clearDebugSetting("claude"));
    if (body.reset === "cursorClientToolTrace") {
      const { disarmCursorClientToolTrace } = await import("../../adapters/cursor/client-tool-trace");
      disarmCursorClientToolTrace();
      return jsonResponse(getDebugSettings());
    }
    const partial: Partial<Record<DebugFlag, boolean>> = {};
    for (const key of ["debug", "usage", "injection", "claude"] as const) {
      if (body[key] === undefined) continue;
      if (typeof body[key] !== "boolean") return jsonResponse({ error: `${key} must be a boolean` }, 400);
      partial[key] = body[key];
    }
    let traceUpdate: { arm: boolean; targetTool?: string } | undefined;
    if (body.cursorClientToolTrace !== undefined) {
      const rawTrace = body.cursorClientToolTrace;
      if (typeof rawTrace === "boolean") {
        traceUpdate = { arm: rawTrace };
      } else if (rawTrace && typeof rawTrace === "object" && !Array.isArray(rawTrace)) {
        const record = rawTrace as { arm?: unknown; targetTool?: unknown };
        if (typeof record.arm !== "boolean") {
          return jsonResponse({ error: "cursorClientToolTrace.arm must be a boolean" }, 400);
        }
        if (record.targetTool !== undefined) {
          const { isValidCursorClientToolTraceTarget } = await import("../../adapters/cursor/client-tool-trace");
          if (typeof record.targetTool !== "string" || !isValidCursorClientToolTraceTarget(record.targetTool)) {
            return jsonResponse({ error: "cursorClientToolTrace.targetTool must be 1..128 identifier chars" }, 400);
          }
          if (!record.arm) {
            return jsonResponse({ error: "cursorClientToolTrace.targetTool cannot be set when arm is false" }, 400);
          }
          traceUpdate = { arm: true, targetTool: record.targetTool.trim() };
        } else {
          traceUpdate = { arm: record.arm };
        }
      } else {
        return jsonResponse({ error: "cursorClientToolTrace must be a boolean or { arm: boolean, targetTool?: string }" }, 400);
      }
    }
    if (Object.keys(partial).length === 0 && traceUpdate === undefined) {
      return jsonResponse({ error: "provide debug/usage/injection/claude booleans, cursorClientToolTrace, or reset" }, 400);
    }
    if (traceUpdate) {
      const { armCursorClientToolTrace, disarmCursorClientToolTrace } = await import("../../adapters/cursor/client-tool-trace");
      if (traceUpdate.arm) armCursorClientToolTrace(traceUpdate.targetTool ? { targetTool: traceUpdate.targetTool } : undefined);
      else disarmCursorClientToolTrace();
    }
    // Turning capture off should also flush already-captured entries (privacy contract).
    if (partial.claude === false) {
      const { clearClaudeInboundDebug } = await import("../../claude/inbound-debug");
      clearClaudeInboundDebug();
    }
    return jsonResponse(Object.keys(partial).length > 0 ? setDebugSettings(partial) : getDebugSettings());
  }
  return null;
}

/**
 * PUT /api/native-integrations/claude. The other native toggles stay in native-integration-routes.ts.
 */
import { ConfigWritePublishedError } from "../../config/persist-unlocked";
import { ensureManagementClaudeIntercept, interceptStartRefusal } from "./claude-intercept-routes";
import { commitClaudeCodeBlock } from "../../claude/claude-code-block";
import { saveConfigPreservingClaudeCode } from "../../config";
import { jsonResponse } from "../auth-cors";
import { readManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";
import {
  claudeCodeEnabled,
  commitNativeDecision,
  type NativeDecisionContext,
  type NativeToggleEnvelope,
} from "./native-integration-routes";

export async function handleNativeClaudeToggleRoute(ctx: NativeDecisionContext): Promise<Response | null> {
  const { req, url, config, deps } = ctx;
  if (url.pathname === "/api/native-integrations/claude" && req.method === "PUT") {
    let body: { enabled?: unknown };
    try {
      body = await readManagementJsonBody(req);
    } catch (error) {
      rethrowManagementBodyTooLarge(error);
      return jsonResponse({ error: "invalid JSON body" }, 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.enabled !== "boolean") {
      return jsonResponse({ error: "enabled must be a boolean" }, 400);
    }

    const enabled = body.enabled;
    let changed = false;
    const decisionRefusal = await commitNativeDecision(ctx, "claude", enabled, () => {
      changed = claudeCodeEnabled(config) !== enabled;
      if (!changed) return true;

      /*
       * Same block writer as PUT /api/claude-code: it stamps the migration sentinel.
       * Toggling Claude ON is one of the two ways a block gets CREATED, so without the
       * sentinel the next startServer would silently convert a user's Auto auth mode into
       * a sticky manual subscription — a failure that surfaces nowhere near this route.
       */
      // Kept so a failed save leaves the shared in-memory config matching disk: otherwise a
      // retry on the same object would read the unsaved value, take the repeated-OFF branch
      // and prune agents while the persisted integration is still on.
      const previousBlock = config.claudeCode === undefined ? undefined : structuredClone(config.claudeCode);
      commitClaudeCodeBlock(config, { ...(config.claudeCode ?? {}), enabled });

      /*
       * `deps.` first: ManagementApiDeps carries this seam so route tests with an
       * in-memory fixture cannot overwrite the developer's real OPENCODEX_HOME.
       */
      const persist = deps.saveConfigPreservingClaudeCode ?? saveConfigPreservingClaudeCode;
      try {
        persist(config);
      } catch (error) {
        // A published write already put the new value on disk; only an unpublished one rolls back.
        if (!(error instanceof ConfigWritePublishedError)) {
          if (previousBlock === undefined) delete config.claudeCode;
          else config.claudeCode = previousBlock;
        }
        throw error;
      }
      return true;
    });
    if (decisionRefusal) return decisionRefusal;
    if (!changed) {
      // Repeated OFF also prunes definitions left by older versions.
      if (!enabled) await ctx.syncClaudeAgentDefsBestEffort?.();
      return jsonResponse({
        ok: true, clientId: "claude", changed: false,
        state: enabled ? "current" : "absent", desiredEnabled: enabled,
        message: enabled ? "Claude inbound is already on" : "Claude inbound is already off",
      } satisfies NativeToggleEnvelope);
    }

    /*
     * The generated ~/.claude/agents/ocx-*.md definitions route through this proxy; a
     * native Claude Code session that still loads them after OFF follows their
     * placeholder model (issue #7968). Prune them now instead of waiting for a later
     * launch or startup sync; the disabled reconcile removes only marker-owned regular
     * files and needs no model discovery. ON keeps its existing launch/startup sync.
     */
    if (!enabled) await ctx.syncClaudeAgentDefsBestEffort?.();

    let interceptReason = enabled && interceptStartRefusal(ctx) ? "intercept_start_forbidden" : null;
    if (enabled && !interceptReason) {
      const outcome = await ensureManagementClaudeIntercept(ctx);
      if (!outcome.ok) interceptReason = outcome.reason;
    }

    return jsonResponse({
      ok: true, clientId: "claude", changed: true,
      state: enabled ? "current" : "absent",
      desiredEnabled: enabled,
      message: enabled ? "Claude inbound enabled" : "Claude inbound disabled",
      interceptReason,
    } satisfies NativeToggleEnvelope);
  }
  return null;
}

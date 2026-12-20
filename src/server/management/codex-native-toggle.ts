/**
 * Codex native integration toggle.
 */
import { readRuntimePort } from "../../config/process-state";
import { jsonResponse } from "../auth-cors";
import { readManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";
import type { NativeDecisionContext, NativeToggleEnvelope } from "./native-integration-routes";
import { refusal, commitNativeDecision, rememberCodexToggle } from "./native-integration-routes";

/**
 * One Codex change at a time, for the same reason Grok has this: the guard
 * stands BEFORE the first await, or two concurrent PUTs both pass it while their
 * bodies are still parsing.
 */
let codexToggleFlight: Promise<Response> | null = null;

/**
 * Turn native Codex routing on or off.
 *
 * THE PROXY STAYS UP. Turning Codex off is not `ocx stop`: other clients keep
 * routing through this process, `/healthz` keeps answering, and only Codex goes
 * back to its own path. That is the entire point of having a per-client switch
 * rather than a kill switch, and it is why this route restores rather than
 * stopping anything.
 *
 * Two writes, in this order:
 *   1. persist the desired state, so the decision survives the next `ocx start`;
 *   2. converge the artifacts to match it.
 *
 * Intent first is deliberate. If the process dies between them, the next start
 * reads the persisted intent and converges — whereas converging first and dying
 * would leave artifacts the next start silently undoes.
 */
export async function handleCodexToggle(ctx: NativeDecisionContext): Promise<Response> {
  const { req } = ctx;
  if (codexToggleFlight) {
    return refusal(409, "codex", "config_busy",
      "Another Codex change is already in flight. Nothing was written — try again in a moment.");
  }
  codexToggleFlight = (async (): Promise<Response> => {
    let body: { enabled?: unknown };
    try {
      body = await readManagementJsonBody(req);
    } catch (error) {
      rethrowManagementBodyTooLarge(error);
      return jsonResponse({ error: "invalid JSON body" }, 400);
    }
    if (typeof body.enabled !== "boolean") {
      return jsonResponse({ error: "enabled must be a boolean" }, 400);
    }
    const enabled = body.enabled;

    const { setCodexIntegrationEnabled } = await import("../../codex/desired-state");
    let decisionResult!: ReturnType<typeof setCodexIntegrationEnabled>;
    /*
     * `missing` does not block the switch — see the Grok route for the reasoning.
     * A user with no config file yet still gets the artifact change; what they
     * lose is durability across a restart, and the envelope says so rather than
     * implying the switch failed.
     */
    const decisionRefusal = await commitNativeDecision(ctx, "codex", enabled, () => {
      decisionResult = setCodexIntegrationEnabled(enabled);
      if (!decisionResult.ok && decisionResult.reason !== "missing") {
        return refusal(
          decisionResult.retryable ? 409 : 500,
          "codex",
          decisionResult.retryable ? "config_busy" : "write_failed",
          decisionResult.message,
        );
      }
      return decisionResult.ok;
    });
    if (decisionRefusal) return decisionRefusal;
    const persisted = decisionResult;
    const durable = persisted.ok;

    if (enabled) {
      // The port this process actually BOUND, not what config.json last recorded.
      // A stale config port would inject a base_url pointing at nothing — the
      // same trap `runGrokApplyFlight` documents below.
      const runtime = (ctx.deps.readRuntimePort ?? readRuntimePort)(process.pid);
      const port = runtime?.port ?? ctx.config.port;
      const { syncModelsToCodex } = await import("../../codex/sync");
      const applied = await syncModelsToCodex(port);
      if (applied.status === "skipped") {
        return jsonResponse({
          ok: true, clientId: "codex", connections: "/api/connections", changed: durable && persisted.status === "committed",
          state: rememberCodexToggle(true, "absent"),
          desiredEnabled: enabled,
          message: "Codex integration is OFF; enable did not change Codex.",
          reason: "apply_incomplete",
        } satisfies NativeToggleEnvelope);
      }
      return jsonResponse({
        ok: true, clientId: "codex", connections: "/api/connections", changed: durable && persisted.status === "committed",
        state: rememberCodexToggle(true, applied.ok ? "current" : "absent"),
        desiredEnabled: enabled,
        message: applied.ok
          ? "Codex now routes through opencodex"
          : `Codex intent saved, but applying it did not complete: ${applied.message}`,
        ...(applied.ok
          ? (durable ? {} : { reason: "not_durable" })
          : { reason: "apply_incomplete" }),
      } satisfies NativeToggleEnvelope);
    }

    // OFF. Restore the native path; the proxy keeps serving every other client.
    if (durable && persisted.status === "unchanged") {
      const { classifyNativeRoutedResidue } = await import("../../codex/native-residue");
      if (classifyNativeRoutedResidue().kind === "clean") {
        rememberCodexToggle(false, "absent");
        return jsonResponse({
          ok: true, clientId: "codex", connections: "/api/connections", changed: false, state: "absent", desiredEnabled: false,
          message: "Codex integration is already OFF and native; no Codex files changed.",
        } satisfies NativeToggleEnvelope);
      }
    }
    const { restoreNativeCodexAsync } = await import("../../codex/inject");
    const { OCX_NATIVE_REPLAY_RECOVERY_NOTE } = await import("../../responses/compaction");
    const restored = await restoreNativeCodexAsync({ revalidateDesiredState: true });
    return jsonResponse({
      ok: true, clientId: "codex", connections: "/api/connections", changed: durable && persisted.status === "committed",
      state: rememberCodexToggle(false, restored.success ? "absent" : "unsafe"),
      desiredEnabled: enabled,
      message: restored.success
        ? `Codex restored to its native path; the proxy is still serving other clients. ${OCX_NATIVE_REPLAY_RECOVERY_NOTE}`
        : `Codex intent saved, but restoring the native path did not complete: ${restored.message}`,
      ...(restored.success
        ? (durable ? {} : { reason: "not_durable" })
        : { reason: "restore_incomplete" }),
      artifacts: restored.artifacts,
    } satisfies NativeToggleEnvelope);
  })();
  try {
    return await codexToggleFlight;
  } finally {
    codexToggleFlight = null;
  }
}


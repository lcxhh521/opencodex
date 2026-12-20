/**
 * Optimistic plan confirmation for client-integration writes.
 * Route dispatch stays in integration-routes.ts.
 */
import { jsonResponse } from "../auth-cors";
import type { ExportModelNames } from "../../clients/config-export/model-names";
import { previewIntegration, type IntegrationMutationPlan, type IntegrationPlanOperation, type PreviewRequest } from "../../integrations/mutation-plan";
import type { IntegrationClientId } from "../../integrations/registry";
import type { IntegrationStateStore } from "../../integrations/store";
import type { CoordinatedIntegrationOptions, WriteRefused } from "../../integrations/writer";
import type { ManagementContext } from "./context";
import { exportSnapshotIdentity } from "./model-rows";
import { buildIntegrationPreviewInput } from "./integration-routes";


/**
 * No cached model roster, so there is nothing honest to plan against.
 *
 * Answered as a bounded refusal rather than by gathering one: discovery refreshes credentials and
 * writes the provider cache, and a preview that did either would be a write wearing a read's name.
 * The caller opens the models view or performs the mutation directly.
 */
export function previewUnavailableResponse(ctx: ManagementContext): Response {
  return jsonResponse({
    error: "no model roster is cached yet, so this change cannot be planned",
    code: "integration_preview_unavailable",
  }, 409, ctx.req, ctx.config);
}

/**
 * A confirmed plan, or a reason the request cannot carry one.
 *
 * Both fields or neither. A half-bound request is rejected rather than quietly treated as
 * unbound, because dropping one half would answer 200 to a caller who believed their
 * confirmation was being checked.
 */
export function planBindingOf(
  body: Record<string, unknown>,
): { operation: IntegrationPlanOperation; fingerprint: string } | "none" | "half" | "unknown-operation" {
  const { operation, planFingerprint } = body;
  if (operation === undefined && planFingerprint === undefined) return "none";
  if (operation === undefined || typeof planFingerprint !== "string" || planFingerprint.length === 0) return "half";
  if (operation !== "apply" && operation !== "overwrite" && operation !== "disable" && operation !== "restore") {
    return "unknown-operation";
  }
  return { operation, fingerprint: planFingerprint };
}

export function halfBoundResponse(ctx: ManagementContext): Response {
  return jsonResponse({
    error: "operation and planFingerprint must be sent together",
    code: "invalid_preview_binding",
  }, 400, ctx.req, ctx.config);
}

/**
 * Re-plan and compare before the mutation runs.
 *
 * The fingerprint is an optimistic token, never authorization: management authentication and
 * every ownership rule still apply. What it adds is that a confirmation stops meaning anything
 * the moment the state it described moved, and the refusal carries a fresh plan so the operator
 * decides again against what is true now.
 */
export function stalePlanGuard(
  clientId: IntegrationClientId,
  ctx: ManagementContext,
  store: IntegrationStateStore,
  request: PreviewRequest,
  fingerprint: string,
  capturedIdentity: string | null,
  droidReasoningDefaults?: Record<string, string>,
  modelNames?: ExportModelNames,
): {
  revalidate: NonNullable<CoordinatedIntegrationOptions["revalidate"]>;
  response: () => Response | null;
} {
  let stale: IntegrationMutationPlan | "unavailable" | null = null;
  return {
    revalidate: async frozen => {
      /*
       * Plan the coordinator's OWN frozen input, never a freshly built one. Rebuilding here let
       * the check validate against one roster while the mutation wrote from another, because an
       * ordinary load can replace the snapshot at any time and nothing serialises that against
       * this lock. The captured identity is verified separately, so a replacement is detected
       * without ever swapping the roster this mutation is about to use.
       */
      if (exportSnapshotIdentity(ctx.config) !== capturedIdentity) {
        const refreshed = await buildIntegrationPreviewInput(clientId, ctx, store, droidReasoningDefaults, modelNames);
        stale = refreshed === null ? "unavailable" : previewIntegration(refreshed.input, request);
        return { ok: false, reason: "conflict", state: "conflict", clientId, message: "the model roster changed while confirming" };
      }
      const plan = previewIntegration(frozen, request);
      if (plan.canApply && plan.fingerprint === fingerprint) return null;
      stale = plan;
      return { ok: false, reason: "conflict", state: plan.state, clientId, message: "that confirmation no longer describes this file" };
    },
    response: () => {
      if (stale === null) return null;
      if (stale === "unavailable") return previewUnavailableResponse(ctx);
      return jsonResponse({
        error: "integration preview is stale",
        code: "integration_preview_stale",
        plan: stale,
      }, 409, ctx.req, ctx.config);
    },
  };
}


export function writerFailureResponse(
  clientId: IntegrationClientId,
  /*
   * The writer's own refusal type, not a structural echo of it.
   *
   * A local shape with an optional `message` accepted a refusal that had lost
   * its message on the way here, which is exactly how the drift branch shipped
   * without one. `WriteRefused` requires it, so the compiler now objects.
   */
  result: WriteRefused,
  ctx: ManagementContext,
): Response {
  /*
   * Routed by `reason`, never by `state` (006 §5). A `write_failed` that
   * happens to occur while the file is in a `conflict` state is still a write
   * failure, and mapping on state first silently dropped its message,
   * snapshotPath, and residual — the recovery information the flag exists to
   * carry (A-gate round 5, blocker 3).
   */
  const recovery = {
    message: result.message,
    ...(result.snapshotPath ? { snapshotPath: result.snapshotPath } : {}),
    ...(result.residual ? { residual: true } : {}),
  };

  if (result.reason === "unsafe" || result.reason === "copilot_linked_sessions"
    || result.reason === "copilot_active_models" || result.reason === "copilot_unsafe_settings") {
    return jsonResponse({
      error: "integration config is unsafe",
      code: "integration_unsafe",
      clientId, state: result.state, reason: result.reason, ...recovery,
    }, 409, ctx.req, ctx.config);
  }
  if (result.reason === "conflict") {
    return jsonResponse({
      error: "integration config conflicts with ownership record",
      code: "integration_conflict",
      clientId, state: result.state, reason: result.reason, ...recovery,
    }, 409, ctx.req, ctx.config);
  }
  if (result.reason === "drift_requires_confirm") {
    return jsonResponse({
      error: "restore requires drift confirmation",
      code: "integration_drift_confirmation_required",
      clientId, state: result.state, reason: result.reason, ...recovery,
    }, 409, ctx.req, ctx.config);
  }
  if (result.reason === "snapshot_expired") {
    return jsonResponse({
      error: "integration snapshot expired",
      code: "integration_snapshot_expired",
      clientId, state: result.state, reason: result.reason, ...recovery,
    }, 410, ctx.req, ctx.config);
  }
  // not_installed, non_loopback, write_failed — always carry recovery fields.
  return jsonResponse({
    error: "integration mutation failed",
    code: "integration_mutation_failed",
    clientId, state: result.state, reason: result.reason, ...recovery,
  }, 500, ctx.req, ctx.config);
}

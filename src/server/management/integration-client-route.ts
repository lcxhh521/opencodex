/**
 * One client integration read or toggle.
 */
import { dirname } from "node:path";
import { LinkApplyBusyError, withLinkApply } from "../../client/link-home";
import { hermesRequestScope } from "./hermes-profile-routes";
import { isIntegrationClientId } from "../../integrations/registry";
import { detectRaycast } from "../../integrations/raycast-detect";
import { readIntegrationState, readOwnedDroidReasoningDefaults } from "../../integrations/state";
import { droidReasoningModels, validateDroidReasoningDefaults } from "../../clients/config-export";
import { applyIntegrationCoordinated, disableIntegrationCoordinated, overwriteIntegrationCoordinated } from "../../integrations/writer";
import { IntegrationWriterLockBusyError } from "../../integrations/writer-lock";
import { IntegrationMutationBusyError, runIntegrationMutationFlight } from "../../integrations/mutation-flight";
import { jsonResponse } from "../auth-cors";
import { isRouteClientId } from "../../link/route-intent";
import { prepareHomeIntegrationDecision, recordHomeIntegrationDecision } from "./home-integration-decision";
import type { IntegrationStateEnvelope, IntegrationToggleEnvelope } from './integration-routes';
import { decodeClientPath, invalidClientResponse, buildIntegrationWriteInput, integrationStore, raycastDetectTestHook, internalErrorResponse, readJsonBody, isPlainRecord, readDroidReasoningDefaults, readModelNames, planBindingOf, halfBoundResponse, buildIntegrationPreviewInput, previewUnavailableResponse, integrationMutationTestHooks, scopedFlightKey, invalidDroidDefaultsResponse, stalePlanGuard, hermesBoundaryRefusal, writerFailureResponse, pathOverrides } from './integration-routes';
import type { ManagementContext } from "./context";
import { exportSnapshotIdentity } from "./model-rows";
import { previewIntegration, type IntegrationPlanOperation } from "../../integrations/mutation-plan";

export async function handleIntegrationClientRoute(ctx: ManagementContext): Promise<Response | null> {
  const { req, url } = ctx;
  if (req.method !== "GET" && req.method !== "PUT") return null;
  const requestedClient = decodeClientPath(url.pathname);
  if (requestedClient === null) return null;
  if (!isIntegrationClientId(requestedClient)) return invalidClientResponse(ctx);
  // Canonical Aside paths are owned above. Never decode an alternate spelling
  // into the legacy single-account writer or bypass profile policy/guards.
  if (requestedClient === "aside") {
    return jsonResponse({ error: "Use the canonical Aside profile path", code: "invalid_aside_profile_path" }, 400, req, ctx.config);
  }

  if (req.method === "GET") {
    try {
      const input = await buildIntegrationWriteInput(requestedClient, ctx, integrationStore(ctx));
      const state = readIntegrationState(input);
      const scope = hermesRequestScope(req);
      // Detection runs only for the client that needs it: `defaults` is a
      // process spawn, and no other client's read should pay for it.
      const envelope: IntegrationStateEnvelope = requestedClient === "raycast"
        ? { ...state, raycast: (raycastDetectTestHook ?? detectRaycast)() }
        : requestedClient === "droid"
          ? {
              ...state,
              droidReasoning: {
                models: droidReasoningModels(input.models),
                defaults: readOwnedDroidReasoningDefaults(input),
              },
            }
          : scope ? { ...state, hermesProfile: scope.profile.name } : state;
      return jsonResponse(envelope, 200, req, ctx.config);
    } catch (error) {
      return internalErrorResponse(error, ctx);
    }
  }

  const parsed = await readJsonBody(ctx);
  if (parsed instanceof Response) return parsed;
  if (!isPlainRecord(parsed) || typeof parsed.enabled !== "boolean") {
    return jsonResponse({
      error: "enabled must be a boolean",
      code: "invalid_enabled",
    }, 400, req, ctx.config);
  }
  if (parsed.overwriteConflict !== undefined && typeof parsed.overwriteConflict !== "boolean") {
    return jsonResponse({
      error: "overwriteConflict must be a boolean",
      code: "invalid_overwrite_conflict",
    }, 400, req, ctx.config);
  }
  /*
   * Rejected rather than ignored. Disabling a block we do not own is precisely
   * the deletion this subsystem exists to prevent, so a caller sending this
   * combination has misunderstood the field, and silently dropping it would
   * answer 200 for a request whose intent we refused.
   */
  if (parsed.overwriteConflict === true && parsed.enabled === false) {
    return jsonResponse({
      error: "overwriteConflict applies only to enabling an integration",
      code: "invalid_overwrite_conflict",
    }, 400, req, ctx.config);
  }

  const requestedOperation: IntegrationPlanOperation = parsed.enabled
    ? (parsed.overwriteConflict === true ? "overwrite" : "apply")
    : "disable";
  const droidDefaults = readDroidReasoningDefaults(ctx, parsed, requestedClient, requestedOperation);
  if (droidDefaults instanceof Response) return droidDefaults;
  const modelNames = readModelNames(ctx, parsed, requestedClient, requestedOperation);
  if (modelNames instanceof Response) return modelNames;
  const binding = planBindingOf(parsed);
  if (binding === "half") return halfBoundResponse(ctx);
  if (binding === "unknown-operation" || (binding !== "none" && binding.operation !== requestedOperation)) {
    // A confirmation that names a different operation than the request performs is not a
    // confirmation of this request.
    return jsonResponse({
      error: "operation does not match the requested change",
      code: "invalid_preview_operation",
    }, 400, req, ctx.config);
  }

  try {
    // The toggle is the Home's decision (home-integration-decision.ts): Children's defaults are
    // saved first, an unreadable route-intent.json refuses while nothing has changed, and the
    // result is recorded below. A selected Hermes profile is not the Home's client.
    const recordsDecision = ctx.config.runtimeRole !== "client" && isRouteClientId(requestedClient) && !hermesRequestScope(req)?.resolvedPaths;
    const boundToggle = binding === "none"
      ? null
      : await buildIntegrationPreviewInput(requestedClient, ctx, integrationStore(ctx), droidDefaults, modelNames);
    if (binding !== "none" && boundToggle === null) return previewUnavailableResponse(ctx);
    if (boundToggle && integrationMutationTestHooks?.afterBoundSnapshot) await integrationMutationTestHooks.afterBoundSnapshot();
    /*
     * A bound request is built from the same passive roster the guard re-plans against, and an
     * unbound one keeps its existing refreshing path. Building the refreshing input first would
     * have had the mutation and its own confirmation check disagree about the roster by
     * construction, which is the disagreement this binding exists to detect.
     */
    if (boundToggle && exportSnapshotIdentity(ctx.config) !== boundToggle.identity) {
      const current = buildIntegrationPreviewInput(requestedClient, ctx, integrationStore(ctx), droidDefaults, modelNames);
      return current === null ? previewUnavailableResponse(ctx) : jsonResponse({
        error: "integration preview is stale", code: "integration_preview_stale",
        plan: previewIntegration(current.input, { operation: requestedOperation }),
      }, 409, req, ctx.config);
    }
    const response = await runIntegrationMutationFlight(
      requestedClient,
      scopedFlightKey(ctx, `${requestedOperation}:modelNames:${modelNames ?? "omitted"}:binding:${binding === "none" ? "unbound" : JSON.stringify([binding.fingerprint, boundToggle?.identity])}:defaults:${JSON.stringify(droidDefaults ?? null)}`),
      integrationMutationTestHooks?.io?.now ?? Date.now,
      async () => {
        const apply = async () => {
          if (recordsDecision) {
            const refused = prepareHomeIntegrationDecision(ctx, requestedClient);
            if (refused) return refused;
          }
          const input = boundToggle
            ? boundToggle.input
            : await buildIntegrationWriteInput(requestedClient, ctx, integrationStore(ctx), droidDefaults, modelNames);
          if (droidDefaults !== undefined) {
            const invalid = validateDroidReasoningDefaults(input.models, droidDefaults);
            if (invalid) return invalidDroidDefaultsResponse(ctx, invalid);
          }
          const guard = binding === "none" ? null : stalePlanGuard(
            requestedClient,
            ctx,
            integrationStore(ctx),
            { operation: binding.operation },
            binding.fingerprint,
            boundToggle === null ? null : boundToggle.identity,
            droidDefaults,
            modelNames,
          );
          const options = {
            lockSeams: integrationMutationTestHooks?.lockSeams,
            ...(guard ? { revalidate: guard.revalidate } : {}),
            guard: () => hermesBoundaryRefusal(ctx),
          };
          const pending = !parsed.enabled ? disableIntegrationCoordinated(input, options)
            : parsed.overwriteConflict === true ? overwriteIntegrationCoordinated(input, options)
            : applyIntegrationCoordinated(input, options);
          // Coordinators freeze their input synchronously before returning the promise.
          integrationMutationTestHooks?.afterWriterStart?.();
          const result = await pending;
          const stale = guard?.response();
          if (stale) return stale;
          if (!result.ok) return writerFailureResponse(requestedClient, result, ctx);
          let advisorMcp: unknown;
          if (!integrationMutationTestHooks?.io && !hermesRequestScope(req)) {
            try {
              const { isAdvisorMcpClientId, reconcileAdvisorMcpForRoutedClient } =
                await import("../../advisor/client-mcp");
              if (isAdvisorMcpClientId(requestedClient)) {
                const overrides = pathOverrides();
                const customStore = integrationMutationTestHooks?.store;
                const mcpOptions = {
                  ...(overrides.home ? { homeDir: overrides.home } : {}),
                  ...(overrides.env ? { env: overrides.env } : {}),
                  ...(customStore ? { configDir: dirname(customStore.root) } : {}),
                };
                advisorMcp = reconcileAdvisorMcpForRoutedClient(
                  requestedClient,
                  parsed.enabled === true,
                  ctx.config,
                  mcpOptions,
                );
              }
            } catch (error) {
              // Optional Advisor MCP reconciliation must degrade without interrupting a committed
              // Routing change or skipping Home route-intent recording below.
              advisorMcp = {
                ok: false,
                changed: false,
                error: error instanceof Error ? error.message : String(error),
              };
            }
          }
          const envelope: IntegrationToggleEnvelope = advisorMcp === undefined
            ? (result satisfies IntegrationToggleEnvelope)
            : { ...(result satisfies IntegrationToggleEnvelope), advisorMcp };
          const toggled = jsonResponse(envelope, 200, req, ctx.config);
          return recordsDecision ? recordHomeIntegrationDecision(ctx, requestedClient, toggled, () => ({ enabled: parsed.enabled === true,
            ...(modelNames !== undefined && (requestedClient === "hermes" || requestedClient === "commandcode") ? { modelNames } : {}) })) : toggled;
        };
        return recordsDecision ? withLinkApply(apply) : apply();
      },
    );
    return jsonResponse(await response.clone().json(), response.status, req, ctx.config);
  } catch (error) {
    if (error instanceof IntegrationMutationBusyError || error instanceof IntegrationWriterLockBusyError || error instanceof LinkApplyBusyError) {
      return jsonResponse({
        error: "integration mutation busy",
        code: "integration_mutation_busy",
        clientId: requestedClient,
      }, 409, req, ctx.config);
    }
    return internalErrorResponse(error, ctx);
  }

}

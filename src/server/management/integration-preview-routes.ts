/**
 * Integration preview and restore routes.
 */
import { LinkApplyBusyError, withLinkApply } from "../../client/link-home";
import { asideRestoreResponse } from "./aside-profile-routes";
import { hermesRequestScope } from "./hermes-profile-routes";
import { INTEGRATION_CLIENT_IDS, type IntegrationClientId } from "../../integrations/registry";
import { validateDroidReasoningDefaults } from "../../clients/config-export";
import { restoreIntegrationCoordinated, type IntegrationRestoreInput } from "../../integrations/writer";
import { IntegrationWriterLockBusyError } from "../../integrations/writer-lock";
import { IntegrationMutationBusyError, runIntegrationMutationFlight } from "../../integrations/mutation-flight";
import { jsonResponse } from "../auth-cors";
import { isRouteClientId } from "../../link/route-intent";
import { prepareHomeIntegrationDecision, recordHomeIntegrationDecision } from "./home-integration-decision";
import type { IntegrationRestoreEnvelope } from "./integration-routes";
import type { ManagementContext } from "./context";
import { asideOptions, readDroidReasoningDefaults, readModelNames, invalidDroidDefaultsResponse, scopedFlightKey, hermesBoundaryRefusal, writerFailureResponse, ownedIntent, integrationMutationTestHooks } from "./integration-routes";
import { exportSnapshotIdentity } from "./model-rows";
import { previewIntegration } from "../../integrations/mutation-plan";
import { readJsonBody, restoreClientScopeResponse, invalidClientResponse, planBindingOf, halfBoundResponse, stalePlanGuard, previewUnavailableResponse, buildIntegrationPreviewInput, buildIntegrationWriteInput, internalErrorResponse, integrationStore, isPlainRecord, outsideHermesScope } from "./integration-routes";

export async function handleIntegrationPreviewRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps } = ctx;
  const profileOptions = asideOptions(ctx);
  if (url.pathname === "/api/client-integrations/preview") {
    if (req.method !== "POST") return null;
    const parsed = await readJsonBody(ctx);
    if (parsed instanceof Response) return parsed;
    if (!isPlainRecord(parsed)) {
      return jsonResponse({ error: "preview body must be an object", code: "invalid_preview_body" }, 400, req, ctx.config);
    }
    const previewClient = parsed.clientId;
    if (typeof previewClient !== "string"
      || !(INTEGRATION_CLIENT_IDS as readonly string[]).includes(previewClient)) {
      return invalidClientResponse(ctx);
    }
    /*
     * Aside is a set of profiles, not one file, and every mutation it has requires a profile. A
     * plan built here would describe the legacy single-account location and no bound mutation
     * would accept it, so an operator could confirm something nothing can carry out. The canonical
     * per-profile preview answers this question properly, and the mutation routes already refuse
     * the unscoped spelling the same way.
     */
    if (previewClient === "aside") {
      return jsonResponse({ error: "Use the canonical Aside profile path", code: "invalid_aside_profile_path" }, 400, req, ctx.config);
    }
    if (outsideHermesScope(ctx, previewClient as IntegrationClientId)) {
      return jsonResponse({ error: "A Hermes profile plan must name the Hermes client", code: "invalid_hermes_profile" }, 400, req, ctx.config);
    }
    const operation = parsed.operation;
    if (operation !== "apply" && operation !== "overwrite" && operation !== "disable") {
      return jsonResponse({
        error: "operation must be apply, overwrite or disable",
        code: "invalid_preview_operation",
      }, 400, req, ctx.config);
    }
    const droidDefaults = readDroidReasoningDefaults(ctx, parsed, previewClient, operation);
    if (droidDefaults instanceof Response) return droidDefaults;
    const modelNames = readModelNames(ctx, parsed, previewClient, operation);
    if (modelNames instanceof Response) return modelNames;
    try {
      const captured = await buildIntegrationPreviewInput(
        previewClient as IntegrationClientId, ctx, integrationStore(ctx), droidDefaults, modelNames,
      );
      if (!captured) return previewUnavailableResponse(ctx);
      if (droidDefaults !== undefined) {
        const invalid = validateDroidReasoningDefaults(captured.input.models, droidDefaults);
        if (invalid) return invalidDroidDefaultsResponse(ctx, invalid);
      }
      return jsonResponse(previewIntegration(captured.input, { operation }), 200, req, ctx.config);
    } catch (error) {
      return internalErrorResponse(error, ctx);
    }
  }

  if (url.pathname === "/api/client-integrations/restore/preview" || url.pathname === "/api/client-integrations/commandcode/restore/preview") {
    if (req.method !== "POST") return null;
    const parsed = await readJsonBody(ctx);
    if (parsed instanceof Response) return parsed;
    if (isPlainRecord(parsed)) {
      const naming = readModelNames(ctx, parsed, "", "restore");
      if (naming instanceof Response) return naming;
    }
    if (!isPlainRecord(parsed) || typeof parsed.opId !== "string" || parsed.opId.trim().length === 0) {
      return jsonResponse({ error: "opId must be a non-empty string", code: "invalid_op_id" }, 400, req, ctx.config);
    }
    if (parsed.confirmDrift !== undefined && typeof parsed.confirmDrift !== "boolean") {
      return jsonResponse({ error: "confirmDrift must be a boolean", code: "invalid_confirm_drift" }, 400, req, ctx.config);
    }
    const opId = parsed.opId.trim();
    const scopeResponse = restoreClientScopeResponse(ctx, opId, parsed.expectedClientId, url.pathname === "/api/client-integrations/commandcode/restore/preview" ? "commandcode" : undefined);
    if (scopeResponse) return scopeResponse;
    try {
      const store = integrationStore(ctx);
      const operation = store.findOperation(opId);
      /*
       * Answered as "not found" rather than by reading the row back to the caller. A preview is
       * reached before any confirmation, so it is the cheapest place to probe journal contents,
       * and it declines to be one.
       */
      if (!operation || outsideHermesScope(ctx, operation.clientId)) {
        return jsonResponse({
          error: "integration operation not found",
          code: "integration_operation_not_found",
          opId,
        }, 404, req, ctx.config);
      }
      // Same rule, decided after the row is found so an unscoped undo of an Aside operation is
      // refused for what it is rather than answered as a missing operation.
      if (operation.clientId === "aside") {
        return jsonResponse({ error: "Use the canonical Aside profile path", code: "invalid_aside_profile_path" }, 400, req, ctx.config);
      }
      const captured = await buildIntegrationPreviewInput(operation.clientId, ctx, store);
      if (!captured) return previewUnavailableResponse(ctx);
      const plan = previewIntegration(captured.input, {
        operation: "restore",
        opId,
        confirmDrift: parsed.confirmDrift ?? false,
      });
      return jsonResponse(plan, 200, req, ctx.config);
    } catch (error) {
      return internalErrorResponse(error, ctx);
    }
  }

  if (url.pathname === "/api/client-integrations/restore" || url.pathname === "/api/client-integrations/commandcode/restore") {
    if (req.method !== "POST") return null;
    const parsed = await readJsonBody(ctx);
    if (parsed instanceof Response) return parsed;
    if (isPlainRecord(parsed)) {
      const naming = readModelNames(ctx, parsed, "", "restore");
      if (naming instanceof Response) return naming;
    }
    if (!isPlainRecord(parsed) || typeof parsed.opId !== "string" || parsed.opId.trim().length === 0) {
      return jsonResponse({
        error: "opId must be a non-empty string",
        code: "invalid_op_id",
      }, 400, req, ctx.config);
    }
    if (parsed.confirmDrift !== undefined && typeof parsed.confirmDrift !== "boolean") {
      return jsonResponse({
        error: "confirmDrift must be a boolean",
        code: "invalid_confirm_drift",
      }, 400, req, ctx.config);
    }

    const opId = parsed.opId.trim();
    const scopeResponse = restoreClientScopeResponse(ctx, opId, parsed.expectedClientId, url.pathname === "/api/client-integrations/commandcode/restore" ? "commandcode" : undefined);
    if (scopeResponse) return scopeResponse;
    const confirmDrift = parsed.confirmDrift ?? false;
    const restoreBinding = planBindingOf(parsed);
    if (restoreBinding === "half") return halfBoundResponse(ctx);
    if (restoreBinding === "unknown-operation" || (restoreBinding !== "none" && restoreBinding.operation !== "restore")) {
      return jsonResponse({
        error: "operation does not match the requested change",
        code: "invalid_preview_operation",
      }, 400, req, ctx.config);
    }
    // The binding travels with the request. Dropping it here routed a bound Aside restore into
    // the unbound path, which executed the mutation while its confirmation went unexamined.
    // A Hermes-scoped restore never delegates: its operation lives in the selected Hermes store.
    // A restore on the Home is its decision (home-integration-decision.ts); a Hermes profile's is not.
    const restoreDecides = ctx.config.runtimeRole !== "client" && !hermesRequestScope(req)?.resolvedPaths;
    const restoreAside = () => asideRestoreResponse(ctx, {
      opId,
      confirmDrift,
      ...(parsed.operation === undefined ? {} : { operation: parsed.operation }),
      ...(parsed.planFingerprint === undefined ? {} : { planFingerprint: parsed.planFingerprint }),
    }, profileOptions);
    let asideRestore: Response | null;
    try {
      const rootEntry = integrationStore(ctx).findOperation(opId);
      asideRestore = hermesRequestScope(req) ? null : rootEntry && rootEntry.clientId !== "aside" ? await restoreAside() : restoreDecides ? await withLinkApply(async () => {
        const refused = prepareHomeIntegrationDecision(ctx, undefined);
        if (refused) return refused;
        const response = await restoreAside();
        return response && response.status >= 200 && response.status < 300 ? recordHomeIntegrationDecision(ctx, "aside", response) : response;
      }) : await restoreAside();
    } catch (error) {
      if (error instanceof LinkApplyBusyError) return jsonResponse({ error: "integration mutation busy", code: "integration_mutation_busy" }, 409, req, ctx.config);
      return internalErrorResponse(error, ctx);
    }
    if (asideRestore) return asideRestore;
    let restoreClientId: IntegrationClientId | undefined;
    try {
      const store = integrationStore(ctx);
      const operation = store.findOperation(opId);
      if (!operation || outsideHermesScope(ctx, operation.clientId)) {
        return jsonResponse({
          error: "integration operation not found",
          code: "integration_operation_not_found",
          opId,
        }, 404, req, ctx.config);
      }
      restoreClientId = operation.clientId;
      const recordsDecision = restoreDecides && isRouteClientId(operation.clientId);
      const snapshot = store.readSnapshot(operation);
      if (snapshot.kind === "expired") {
        return jsonResponse({
          error: "integration snapshot expired",
          code: "integration_snapshot_expired",
          opId,
        }, 410, req, ctx.config);
      }

      // Every caller must hold a current passive roster before it can join a flight.
      const boundRestore = restoreBinding === "none"
        ? null
        : await buildIntegrationPreviewInput(operation.clientId, ctx, store);
      if (restoreBinding !== "none" && boundRestore === null) return previewUnavailableResponse(ctx);
      if (boundRestore && integrationMutationTestHooks?.afterBoundSnapshot) await integrationMutationTestHooks.afterBoundSnapshot();
      if (boundRestore && exportSnapshotIdentity(ctx.config) !== boundRestore.identity) {
        const current = buildIntegrationPreviewInput(operation.clientId, ctx, store);
        return current === null ? previewUnavailableResponse(ctx) : jsonResponse({
          error: "integration preview is stale", code: "integration_preview_stale",
          plan: previewIntegration(current.input, { operation: "restore", opId, confirmDrift }),
        }, 409, req, ctx.config);
      }

      const response = await runIntegrationMutationFlight(
        operation.clientId,
        scopedFlightKey(ctx, `restore:${opId}:${confirmDrift}:${restoreBinding === "none" ? "unbound" : JSON.stringify([restoreBinding.fingerprint, boundRestore?.identity])}`),
        integrationMutationTestHooks?.io?.now ?? Date.now,
        async () => {
          const apply = async () => {
            if (recordsDecision) {
              const refused = prepareHomeIntegrationDecision(ctx, operation.clientId);
              if (refused) return refused;
            }
            const writeInput = boundRestore
              ? boundRestore.input
              : await buildIntegrationWriteInput(operation.clientId, ctx, store);
            const restoreGuard = restoreBinding === "none" ? null : stalePlanGuard(
              operation.clientId,
              ctx,
              store,
              { operation: "restore", opId, confirmDrift },
              restoreBinding.fingerprint,
              boundRestore === null ? null : boundRestore.identity,
            );
            const restoreInput: IntegrationRestoreInput = {
              ...writeInput,
              opId,
              confirmDrift,
            };
            const result = await restoreIntegrationCoordinated(restoreInput, {
              lockSeams: integrationMutationTestHooks?.lockSeams,
              ...(restoreGuard ? { revalidate: restoreGuard.revalidate } : {}),
              restoreGuard: () => hermesBoundaryRefusal(ctx),
            });
            const stale = restoreGuard?.response();
            if (stale) return stale;
            if (!result.ok) return writerFailureResponse(operation.clientId, result, ctx);
            const restored = jsonResponse(result satisfies IntegrationRestoreEnvelope, 200, req, ctx.config);
            return recordsDecision ? recordHomeIntegrationDecision(ctx, operation.clientId, restored, () => ownedIntent(store, operation.clientId)) : restored;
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
          clientId: restoreClientId ?? (error instanceof IntegrationMutationBusyError ? error.clientId : undefined),
        }, 409, req, ctx.config);
      }
      return internalErrorResponse(error, ctx);
    }
  }
  return null;
}

/**
 * GET /api/client-integrations. The integration handler still matches the route.
 */
import { listAsideProfileStates } from "../../integrations/aside-profiles";
import { INTEGRATION_CLIENT_IDS } from "../../integrations/registry";
import { readIntegrationState } from "../../integrations/state";
import { jsonResponse } from "../auth-cors";
import { managementInferencePort, type ManagementContext } from "./context";
import { loadExportModels } from "./model-rows";
import type { AsideProfileRouteOptions } from "./aside-profile-routes";
import {
  integrationStore,
  internalErrorResponse,
  pathOverrides,
  type IntegrationStateListEnvelope,
} from "./integration-routes";

export async function integrationCollectionResponse(
  ctx: ManagementContext,
  profileOptions: AsideProfileRouteOptions,
): Promise<Response> {
  const { req } = ctx;
  try {
    const models = await loadExportModels(ctx.config);
    const port = managementInferencePort(ctx);
    // One store for the whole collection read: without it this route retried
    // maintenance and counted snapshots in the default store even when the
    // caller had bound everything else to a temp root (A-gate round 13).
    const store = integrationStore();
    // Do not restate clientId on the envelope. The result already echoes input.clientId,
    // and a second copy hid disagreements instead of surfacing them.
    const clients = await Promise.all(INTEGRATION_CLIENT_IDS.map(async clientId => {
      if (clientId === "aside") {
        try { return await listAsideProfileStates({ ...profileOptions.input(), models }); }
        catch { /* Existing status projection retains a safe unresolved-path diagnostic. */ }
      }
      return readIntegrationState({ clientId, models, config: ctx.config, port, store, ...pathOverrides() });
    }));
    return jsonResponse({ clients } satisfies IntegrationStateListEnvelope, 200, req, ctx.config);
  } catch (error) {
    return internalErrorResponse(error, ctx);
  }
}

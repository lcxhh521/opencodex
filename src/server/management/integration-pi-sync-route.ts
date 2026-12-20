/**
 * Refresh an already-connected Pi integration from this process.
 *
 * The integration handler still matches POST /api/client-integrations/pi/sync.
 */
import { jsonResponse } from "../auth-cors";
import { managementInferencePort, type ManagementContext } from "./context";
import { loadExportModels } from "./model-rows";
import {
  integrationMutationTestHooks,
  integrationStore,
  isPlainRecord,
  pathOverrides,
  readJsonBody,
} from "./integration-routes";


export async function piSyncResponse(ctx: ManagementContext): Promise<Response> {
  const body = await readJsonBody(ctx);
  if (body instanceof Response) return body;
  if (!isPlainRecord(body) || Object.keys(body).length !== 0) {
    return jsonResponse({ error: "Pi sync expects an empty object", code: "invalid_pi_sync_body" }, 400, ctx.req, ctx.config);
  }
  const { refreshOwnedCatalogIntegrations } = await import("../../integrations/catalog-refresh");
  const results = await refreshOwnedCatalogIntegrations({
    config: ctx.config,
    port: managementInferencePort(ctx),
    models: () => loadExportModels(ctx.config),
    store: integrationStore(),
    ...pathOverrides(),
    ...(integrationMutationTestHooks?.io ? { io: integrationMutationTestHooks.io } : {}),
  }, ["pi"]);
  const ok = results.every(result => result.ok);
  return jsonResponse({ ok, clientId: "pi", results }, ok ? 200 : 207, ctx.req, ctx.config);
}


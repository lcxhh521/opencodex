/**
 * Read-only client config export for the dashboard.
 */
import { shouldInjectApiAuthHeader } from "../../codex/loopback-target";
import { isExportModelNames, supportsAliasModelNames } from "../../clients/config-export/model-names";
import { CatalogGatherBusyError } from "../../codex/catalog/provider-fetch";
import { jsonResponse } from "../auth-cors";
import { ClientPathError } from "../../clients/client-path";
import { EXPORT_CLIENTS, EXPORT_CLIENT_IDS, buildClientConfigText, isExportClientId, opencodeProxyBaseUrl } from "../../clients/config-export";
import type { ExportClientId, ExportModel } from "../../clients/config-export";
import { managementInferencePort } from "./context";
import type { ManagementContext } from "./context";
import { loadExportModels, previewExportSnapshot } from "./model-rows";

/**
 * Counts read back off the SERIALIZED document rather than recomputed from the input rows.
 * `modelsWithoutLimits` drives a GUI line claiming "these models ship without limits", so it
 * has to describe the bytes the user actually receives — a parallel reimplementation of the
 * core's "authoritative context window" rule would be free to drift from it silently.
 */
function summarizeExportedModels(client: ExportClientId, document: unknown): { modelCount: number; modelsWithoutLimits: number } {
  // Each client counts its own document shape. The previous branch assumed
  // "anything that is not OpenCode must be Pi", which silently misread the
  // moment a third client existed.
  return EXPORT_CLIENTS[client].summarize(document);
}

export async function handleClientConfigRoute(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps } = ctx;
  /**
   * Client config document for OpenCode / Pi, built from the SAME function `ocx export`
   * calls, so the bytes a user downloads here and the bytes they pipe from the CLI cannot
   * disagree. Read-only: this route never writes the user's client config.
   */
  if (url.pathname === "/api/client-config" && req.method === "GET") {
    const requested = url.searchParams.get("client")?.trim() ?? "";
    if (!isExportClientId(requested)) {
      return jsonResponse(
        { error: `client must be one of: ${EXPORT_CLIENT_IDS.join(", ")}` },
        400,
        req,
        config,
      );
    }
    const namingOptions = url.searchParams.getAll("modelNames");
    const modelNames = namingOptions[0];
    if (namingOptions.length > 1 || (modelNames !== undefined
      && (!isExportModelNames(modelNames) || !supportsAliasModelNames(requested)))) {
      return jsonResponse({ error: "modelNames must be alias or routed and requires Hermes or Command Code", code: "invalid_model_names" }, 400, req, config);
    }
    const passive = url.searchParams.get("preview") === "1";
    if (passive && !supportsAliasModelNames(requested)) {
      return jsonResponse({ error: "passive export preview requires Hermes or Command Code", code: "invalid_export_preview" }, 400, req, config);
    }
    const spec = EXPORT_CLIENTS[requested];
    // Resolved before the catalog load on purpose. A refused override is a
    // property of the request, not of the catalog: validating it afterwards
    // let a busy or failing catalog answer 503 first, so a user with a
    // relative override never saw the message that says how to fix it — and
    // the route did the enumeration work anyway for input it was going to
    // reject.
    let destination: string;
    try {
      destination = spec.destination(process.env);
    } catch (error) {
      // A client's own environment override can name a path the resolver
      // refuses — a relative value, which this process and the client would
      // resolve against different working directories. That is a
      // user-correctable configuration error, not a server fault, so it leaves
      // this boundary as a bounded 400 instead of escaping handleManagementAPI
      // as a generic 500 and stripping the message that says how to fix it.
      // `integrations/state.ts` and `integrations/writer.ts` already catch the
      // same error on their paths; this route was the one that did not.
      if (!(error instanceof ClientPathError)) throw error;
      return jsonResponse({ error: error.message }, 400, req, config);
    }
    if ((requested === "t3code" || requested === "github-copilot-app" || requested === "github-copilot" || requested === "raycast" || requested === "droid" || requested === "qoder" || requested === "qoder-cn" || requested === "workbuddy" || requested === "workbuddy-ai") && shouldInjectApiAuthHeader(config)) {
      return jsonResponse({
        error: `${requested === "github-copilot-app" ? "GitHub Copilot Desktop App" : requested === "github-copilot" ? "GitHub Copilot CLI" : requested === "t3code" ? "T3 Code" : requested === "droid" ? "Factory Droid" : requested.startsWith("qoder") ? "Qoder" : requested.startsWith("workbuddy") ? "WorkBuddy" : "Raycast"} export requires an unauthenticated loopback destination; this listener requires an admission header the client cannot supply.`,
        reason: "non_loopback",
      }, 400, req, config);
    }
    const baseUrl = opencodeProxyBaseUrl(managementInferencePort(ctx), config.hostname, config);
    let models: readonly ExportModel[];
    try {
      // The ONE loader every export surface uses. It carries the visibility
      // filter with it, so this route and the integration routes cannot end up
      // telling a client about different models.
      if (passive) {
        const snapshot = previewExportSnapshot(config);
        if (snapshot === null) return jsonResponse({ error: "no current model roster is cached", code: "integration_preview_unavailable" }, 409, req, config);
        models = snapshot.models;
      } else models = await loadExportModels(config);
    } catch (error) {
      // A partial or empty `models` block reads as a valid config while offering nothing,
      // so a catalog failure is surfaced as unavailable rather than serialized. The
      // catalog-busy error keeps its own 503 from handleManagementAPI.
      if (error instanceof CatalogGatherBusyError) throw error;
      return jsonResponse(
        { error: `model catalog unavailable: ${error instanceof Error ? error.message : String(error)}` },
        503,
        req,
        config,
      );
    }
    const built = buildClientConfigText(requested, {
      baseUrl,
      models,
      config,
      // `baseUrl` is this server's own keyless listener when it is enabled (#9069), or its
      // loopback bind, which checks no admission key either (#9293).
      ...(!shouldInjectApiAuthHeader(config) ? { keylessInference: true } : {}),
      ...(modelNames === undefined ? {} : { modelNames }),
    });
    const document = built.document;
    return jsonResponse({
      client: spec.id,
      filename: spec.filename,
      destination,
      apiKeyEnv: spec.apiKeyEnv,
      exportHint: spec.exportHint,
      // The client's own format and the exact bytes for it. The GUI previously
      // re-serialized `config` as JSON, which is wrong for four of the six
      // clients; `mediaType` also drives the download blob.
      format: built.format,
      mediaType: built.mediaType,
      text: built.text,
      ...summarizeExportedModels(requested, document),
      config: document,
    }, 200, req, config);
  }
  return null;
}

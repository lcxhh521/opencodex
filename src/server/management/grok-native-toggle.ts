/**
 * Grok native integration toggle.
 */
import { loadConfig } from "../../config";
import { readRuntimePort } from "../../config/process-state";
import { projectGrokCatalog } from "../../grok/catalog";
import { injectGrokConfig, stripGrokConfig } from "../../grok/inject";
import { inspectGrokConfig } from "../../grok/inspect";
import { assertNativeTeardownOwned } from "../../integrations/native/ownership-preflight";
import { jsonResponse } from "../auth-cors";
import { readManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";
import { managementInferencePort } from "./context";
import type { NativeDecisionContext, NativeToggleEnvelope } from "./native-integration-routes";
import { refusal, postCommitRefusal, commitNativeDecision, defaultFetchAllModels } from "./native-integration-routes";

/*
 * Single-flight for the Grok toggle (030 §Concurrency): two overlapping strips
 * of the same file would race on bytes, so a second concurrent PUT is REFUSED
 * with 409 config_busy — nothing was written, and retrying is correct advice.
 * This deliberately does not share runGrokApplyFlight's JOIN semantics
 * (/api/grok/apply joins an identical in-flight operation); toggle-vs-apply
 * interleaving is covered not by exclusion but by the post-write inspection:
 * whatever the file holds afterwards, the reported state is the last read
 * (012 Rev 3 N3).
 */
let grokToggleFlight: Promise<Response> | null = null;


const ORPHANED_MARKER_MESSAGE =
  "The managed block in the Grok config is ambiguous (a begin marker with no end marker), "
  + "so opencodex cannot tell where it ends and will not touch it. "
  + "Remove the opencodex markers by hand, then retry.";

const NOT_INSTALLED_MESSAGE =
  "Grok home was not found, so there is nothing to change. Install Grok Build first.";


export async function handleGrokToggle(ctx: NativeDecisionContext): Promise<Response> {
  const { req, config, deps } = ctx;
  /*
   * The guard stands BEFORE the first await, or two concurrent PUTs could both
   * pass it while their bodies are still parsing — the race the guard exists
   * to close.
   */
  if (grokToggleFlight) {
    return refusal(409, "grok", "config_busy",
      "Another Grok change is already in flight. Nothing was written — try again in a moment.");
  }
  grokToggleFlight = (async (): Promise<Response> => {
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

    /*
     * The inspector runs BEFORE either delegate, in BOTH directions (012 §In
     * PUT it is the authoritative preflight): an ambiguous fence never reaches
     * the code path that would misreport it, and the refusal is identical
     * whichever direction the user was heading, because the reason is the same.
     */
    const seen = inspectGrokConfig();
    if (seen.kind === "not_installed") return refusal(404, "grok", "not_installed", NOT_INSTALLED_MESSAGE);
    if (seen.kind === "orphaned_marker") return refusal(409, "grok", "orphaned_marker", ORPHANED_MARKER_MESSAGE);

    /*
     * Persist the DECISION before touching the fence.
     *
     * This route shipped without it, which is the whole bug: stripping the fence
     * records nothing, so the next `ocx start` calls syncGrokConfig
     * unconditionally and writes it straight back. The switch worked and lasted
     * exactly one restart.
     *
     * Intent first, artifacts second, for the same reason as the Codex route: a
     * process that dies between them leaves a decision the next start can act
     * on, where the other order leaves artifacts the next start undoes.
     */
    const { setGrokIntegrationEnabled } = await import("../../codex/desired-state");
    let decisionResult!: ReturnType<typeof setGrokIntegrationEnabled>;
    /*
     * `missing` does NOT block the toggle here.
     *
     * A config file that does not exist yet is a normal state for someone who
     * has never saved settings, and refusing their switch because of it would
     * make the button dead for exactly the users least able to diagnose why.
     * The fence change is still worth performing and still reports honestly;
     * what they lose is durability across a restart, which is what the reason
     * on the envelope says. `conflict` and `invalid` are different: another
     * writer won, or the file is malformed and must not be overwritten.
     */
    const decisionRefusal = await commitNativeDecision(ctx, "grok", enabled, () => {
      decisionResult = setGrokIntegrationEnabled(enabled);
      if (!decisionResult.ok && decisionResult.reason !== "missing") {
        return refusal(
          decisionResult.retryable ? 409 : 500,
          "grok",
          decisionResult.retryable ? "config_busy" : "write_failed",
          decisionResult.message,
        );
      }
      return decisionResult.ok;
    });
    if (decisionRefusal) return decisionRefusal;
    const persisted = decisionResult;
    const durable = persisted.ok;
    const desiredEnabled = durable ? loadConfig().clientIntegrations?.grok !== false : enabled;

    if (!enabled) {
      /*
       * Disable only: a strip is a SHARED teardown — it must not run under a
       * service installed from another home (audit r1 #5). Enable is not
       * gated: writing our own fence tears nothing down.
       */
      const owned = assertNativeTeardownOwned();
      if (!owned.ok) return postCommitRefusal(409, "grok", "home_mismatch", owned.message, { desiredEnabled });

      const result = stripGrokConfig();
      if (result.skippedReason === "no-grok-home") {
        return postCommitRefusal(404, "grok", "not_installed", NOT_INSTALLED_MESSAGE, { desiredEnabled });
      }
      if (result.skippedReason === "orphaned-marker" || !result.ok) {
        // Orphaned can still arrive between the preflight and the strip; the
        // writer refuses it correctly and we map the refusal, never a retry lie.
        return result.skippedReason === "orphaned-marker"
          ? postCommitRefusal(409, "grok", "orphaned_marker", ORPHANED_MARKER_MESSAGE, { desiredEnabled })
          : postCommitRefusal(500, "grok", "write_failed", result.message, { desiredEnabled });
      }
      // The writer's own read IS the last read within this synchronous
      // operation (012 Rev 3 N4): strip removed the fence, so absent.
      return jsonResponse({
        ok: true, clientId: "grok", changed: result.changed,
        state: "absent",
        desiredEnabled,
        message: result.changed
          ? "Grok integration disabled — the opencodex block was removed. Re-enabling regenerates it from the current model list."
          : "Grok integration is already off",
      } satisfies NativeToggleEnvelope);
    }

    /*
     * Enable. The fence must name the host/port the RUNNING process bound, not
     * what config.json last recorded (Rev 3 N1; runGrokApplyFlight pattern):
     * a stale config.hostname picks the wrong loopback policy branch entirely.
     */
    const runtime = (deps.readRuntimePort ?? readRuntimePort)(process.pid);
    const port = deps.liveListenPort?.() ?? runtime?.port ?? managementInferencePort(ctx);
    const hostname = runtime?.hostname ?? config.hostname;

    /*
     * The catalog fetch is the ONLY await between check and write. Whatever
     * the file looked like before it means nothing after it — so the recheck
     * below runs after the fetch and immediately before the writer, which is
     * synchronous from entry (012 §One preflight is not enough).
     */
    const fetchModels = deps.fetchAllModels ?? defaultFetchAllModels;
    let projection: ReturnType<typeof projectGrokCatalog>;
    try {
      const allRouted = await fetchModels(config);
      projection = projectGrokCatalog(allRouted, config);
    } catch (error) {
      // A catalog failure must never write an empty fence (syncGrokConfig
      // guards this; the route inherits the rule). Nothing was written.
      return postCommitRefusal(500, "grok", "write_failed",
        `The model catalog is unavailable, so nothing was written (${error instanceof Error ? error.message : String(error)}). Try again once provider discovery recovers.`, { desiredEnabled });
    }

    const recheck = inspectGrokConfig();
    if (recheck.kind === "not_installed") return postCommitRefusal(404, "grok", "not_installed", NOT_INSTALLED_MESSAGE, { desiredEnabled });
    if (recheck.kind === "orphaned_marker") return postCommitRefusal(409, "grok", "orphaned_marker", ORPHANED_MARKER_MESSAGE, { desiredEnabled });

    const inject = deps.injectGrokConfig ?? injectGrokConfig;
    const result = inject(port, projection.models, {
      ...(hostname !== undefined ? { hostname } : {}),
      // The FULL list plus the exclusion set, never a pre-filtered list: the
      // writer allocates aliases over everything, so a model's alias never
      // depends on its neighbours' switches.
      excluded: new Set(config.grokExcludedModels ?? []),
      // Visibility filters decide what to emit, not whether an owned pre-fence table is still
      // current. Otherwise a hidden model is mistaken for retired state and survives outside.
      catalogModelIds: projection.catalogModelIds,
      disabledProviderNamespaces: projection.disabledProviderNamespaces,
      comboPublicModelIds: projection.comboPublicModelIds,
    });

    if (result.skippedReason === "non-loopback") {
      /*
       * The non-loopback branch reports its own strip only through `changed`,
       * so a strip that REFUSED and a strip that found nothing are
       * indistinguishable in the result. EXHAUSTIVE post-inspection decides —
       * the reported state is whatever the LAST read observed, never what the
       * operation intended (audit r9).
       */
      const after = inspectGrokConfig();
      switch (after.kind) {
        case "orphaned_marker":
          return postCommitRefusal(409, "grok", "orphaned_marker", ORPHANED_MARKER_MESSAGE, { desiredEnabled });
        case "present":
          // A well-formed fence arrived from elsewhere between the strip and
          // this read (`ocx ensure`, another proxy, a hand edit). It is not
          // ours to remove under a policy that just declined to write one,
          // and calling it `absent` would contradict the read.
          return jsonResponse({
            ok: true, clientId: "grok", changed: result.changed,
            state: "current", reason: "non_loopback_superseded",
            desiredEnabled,
            message: "opencodex is bound to a non-loopback address, so this request did not write a block — but a well-formed opencodex block is present in the Grok config, written by something else. The card shows what is on disk.",
          } satisfies NativeToggleEnvelope);
        case "not_installed":
          return postCommitRefusal(404, "grok", "not_installed", NOT_INSTALLED_MESSAGE, { desiredEnabled });
        case "absent":
          return jsonResponse({
            ok: true, clientId: "grok", changed: result.changed,
            state: "absent", reason: "non_loopback_removed",
            desiredEnabled,
            message: "opencodex is bound to a non-loopback address, so Grok cannot be auto-registered. The previously generated block was removed because it pointed at a loopback address that no longer serves.",
          } satisfies NativeToggleEnvelope);
        default: {
          // A future fifth GrokInspection kind must fail to COMPILE, not fall
          // through to a success-looking answer (C-gate nit).
          const exhaustive: never = after;
          throw new Error(`unhandled Grok inspection kind: ${JSON.stringify(exhaustive)}`);
        }
      }
    }

    if (result.skippedReason === "no-grok-home") {
      return postCommitRefusal(404, "grok", "not_installed", NOT_INSTALLED_MESSAGE, { desiredEnabled });
    }
    if (result.skippedReason === "orphaned-marker") {
      return postCommitRefusal(409, "grok", "orphaned_marker", ORPHANED_MARKER_MESSAGE, { desiredEnabled });
    }
    if (!result.ok) {
      return postCommitRefusal(500, "grok", "write_failed", result.message, { desiredEnabled });
    }
    return jsonResponse({
      ok: true, clientId: "grok", changed: result.changed,
      state: "current",
      desiredEnabled,
      message: result.changed ? "Grok integration enabled — the opencodex block was regenerated from the current model list." : "Grok integration is already on",
    } satisfies NativeToggleEnvelope);
  })();
  try {
    return await grokToggleFlight;
  } finally {
    grokToggleFlight = null;
  }
}


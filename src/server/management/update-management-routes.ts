/**
 * Package update check, run, and status.
 * The other config routes stay in config-routes.ts.
 */
import { jsonResponse } from "../auth-cors";
import { readManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";
import type { ManagementContext } from "./context";

export async function handleUpdateManagementRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, deps } = ctx;
    if (url.pathname === "/api/update/check" && req.method === "GET") {
      const { normalizeUpdateChannel } = await import("../../update/job");
      const { packageRefresh } = await import("../../update/refresh-scheduler");
      const rawTag = url.searchParams.get("tag");
      if (rawTag && rawTag !== "latest" && rawTag !== "preview") {
        return jsonResponse({ error: "tag must be latest or preview" }, 400);
      }
      return jsonResponse(await (deps.checkPackageUpdate ?? packageRefresh.check)(normalizeUpdateChannel(rawTag)));
    }

    if (url.pathname === "/api/update/run" && req.method === "POST") {
      const { normalizeUpdateChannel, startUpdateJob, UpdateJobError, spawnGuiUpdateWorker } = await import("../../update/job");
      let body: { tag?: unknown; restart?: unknown };
      try { body = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
      if (body.tag !== undefined && body.tag !== "latest" && body.tag !== "preview") {
        return jsonResponse({ error: "tag must be latest or preview" }, 400);
      }
      if (body.restart !== undefined && typeof body.restart !== "boolean") {
        return jsonResponse({ error: "restart boolean is required" }, 400);
      }
      try {
        const channel = normalizeUpdateChannel(body.tag as string | undefined);
        const { packageRefresh } = await import("../../update/refresh-scheduler");
        const checked = await (deps.checkPackageUpdate ?? packageRefresh.check)(channel);
        // Resolve the systemd-scope launcher before spawning: the first request
        // would otherwise run up to four sequential five-second probes inside
        // spawnSync on the shared event loop.
        const { resolveSystemdRunAsync, dashboardRestartRefusal } = await import("../../update/worker-launch");
        const systemdRun = process.platform === "linux" && process.env.INVOCATION_ID
          ? await resolveSystemdRunAsync()
          : undefined;
        const restart = body.restart !== false;
        // Refuse before any package mutation, with or without restart: the update stops the proxy
        // first, so a worker that dies with the service cgroup, or a restart aimed at a unit that
        // does not own this proxy, leaves the dashboard down (#7967).
        // Only an update that would actually run is refused; an unavailable update or a source
        // checkout keeps its own refusal from startUpdateJob.
        if (checked.canUpdate) {
          const { TASK } = await import("../../service/state");
          const refusal = (deps.dashboardRestartRefusal ?? dashboardRestartRefusal)({ systemdRun, unitName: TASK });
          if (refusal) return jsonResponse({ error: refusal, code: "update_restart_unsupervised" }, 409);
        }
        return jsonResponse({ ok: true, job: startUpdateJob(channel, restart, {
          checkForUpdateFn: () => checked,
          spawnWorkerFn: (jobId, runChannel, runRestart) =>
            spawnGuiUpdateWorker(jobId, runChannel, runRestart, { resolveSystemdRun: () => systemdRun }),
        }) });
      } catch (err) {
        if (err instanceof UpdateJobError) {
          return jsonResponse({ error: err.message, code: err.code }, err.status);
        }
        return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 500);
      }
    }

    if (url.pathname === "/api/update/status" && req.method === "GET") {
      const { readUpdateJobForStatus } = await import("../../update/job");
      const job = readUpdateJobForStatus(url.searchParams.get("jobId"));
      if (!job) return jsonResponse({ error: "update job not found" }, 404);
      return jsonResponse({ ok: true, job });
    }
  return null;
}

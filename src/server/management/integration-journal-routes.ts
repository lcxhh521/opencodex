/**
 * Client integration journal read and delete.
 */
import { readFileSync } from "node:fs";
import { asideJournalResponse, asideJournalDeleteResponse } from "./aside-profile-routes";
import { hermesRequestScope } from "./hermes-profile-routes";
import { createClineIO } from "../../integrations/cline-io";
import { matchesOperationResult } from "../../integrations/journal";
import { isIntegrationClientId, type IntegrationClientId } from "../../integrations/registry";
import { jsonResponse } from "../auth-cors";
import type { ManagementContext } from "./context";
import { asideOptions, integrationMutationTestHooks, integrationStore, internalErrorResponse, invalidClientResponse, isPlainRecord, outsideHermesScope, type IntegrationJournalEnvelope, type IntegrationJournalRow } from "./integration-routes";

/**
 * The file's current bytes, or `null` when it is missing.
 *
 * `null` is NOT the same as `""`: an absent file and an empty one are
 * different states, and collapsing them is what made this route disagree with
 * the writer about whether an absence-result operation had drifted.
 * `undefined` means we could not read it at all, which is neither.
 */
function currentConfigText(configPath: string): string | null | undefined {
  try {
    return readFileSync(configPath, "utf8");
  } catch (error) {
    if (isPlainRecord(error) && error.code === "ENOENT") return null;
    return undefined;
  }
}

/**
 * Who asked for this deletion, as an audit value that is safe to persist.
 *
 * The tombstone lives in an append-only log the user can read, so this must be
 * a principal NAME and nothing else -- never the admin token, a session id, or
 * a filesystem path. `principal` is undefined only in direct-dispatch tests,
 * which the auth gate documents as the untrusted admin-token case.
 */
function journalDeletePrincipal(ctx: ManagementContext): string {
  return ctx.principal ?? "admin-token";
}

/**
 * Retire one journal row at the operator request.
 *
 * The opId travels in the QUERY STRING, matching DELETE
 * /api/codex-auth/accounts?id= -- the repository other DELETE-by-identifier. A
 * body on DELETE is legal but unevenly handled by intermediaries, and there is
 * nothing here a query cannot carry.
 */
async function handleJournalDelete(ctx: ManagementContext): Promise<Response> {
  const { req, url } = ctx;
  const opId = url.searchParams.get("opId")?.trim();
  if (!opId) {
    return jsonResponse({
      error: "opId must be a non-empty string",
      code: "invalid_op_id",
    }, 400, req, ctx.config);
  }
  if (!hermesRequestScope(ctx.req)) {
    const aside = await asideJournalDeleteResponse(ctx, opId, asideOptions(ctx));
    if (aside) return aside;
  }
  try {
    const store = integrationStore(ctx);
    const operation = store.findOperation(opId);
    if (!operation || outsideHermesScope(ctx, operation.clientId)) {
      // Already retired, or never existed. Both are 404: the tombstone hides
      // the row from findOperation, so a double-click is idempotent here
      // rather than a second deletion of something.
      return jsonResponse({
        error: "integration operation not found",
        code: "integration_operation_not_found",
        opId,
      }, 404, req, ctx.config);
    }
    /*
     * The newest row per client is refused, and refused by the SERVER even
     * though the GUI already hides its button. The button is a courtesy; this
     * is the rule. An admin-token caller has no GUI at all.
     *
     * Re-read immediately before the write: a restore that landed while the
     * dialog was open appends a new row and changes which opId is newest.
     */
    const newest = store.listOperations(operation.clientId, 1)[0];
    if (newest?.opId === opId) {
      return jsonResponse({
        error: "the newest operation for a client cannot be deleted",
        code: "integration_journal_newest_protected",
        clientId: operation.clientId,
        opId,
      }, 409, req, ctx.config);
    }

    store.retireOperation({
      tombstone: opId,
      at: new Date().toISOString(),
      by: journalDeletePrincipal(ctx),
    });

    /*
     * Snapshot bytes go too, and go AFTER the tombstone -- the same post-commit
     * ordering appendOperation uses (journal.ts rule 1). If this fails, the row
     * is still retired and retentionDegraded discloses the leftover file; the
     * reverse order would delete a user backup for a deletion that then failed
     * to record.
     */
    const pruned = store.pruneSnapshots(operation.clientId);
    if (pruned.ok) store.clearPruneFailure(operation.clientId);
    else store.markPruneFailure(operation.clientId, pruned.error);

    return jsonResponse({
      ok: true,
      opId,
      clientId: operation.clientId,
      snapshotRemoved: pruned.ok,
    }, 200, req, ctx.config);
  } catch (error) {
    return internalErrorResponse(error, ctx);
  }
}


export async function handleIntegrationJournalRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url } = ctx;
  const profileOptions = asideOptions(ctx);
  if (url.pathname === "/api/client-integrations/journal" && req.method === "DELETE") {
    return handleJournalDelete(ctx);
  }
  if (url.pathname === "/api/client-integrations/journal") {
    if (req.method !== "GET") return null;
    const requestedClient = url.searchParams.get("client");
    if (requestedClient !== null && !isIntegrationClientId(requestedClient)) {
      return invalidClientResponse(ctx);
    }
    const asideJournal = hermesRequestScope(req) ? null : await asideJournalResponse(ctx, requestedClient, profileOptions);
    if (asideJournal) return asideJournal;
    try {
      const store = integrationStore(ctx);
      const storedOperations = store.listOperations(requestedClient ?? undefined);
      const newestByClient = new Map<IntegrationClientId, string>();
      for (const operation of storedOperations) {
        if (!newestByClient.has(operation.clientId)) {
          newestByClient.set(operation.clientId, operation.opId);
        }
      }
      let operations: IntegrationJournalRow[] = storedOperations.map(operation => {
        /*
         * Resolved against the DISK, not read off the row.
         *
         * Retention deletes snapshot files and deliberately leaves the row's
         * persisted tag saying `stored`, so copying that tag advertised undo
         * for bytes that no longer exist — the GUI would offer the button and
         * the restore route would answer 410. `readSnapshot` is the same
         * resolver that preflight uses, which is what keeps the two agreeing.
         */
        const snapshot = store.readSnapshot(operation).kind;
        return {
          opId: operation.opId,
          clientId: operation.clientId,
          kind: operation.kind,
          at: operation.at,
          configPath: operation.configPath,
          snapshot,
          /*
           * The SAME resolution decides `undoable`. Reporting the tag honestly
           * and then offering undo anyway is the identical defect one field
           * over: restore would answer 410 for a row the GUI drew a button on.
           * `none` stays undoable — restoring an op that created a file means
           * deleting it, and that needs no snapshot bytes.
           */
          /*
           * Eligibility goes through the SAME matcher restore uses. This route
           * used to represent a missing file as `""` and call that a match,
           * while restore hashed `""` into a real digest — so the row was
           * offered as Undo and then refused as drift.
           */
          undoable: (() => {
            if (snapshot === "expired") return false;
            if (newestByClient.get(operation.clientId) !== operation.opId) return false;
            const current = operation.clientId === "cline" ? (() => {
              const io = createClineIO(integrationMutationTestHooks?.io ?? store.io(), operation.configPath, store);
              const read = io.readText(operation.configPath);
              return read.kind === "text" ? read.text : read.kind === "missing" ? null : undefined;
            })() : currentConfigText(operation.configPath);
            return current === undefined ? false : matchesOperationResult(operation, current);
          })(),
          /*
           * Deliberately NOT an `undoable` derivative. The two axes are
           * independent: an expired row is undoable-false and deletable-true,
           * which is the pairing this route exists to produce -- a row whose
           * bytes are gone previously carried no action at all.
           */
          deletable: newestByClient.get(operation.clientId) !== operation.opId,
        };
      });
      if (requestedClient === null) {
        const profiles = await asideJournalResponse(ctx, "aside", profileOptions);
        if (profiles?.ok) {
          const body = await profiles.json() as IntegrationJournalEnvelope;
          operations = [...operations.filter(row => row.clientId !== "aside"), ...body.operations]
            .sort((a, b) => b.at.localeCompare(a.at));
        }
      }
      return jsonResponse({ operations } satisfies IntegrationJournalEnvelope, 200, req, ctx.config);
    } catch (error) {
      return internalErrorResponse(error, ctx);
    }
  }
  return null;
}

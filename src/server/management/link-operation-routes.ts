/**
 * Read and resolve link operation journal entries.
 *
 * Enrollment and revoke journals stay in link-operation.ts, which re-exports this handler.
 */
import type { ManagementContext } from "./context";
import { findOperation, isOperationId, readOperationsJournal, resolveLinkOperation, type LinkOperation } from "../../link/operations-journal";
import { fail } from "./link-route-state";
import { journalPathFor, journalUnreadable, ownsRetirement } from "./link-operation";


/** GET /api/link/operations[/{id}] and POST /api/link/operations/{id}/resolve (structure/remote-link.md, "Operation journal"). */
export function handleLinkOperationRoutes(ctx: ManagementContext): Response | null {
  const { url, req } = ctx;
  const read = () => readOperationsJournal(journalPathFor(ctx));
  const headers = { "cache-control": "no-store" };
  if (url.pathname === "/api/link/operations" && req.method === "GET") {
    try { return Response.json({ operations: read().operations }, { headers }); } catch {
      return journalUnreadable();
    }
  }
  const one = /^\/api\/link\/operations\/([^/]+)(\/resolve)?$/.exec(url.pathname);
  if (!one) return null;
  let id: string;
  try { id = decodeURIComponent(one[1]!); } catch { return fail("invalid_operation_id", "The operation id is invalid.", 400); }
  if (!isOperationId(id)) return fail("invalid_operation_id", "The operation id is invalid.", 400);
  if (!one[2] && req.method === "GET") {
    let op: LinkOperation | undefined;
    try { op = findOperation(read(), id); } catch { return journalUnreadable(); }
    return op ? Response.json(op, { headers }) : fail("operation_not_found", "No operation has this id.", 404);
  }
  if (one[2] && req.method === "POST") {
    let resolved: ReturnType<typeof resolveLinkOperation>;
    try { resolved = resolveLinkOperation(journalPathFor(ctx), id, (ctx.deps.now ?? Date.now)(), ownsRetirement); } catch {
      return fail("operation_journal_failed", "The link operation journal could not be written.", 500);
    }
    if (resolved === null) return fail("operation_not_found", "No operation has this id.", 404);
    if (resolved === "not_resolvable") return fail("operation_not_resolvable", "Only a residual or unknown operation can be resolved.", 409);
    // An unknown revoke past its Child cleanup suspended its link's tunnel (revokeSuspendsLink); resolving lifts that,
    // and an idle link is not retried on a tick, so the tunnels are reloaded. Best effort: the resolve is already stored.
    if (resolved.kind === "revoke") {
      void ctx.deps.linkSupervisor?.()?.reload().catch(() => console.warn("[link] operation resolved; tunnel reload failed"));
    }
    return Response.json(resolved, { headers });
  }
  return null;
}

/**
 * Issue a client-initiated link. The link route handler decides when to call this.
 */
import { isRouteClientId, ROUTE_CLIENT_IDS } from "../../link/route-intent";
import { seedRouteDeviceClients } from "../../routing/home-route-intent";
import { assertSshAlias } from "../../link/ssh-argv";
import { newLinkId } from "../../link/store";
import { isLinkPort } from "../../link/ports";
import { withConfigMutationLockSync } from "../../config/mutation-lock";
import { readManagementJsonBodyOr } from "./body";
import { fail, exactBody, isRecord, port, readStoreFor, writeStoreFor, issueKey, revokeKeyIdempotent, compensateNewLink } from "./link-route-state";
import type { ManagementContext } from "./context";
import { stateFor } from "./link-routes";
import type { IssuedApiKey } from "./oauth-account-routes";

export async function handleLinkIssueRoute(ctx: ManagementContext): Promise<Response> {
  const raw = await readManagementJsonBodyOr(ctx.req, null);
  const body = exactBody(raw, isRecord(raw) && Object.hasOwn(raw, "selectedClients") ? ["alias", "tunnelPort", "selectedClients"] : ["alias", "tunnelPort"]);
  if (!body || typeof body.alias !== "string" || !isLinkPort(body.tunnelPort)) return fail("invalid_body", "alias and tunnelPort are required.", 400);
  try { assertSshAlias(body.alias); } catch { return fail("invalid_alias", "alias must be a valid SSH host alias.", 400); }
  const selection = body.selectedClients;
  if (selection !== undefined && (!Array.isArray(selection) || selection.length === 0 || selection.length > ROUTE_CLIENT_IDS.length || !selection.every(isRouteClientId) || new Set(selection).size !== selection.length)) return fail("invalid_body", "selectedClients must contain unique supported clients", 400);
  let issued: IssuedApiKey;
  try { issued = issueKey(ctx, `link:${body.alias}`); }
  catch { return fail("key_issue_failed", "The link key could not be issued.", 503); }
  const id = newLinkId();
  const state = stateFor(ctx);
  if (!state) {
    if (!revokeKeyIdempotent(ctx, issued.id)) {
      console.warn(`[link] compensation_failed apiKeyId=${issued.id} phase=revoke-without-lifecycle`);
      return fail("compensation_failed", "The link compensation could not be completed.", 500);
    }
    return fail("link_unavailable", "The link lifecycle is unavailable.", 503);
  }
  const record = { id, alias: body.alias, direction: "client-initiated" as const, hostKeyFingerprint: null, tunnelPort: body.tunnelPort, apiKeyId: issued.id, createdAt: new Date((ctx.deps.now ?? Date.now)()).toISOString() };
  let failureCode = "link_issue_failed";
  try {
    // Same atomic duplicate-check+append as the hub-initiated branch.
    const writeOutcome = withConfigMutationLockSync((): "dup" | "written" => {
      const current = readStoreFor(ctx);
      if (current.links.some(link => link.id === id)) throw new Error("link id collision");
      if (current.links.some(link => link.alias === body.alias && link.direction === "client-initiated")) return "dup";
      writeStoreFor(ctx, { ...current, links: [...current.links, record] });
      return "written";
    });
    if (writeOutcome === "dup") {
      const compensation = await compensateNewLink(ctx, state, record);
      return compensation ?? fail("link_exists", "A link for this alias already exists.", 409);
    }
    withConfigMutationLockSync(() => seedRouteDeviceClients(ctx.config, ctx.version, id, selection as import("../../link/route-intent").RouteClientId[] | undefined, readStoreFor(ctx).links.map(link => link.id)));
    await state.listener.ensureStarted();
    if (state.listener.status().state !== "listening") {
      failureCode = "listener_unavailable";
      throw new Error("link listener unavailable");
    }
    await state.supervisor.ensureStarted();
    const boundStore = readStoreFor(ctx);
    if (!port(boundStore.listenerPort)) throw new Error("link listener did not bind");
    return Response.json({ linkId: id, apiKeyId: issued.id, key: issued.key, listenerPort: boundStore.listenerPort });
  } catch {
    const compensation = await compensateNewLink(ctx, state, record);
    return compensation ?? fail(failureCode, failureCode === "listener_unavailable" ? "The link listener is unavailable." : "The link could not be issued.", 503);
  }
}

/**
 * PUT /api/routing-profiles. Reads and deletes stay in routing-profile-routes.ts.
 */
import { getRoutingProfile, normalizeRoutingProfile, policyPublicModelId, routingProfileIssues } from "../../routing/profile";
import { activateLab, labActivationRequired } from "../../lib/lab-activation";
import { saveConfigPreservingClaudeCode, getConfigDir } from "../../config";
import { reconcileLiveStateStores } from "../../lib/state-store-registrations";
import { isPlainRecord } from "./shared";
import { readManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";
import { jsonResponse } from "../auth-cors";
import { OcxConfig, OcxRoutingProfileConfig } from "../../types";
import { shadowCallTargetError } from "./shadow-call-validation";
import type { ManagementContext } from "./context";
import { profileDto } from "./routing-profile-routes";

function storedProfile(
  id: string,
  raw: OcxRoutingProfileConfig,
): OcxRoutingProfileConfig {
  const normalized = normalizeRoutingProfile(id, raw);
  const {
    id: _id,
    revision: _revision,
    alias,
    ...profile
  } = normalized;
  return alias === null ? profile : { ...profile, alias };
}

/**
 * Rewrite config references from one public model id to another (alias change
 * on update). Mirrors the /api/combos migration: model-valued config that
 * still names the old alias must follow it, or requests fall through to
 * ordinary routing and send the obsolete alias upstream.
 */
/**
 * Detect a modelMap key collision that the alias migration would silently
 * resolve by dropping one mapping: the map already contains the new public
 * model as a key with a different target than the old-alias key's target.
 */
function modelMapMigrationCollision(
  config: OcxConfig,
  oldPublicModel: string,
  newPublicModel: string,
): string | null {
  const map = config.claudeCode?.modelMap;
  if (!map) return null;
  if (oldPublicModel === newPublicModel) return null;
  const oldTarget = map[oldPublicModel];
  if (oldTarget === undefined) return null;
  const newTarget = map[newPublicModel];
  if (newTarget === undefined) return null;
  if (oldTarget === newTarget) return null;
  return `modelMap already maps \"${newPublicModel}\" to \"${newTarget}\"; renaming \"${oldPublicModel}\" (→ \"${newTarget}\") would drop one mapping. Resolve the conflict and retry.`;
}

/**
 * Rewrite config references from one public model id to another (alias change
 * on update). Mirrors the /api/combos migration: model-valued config that
 * still names the old alias must follow it, or requests fall through to
 * ordinary routing and send the obsolete alias upstream.
 */
function migrateProfileModelReferences(
  config: OcxConfig,
  oldPublicModel: string,
  newPublicModel: string,
): boolean {
  if (oldPublicModel === newPublicModel) return false;
  const migrateReference = (model: string): string => (
    model === oldPublicModel ? newPublicModel : model
  );
  let shouldSyncClaudeAgentDefs = false;
  const migrateAgentReference = (model: string): string => {
    const migrated = migrateReference(model);
    if (migrated !== model) shouldSyncClaudeAgentDefs = true;
    return migrated;
  };
  const migrateReferences = (models: string[]): string[] => [
    ...new Set(models.map(migrateReference)),
  ];
  if (config.disabledModels) {
    config.disabledModels = migrateReferences(config.disabledModels);
  }
  if (config.subagentModels) {
    config.subagentModels = [...new Set(config.subagentModels.map(migrateAgentReference))];
  }
  if (config.subagentModelFallback) {
    config.subagentModelFallback = [...new Set(config.subagentModelFallback.map(migrateAgentReference))];
  }
  if (config.injectionModel && config.injectionModel === oldPublicModel) {
    config.injectionModel = newPublicModel;
  }
  if (config.shadowCallIntercept?.model && config.shadowCallIntercept.model === oldPublicModel) {
    config.shadowCallIntercept = { ...config.shadowCallIntercept, model: newPublicModel };
  }
  if (config.claudeCode) {
    const claudeCode = { ...config.claudeCode };
    for (const field of ["model", "smallFastModel"] as const) {
      if (claudeCode[field]) claudeCode[field] = migrateAgentReference(claudeCode[field]);
    }
    if (claudeCode.tierModels) {
      claudeCode.tierModels = Object.fromEntries(
        Object.entries(claudeCode.tierModels).map(([tier, model]) => [tier, migrateAgentReference(model)]),
      );
    }
    if (claudeCode.modelMap) {
      // Keys are the inbound ids matched for reroute (src/claude/inbound.ts);
      // an old-alias key must follow the rename or that request stops intercepting.
      claudeCode.modelMap = Object.fromEntries(
        Object.entries(claudeCode.modelMap).map(([source, model]) => [
          migrateAgentReference(source),
          migrateAgentReference(model),
        ]),
      );
    }
    if (claudeCode.intercept?.modelMap) {
      // First-party picker bindings: keys are Anthropic picker ids, only the route follows the rename.
      claudeCode.intercept = {
        ...claudeCode.intercept,
        modelMap: Object.fromEntries(
          Object.entries(claudeCode.intercept.modelMap).map(([pickerId, route]) => [pickerId, migrateAgentReference(route)]),
        ),
      };
    }
    config.claudeCode = claudeCode;
  }
  return shouldSyncClaudeAgentDefs;
}

export async function handleRoutingProfilePutRoute(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  if (url.pathname === "/api/routing-profiles" && req.method === "PUT") {
    let rawBody: unknown;
    try {
      rawBody = await readManagementJsonBody(req);
    } catch (error) {
      rethrowManagementBodyTooLarge(error);
      return jsonResponse({ error: "invalid JSON body" }, 400, req, config);
    }
    if (!isPlainRecord(rawBody)) {
      return jsonResponse({ error: "request body must be an object" }, 400, req, config);
    }
    const body = rawBody as Record<string, unknown>;
    const id = typeof body.id === "string" ? body.id.trim() : "";
    if (!id) {
      return jsonResponse({ error: { code: "missing_profile_id", message: "id is required" } }, 400, req, config);
    }
    const mode = body.mode === "create" || body.mode === "update" ? body.mode : null;
    if (!mode) {
      return jsonResponse({ error: { code: "invalid_profile_mode", message: "mode must be create or update" } }, 400, req, config);
    }
    const exists = Object.hasOwn(config.routingProfiles ?? {}, id);
    if (mode === "create" && exists) {
      return jsonResponse({ error: { code: "profile_exists", message: `routing profile already exists: ${id}` } }, 409, req, config);
    }
    if (mode === "update" && !exists) {
      return jsonResponse({ error: { code: "unknown_profile", message: `unknown routing profile: ${id}` } }, 404, req, config);
    }
    if (mode === "update") {
      const expectedRevision = typeof body.expectedRevision === "string" && body.expectedRevision.trim()
        ? body.expectedRevision.trim()
        : undefined;
      if (expectedRevision) {
        const current = getRoutingProfile(config, id);
        if (current && current.revision !== expectedRevision) {
          return jsonResponse({
            error: {
              code: "profile_revision_conflict",
              message: `routing profile ${id} changed since it was loaded; reload and retry`,
              currentRevision: current.revision,
            },
          }, 409, req, config);
        }
      }
    }
    const issues = routingProfileIssues(id, body.profile, config, { excludeProfileId: id });
    if (issues.length > 0) {
      return jsonResponse({
        error: {
          code: "invalid_profile",
          message: issues[0]!.message,
          issues,
        },
      }, 400, req, config);
    }

    const previousProfile = mode === "update" ? getRoutingProfile(config, id) : undefined;
    let aliasMigration: { oldPublicModel: string; newPublicModel: string } | undefined;
    if (mode === "update" && previousProfile) {
      const oldPublicModel = policyPublicModelId(id, previousProfile);
      const newProfile = normalizeRoutingProfile(id, body.profile as OcxRoutingProfileConfig);
      const newPublicModel = policyPublicModelId(id, newProfile);
      aliasMigration = { oldPublicModel, newPublicModel };
      const collision = modelMapMigrationCollision(config, oldPublicModel, newPublicModel);
      if (collision) {
        return jsonResponse({
          error: { code: "alias_reference_conflict", message: collision },
        }, 409, req, config);
      }
    }
    const nextProfiles = { ...(config.routingProfiles ?? {}) };
    nextProfiles[id] = storedProfile(id, body.profile as OcxRoutingProfileConfig);
    const currentShadowTarget = config.shadowCallIntercept?.model;
    if (aliasMigration && currentShadowTarget === aliasMigration.oldPublicModel) {
      const targetError = shadowCallTargetError(
        { ...config, routingProfiles: nextProfiles },
        aliasMigration.newPublicModel,
      );
      if (targetError) {
        return jsonResponse({
          error: { code: "invalid_shadow_call_target", message: targetError },
        }, 400, req, config);
      }
    }
    config.routingProfiles = nextProfiles;
    // Creating the first profile on a process started profile-less must install the
    // compatibility provider now; activation is synchronous and idempotent per configDir.
    if (labActivationRequired(config, getConfigDir())) activateLab(config, getConfigDir());
    // An alias change on update renames the public model id; rewrite config
    // references (disabledModels, subagentModels, injectionModel,
    // shadowCallIntercept, claudeCode) so they follow the new alias.
    let shouldSyncClaudeAgentDefs = false;
    if (previousProfile) {
      const oldPublicModel = policyPublicModelId(id, previousProfile);
      const newPublicModel = policyPublicModelId(id, getRoutingProfile(config, id)!);
      shouldSyncClaudeAgentDefs = migrateProfileModelReferences(config, oldPublicModel, newPublicModel);
    }
    const save = deps.saveConfigPreservingClaudeCode ?? saveConfigPreservingClaudeCode;
    save(config);
    reconcileLiveStateStores();
    const catalogRefresh = await convergeCodexCatalog();
    if (shouldSyncClaudeAgentDefs) await syncClaudeAgentDefsBestEffort();
    const profile = profileDto(config, id)!;
    return jsonResponse({
      success: true,
      id,
      model: profile.model,
      profile,
      catalogRefresh,
    }, 200, req, config);
  }

  return null;
}

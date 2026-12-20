/**
 * Claude Desktop settings routes. Agent settings keeps the other surfaces.
 */
import { handleClaudeDesktopApplyRoute } from "./claude-desktop-apply-route";
import {
  readConfigForAdmittedMutation,
} from "../../config/persisted-mutation";
import {
  mirrorDesiredEnabledOntoSnapshot,
  persistDesktopModeField,
  persistDesktopProfileField,
} from "./claude-desktop-config-writers";
import {
  getConfigDir as configRoot,
  withConfigDirHardeningSettled as settleConfigRoot,
} from "../../config/paths";
import {
  WindowsSecretAclSettleTimeoutError,
} from "../../lib/windows-secret-acl";
import {
  ensureManagementClaudeIntercept,
  interceptStartRefusal,
  interceptStatus,
} from "./claude-intercept-routes";
import {
  persistCommittedDesktopGateway,
} from "../../claude/desktop-gateway-state";
import {
  nativeContextLimits,
} from "../../codex/catalog";
import {
  adoptPersistedClaudeCode,
  loadConfig,
  mutatePersistedConfig,
} from "../../config";
import {
  OcxConfig,
} from "../../types";
import {
  jsonResponse,
} from "../auth-cors";
import {
  buildClaudeDesktopState,
} from "./shared";
import {
  readManagementJsonBody,
  readOptionalManagementJsonBody,
  rethrowManagementBodyTooLarge,
} from "./body";
import {
  managementInferencePort,
  type ManagementContext,
} from "./context";

export async function handleClaudeDesktopAgentRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, syncClaudeAgentDefsBestEffort } = ctx;
  if (url.pathname === "/api/claude-desktop" && req.method === "GET") {
    try {
      const state = await buildClaudeDesktopState(config);
      const runtimePort = managementInferencePort(ctx);
      return jsonResponse({ ...state, port: runtimePort });
    } catch (error) {
      return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  }
  if (url.pathname === "/api/claude-desktop" && req.method === "PUT") {
    let body: { profile?: unknown; visibility?: unknown };
    try { body = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    try {
      const { parseDesktopProfile, preserveDesktopAppliedState, reconcileDesktopProfile, sameProfileContent } = await import("../../claude/desktop-profile");
      const parsed = parseDesktopProfile(body.profile);
      const initial = loadConfig();
      const current = await buildClaudeDesktopState(initial);
      // #7702: absent keeps the stored selection, null clears it (list every model).
      const { parseDesktopModelVisibility, desktopRouteVisible, readDesktopModelVisibility, sameDesktopModelVisibility } = await import("../../claude/desktop-model-visibility");
      const visibility = body.visibility === undefined || body.visibility === null ? body.visibility : parseDesktopModelVisibility(body.visibility);
      if (visibility && !current.models.some(model => model.available && desktopRouteVisible(visibility, model.route))) {
        throw new Error("Claude Desktop needs at least one visible available model");
      }
      const availableRoutes = new Set(current.models.filter(item => item.available).map(item => item.route));
      for (const route of Object.keys(parsed.assignments)) {
        if (!current.profile.assignments[route] && !availableRoutes.has(route)) {
          throw new Error(`현재 사용할 수 없는 모델은 추가할 수 없습니다: ${route}`);
        }
      }
      for (const model of current.models.filter(item => !item.available)) {
        const before = current.profile.assignments[model.route];
        const after = parsed.assignments[model.route];
        if (after !== undefined && JSON.stringify(before) !== JSON.stringify(after)) {
          throw new Error(`현재 사용할 수 없는 모델은 옮길 수 없습니다: ${model.route}`);
        }
      }
      for (const family of ["opus", "fable", "sonnet", "haiku"] as const) {
        const nextDefault = parsed.defaults[family];
        const target = nextDefault ? current.models.find(model => model.route === nextDefault) : undefined;
        if (target && !target.available && current.profile.defaults[family] !== nextDefault) {
          throw new Error(`현재 사용할 수 없는 모델은 기본값으로 지정할 수 없습니다: ${nextDefault}`);
        }
      }
      // Applied markers are server-owned bookkeeping. Discard client copies, then
      // restore the trusted markers only if the desired profile stayed identical.
      const editable = { version: 1 as const, assignments: parsed.assignments, defaults: parsed.defaults };
      const state = await buildClaudeDesktopState(initial, editable);
      const rebuilt = reconcileDesktopProfile(state.profile, state.models);
      const expectedProfile = initial.claudeCode?.desktopProfile;
      const outcome = await settleConfigRoot(configRoot(), () => {
        const outcome = mutatePersistedConfig<OcxConfig["claudeCode"] | null>(persisted => {
          const latest = persisted.claudeCode?.desktopProfile;
          if ((latest == null) !== (expectedProfile == null)
            || (latest && expectedProfile && !sameProfileContent(latest, expectedProfile))) {
            return { changed: false, value: null };
          }
          if (visibility !== undefined && !sameDesktopModelVisibility(
            readDesktopModelVisibility(persisted.claudeCode), readDesktopModelVisibility(initial.claudeCode),
          )) return { changed: false, value: null };
          persisted.claudeCode = {
            ...(persisted.claudeCode ?? {}),
            desktopProfile: preserveDesktopAppliedState(latest ?? current.profile, rebuilt),
          };
          if (visibility) persisted.claudeCode.desktopModelVisibility = visibility;
          else if (visibility === null) delete persisted.claudeCode.desktopModelVisibility;
          return { changed: true, value: structuredClone(persisted.claudeCode) };
        });
        if (outcome.status !== "unavailable" && outcome.value !== null) {
          adoptPersistedClaudeCode(config, outcome.value);
          // An unarmed live snapshot may prefer its old marker during reconciliation.
          // Pin the field this route just committed while leaving other live leaves intact.
          if (outcome.value?.desktopProfile) {
            config.claudeCode = {
              ...(config.claudeCode ?? {}),
              desktopProfile: structuredClone(outcome.value.desktopProfile),
            };
          }
          if (visibility !== undefined && config.claudeCode) {
            if (outcome.value?.desktopModelVisibility) config.claudeCode.desktopModelVisibility = structuredClone(outcome.value.desktopModelVisibility);
            else delete config.claudeCode.desktopModelVisibility;
          }
        }
        return outcome;
      });
      if (outcome.status === "unavailable" && outcome.reason !== "conflict") {
        return jsonResponse({ error: "Claude Desktop profile could not be saved (config " + outcome.reason + ")" }, 500);
      }
      if (outcome.status === "unavailable" || outcome.value === null) {
        return jsonResponse({ error: "Claude Desktop profile changed during save" }, 409);
      }
      const saved = await buildClaudeDesktopState(config);
      const runtimePort = managementInferencePort(ctx);
      return jsonResponse({ ok: true, ...saved, port: runtimePort });
    } catch (error) {
      if (error instanceof WindowsSecretAclSettleTimeoutError) return jsonResponse({ error: "Could not save settings", code: "write_failed", diagnostic: { stage: "ca", cause: "ETIMEDOUT" } }, 500);
      return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  }
  if (url.pathname === "/api/claude-desktop/apply" && req.method === "POST") {
    return handleClaudeDesktopApplyRoute(ctx);
  }

  // Desktop applied-state + health status.
  if (url.pathname === "/api/claude-desktop/status" && req.method === "GET") {
    try {
      const { claudeDesktopIntegrationEnabled } = await import("../../codex/desired-state");
      const { desktopAppliedLabelsStale, inspectDesktop3pConfigLibrary } = await import("../../claude/desktop-3p");
      const { resolveClaudeDesktopApplyMode, inspectDesktopFirstParty, observeClaudeDesktopMode } = await import("../../claude/desktop-first-party");
      const { getClaudeInterceptState } = await import("../../claude/intercept/runtime");
      const { DESKTOP_PICKER_ID_SUGGESTIONS, readInterceptBindings } = await import("../../claude/intercept/model-bindings");
      const persisted = loadConfig();
      const savedFingerprint = persisted.claudeCode?.desktopProfile?.appliedFingerprint ?? null;
      const observed = inspectDesktop3pConfigLibrary({ appliedFingerprint: savedFingerprint });
      const desiredEnabled = claudeDesktopIntegrationEnabled(persisted);
      const gatewayApplied = observed.kind === "gateway_ours" || observed.kind === "gateway_drifted";
      // A gateway profile on disk is what Desktop actually runs, whatever the saved mode says.
      const mode = gatewayApplied ? "gateway" : resolveClaudeDesktopApplyMode(persisted, observeClaudeDesktopMode(persisted));
      const firstPartySeen = inspectDesktopFirstParty(persisted);
      const intercept = getClaudeInterceptState();
      const firstParty = {
        settingsState: firstPartySeen.settings.kind,
        applied: firstPartySeen.applied,
        stale: firstPartySeen.stale,
        interceptEnabled: firstPartySeen.interceptEnabled,
        interceptRunning: intercept !== null,
        ...interceptStatus(ctx),
        proxyPort: intercept?.proxyPort ?? firstPartySeen.proxyPort,
        caCertPath: firstPartySeen.caCertPath,
        // What the running proxy routes with right now (live config), not the file on disk.
        modelBindings: readInterceptBindings(config.claudeCode),
        pickerSuggestions: [...DESKTOP_PICKER_ID_SUGGESTIONS],
        // Picker mode: the controller's view while it runs, else the static offline status.
        picker: await (await import("./claude-desktop-picker-routes")).pickerStatusFor(persisted),
      };
      const appliedModels = gatewayApplied
        ? (await import("../../claude/desktop-model-visibility")).readAppliedDesktopModels(observed.selectedProfilePath)
        : null;
      const applied = mode === "first-party" ? firstPartySeen.applied : gatewayApplied;
      // "Needs update" is only meaningful while the integration is wanted. When the
      // durable switch is OFF, a leftover drifted profile is residue to clear — not
      // a stale apply the operator should refresh.
      const stale = desiredEnabled && (mode === "first-party"
        ? firstPartySeen.stale
        : observed.kind === "gateway_drifted" || desktopAppliedLabelsStale(persisted, appliedModels));
      const { getDesktopHealth } = await import("../../claude/desktop-health");
      const { claudeDesktopPolicyHealth, getCachedClaudeDesktopPolicy } = await import("../../claude/desktop-policy");
      const policyState = deps.probeClaudeDesktopPolicy
        ? await deps.probeClaudeDesktopPolicy({ platform: deps.platform ?? process.platform })
        : await getCachedClaudeDesktopPolicy({ platform: deps.platform ?? process.platform });
      // Managed-policy conflicts only matter for the gateway profile; first-party mode never
      // touches Desktop's own configuration.
      const policy = claudeDesktopPolicyHealth(mode === "first-party" ? "absent" : policyState);
      const health = {
        ...getDesktopHealth(),
        ok: policy.ok,
        status: policy.status,
        policy,
      };
      const policyConflict = desiredEnabled && !policy.ok;
      const firstPartyResidue = mode === "gateway" && (firstPartySeen.applied || firstPartySeen.stale);
      const baseDrift = desiredEnabled
        ? !applied || stale || firstPartyResidue
        : applied || gatewayApplied || firstPartySeen.applied || firstPartySeen.stale || observed.kind === "unsafe";
      const driftReason = policyConflict
        ? policy.state === "present" ? "managed_policy_present" : "managed_policy_unknown"
        : desiredEnabled
          ? !applied ? "desired_on_not_current" : stale ? "profile_drift" : firstPartyResidue ? "first_party_residue" : null
          : gatewayApplied ? "desired_off_gateway_selected" : firstPartySeen.applied || firstPartySeen.stale ? "desired_off_first_party_env" : null;
      return jsonResponse({
        desiredEnabled,
        mode,
        // Shown wherever first-party is selected or its env is still applied (account-risk notice).
        riskWarning: mode === "first-party" || firstPartySeen.applied || firstPartySeen.stale
          ? (await import("../../claude/desktop-risk")).firstPartyAccountRisk()
          : null,
        firstParty,
        installed: observed.kind !== "not_installed",
        observedKind: observed.kind,
        applied,
        appliedAt: persisted.claudeCode?.desktopProfile?.appliedAt ?? null,
        savedFingerprint,
        onDiskFingerprint: observed.fingerprint ?? null,
        configPath: observed.selectedProfilePath,
        // The list Desktop runs now (#7702), so the dashboard can count and diff against it.
        appliedModels,
        stale,
        // Tri-state by ID match, independent of profile health: null =
        // undeterminable (no/unreadable metadata or no appliedId); a readable
        // appliedId with no owned entry is a KNOWN false. Predates the inspector.
        activeProfile: observed.ownedProfileActive,
        drift: baseDrift || policyConflict,
        driftReason,
        health,
      });
    } catch (error) {
      return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  }

  // First-party model bindings: Claude Desktop Code tab picker id -> opencodex route, honoured
  // only on the claude-intercept ingress (src/claude/intercept/model-bindings.ts).
  if (url.pathname === "/api/claude-desktop/first-party-bindings" && req.method === "PUT") {
    let body: unknown;
    try { body = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    try {
      const { applyInterceptBindingPatch, parseInterceptBindingPatch, readInterceptBindings } = await import("../../claude/intercept/model-bindings");
      const patch = parseInterceptBindingPatch(body);
      if ("error" in patch) return jsonResponse({ error: patch.error }, 400);
      // Same route vocabulary the Desktop profile and the dashboard use, native routes included.
      const state = await buildClaudeDesktopState(config);
      const availableRoutes = new Set(state.models.filter(model => model.available).map(model => model.route));
      let rejection: string | null = null;
      const outcome = await settleConfigRoot(configRoot(), () => {
        const outcome = mutatePersistedConfig<OcxConfig["claudeCode"]>(persisted => {
        const current = readInterceptBindings(persisted.claudeCode);
        const next = applyInterceptBindingPatch(current, patch, availableRoutes);
        if (!next.ok) {
          rejection = next.error;
          return { changed: false, value: persisted.claudeCode };
        }
        if (!next.changed) return { changed: false, value: structuredClone(persisted.claudeCode) };
        const claudeCode = { ...(persisted.claudeCode ?? {}) };
        const intercept = { ...(claudeCode.intercept ?? {}) };
        if (Object.keys(next.bindings).length > 0) intercept.modelMap = next.bindings;
        else delete intercept.modelMap;
        if (Object.keys(intercept).length > 0) claudeCode.intercept = intercept;
        else delete claudeCode.intercept;
        persisted.claudeCode = claudeCode;
        return { changed: true, value: structuredClone(persisted.claudeCode) };
      });
        if (!rejection && outcome.status !== "unavailable") {
      adoptPersistedClaudeCode(config, outcome.value);
      // Pin the committed leaf: an unarmed live snapshot may otherwise keep its old intercept block.
      const committedIntercept = outcome.value?.intercept;
      const liveClaudeCode = { ...(config.claudeCode ?? {}) };
      if (committedIntercept) liveClaudeCode.intercept = structuredClone(committedIntercept);
      else delete liveClaudeCode.intercept;
      config.claudeCode = liveClaudeCode;
        }
        return outcome;
      });
      if (rejection) return jsonResponse({ error: rejection }, 400);
      if (outcome.status === "unavailable") {
        return jsonResponse({ error: `First-party bindings could not be saved (config ${outcome.reason})` }, outcome.reason === "conflict" ? 409 : 500);
      }
      return jsonResponse({ ok: true, modelBindings: readInterceptBindings(config.claudeCode) });
    } catch (error) {
      if (error instanceof WindowsSecretAclSettleTimeoutError) return jsonResponse({ error: "Could not save settings", code: "write_failed", diagnostic: { stage: "ca", cause: "ETIMEDOUT" } }, 500);
      return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  }

  return null;
}

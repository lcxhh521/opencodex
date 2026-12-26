import { COMBO_NAMESPACE } from "../../combos";
import type { CatalogModel, RawEntry } from "./parsing";
import { applyRoutedPersistentLevel } from "./persistent-reasoning";

/**
 * Whether this routed row may borrow Codex client capabilities.
 *
 * Those capabilities are enforced by the desktop, not spoken by the provider.
 * Persistent is the current one. The desktop refuses goal tools unless the
 * thread is already persistent, so a third-party model can use them only after
 * its catalog row lists that level and both Persistent message fields. The
 * provider still receives a ranked effort. Codex's disabled wire spelling
 * stays behind the per-model opt-in in mapReasoningEffort.
 */
export function routedRowBorrowsClientCapabilities(
  model: CatalogModel,
  decision: {
    preserveExactReasoning: boolean;
    forwardAlias: boolean;
    pinnedNativeCustom: boolean;
  },
): boolean {
  return model.provider !== COMBO_NAMESPACE
    && !decision.forwardAlias
    && !decision.preserveExactReasoning
    && !decision.pinnedNativeCustom;
}

/** Stamp the client capabilities this routed row is allowed to borrow. */
export function applyRoutedClientCapabilities(
  entry: RawEntry,
  model: CatalogModel,
  decision: {
    preserveExactReasoning: boolean;
    forwardAlias: boolean;
    pinnedNativeCustom: boolean;
  },
): void {
  if (!routedRowBorrowsClientCapabilities(model, decision)) return;
  applyRoutedPersistentLevel(entry, model.id);
}

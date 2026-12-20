/**
 * Ingest and publish the usage filter index.
 *
 * filter-index.ts still decides when to refresh and re-exports the pieces tests reach.
 */
import { currentUsageLogRevision, usageLogIdentityKey, usageLogRevisionKey, type PersistedUsageEntry, type UsageLogRevision } from "./log";
import { readUsageLedgerRowsAtOffsets, scanUsageLedgerCooperatively, UsageLedgerRebuildRequiredError, type UsageLedgerScanResult } from "./ledger-scanner";
import { holderPidMayBeAlive } from "../lib/process-holder.mjs";
import { randomUUID } from "node:crypto";
import { constants as sqliteConstants, Database } from "bun:sqlite";
import { chmodSync, existsSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  BATCH_BUSY_RETRIES,
  BATCH_BUSY_RETRY_MS,
  MAX_REFRESH_ATTEMPTS,
  META_KEYS,
  USAGE_FILTER_INDEX_DB_FILENAME,
  USAGE_FILTER_INDEX_SCHEMA_VERSION,
  USAGE_FILTER_INDEX_INSERT_BATCH,
  UsageFilterIndexForeignError,
  UsageFilterIndexSourceError,
  UsageFilterIndexHomeChangedError,
  type IndexMeta,
  type UsageFilterIndexSnapshot,
} from "./filter-index-contract";
import {
  classifyDatabase,
  ensureSchema,
  metaNumber,
  metaText,
  readMeta,
  recreateSchema,
  tableNames,
  writeMetaStatements,
} from "./filter-index-schema";
import { hardenSecretPath } from "../lib/windows-secret-acl";
import { preparePrivateSqliteDatabase, SQLITE_SIDECAR_SUFFIXES, UnsafeSqlitePathError } from "../lib/private-sqlite-path";
import { recordOwnedConfigPath } from "../lib/config-ownership";
import { getConfigDir } from "../config";
import { baseProviderLabel } from "../providers/label";
import { usageAttributions } from "./summary";
import { currentUsageFilterIndexTestHooks, hardenSidecars, isBusyError, isCorruptError } from "./filter-index";

const ingestPassesByPath = new Map<string, number>();

export function clearFilterIndexIngestPasses(): void {
  ingestPassesByPath.clear();
}

interface IngestResult {
  scan: UsageLedgerScanResult;
  rows: number;
  minTimestamp: number | null;
  maxTimestamp: number | null;
}

async function ingest(
  db: Database,
  generation: string,
  startAtBytes: number,
  expected: { identityKey: string; digest: string } | null,
  onBatch?: () => void,
): Promise<IngestResult> {
  const insertRow = db.prepare(
    "INSERT OR REPLACE INTO usage_rows (generation, byte_offset, timestamp, api_key_id, client, surface, admission_kind, unattributable) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const insertAttribution = db.prepare(
    "INSERT OR REPLACE INTO usage_attributions (generation, byte_offset, provider, model) VALUES (?, ?, ?, ?)",
  );
  const writeBatch = (batch: Array<{ offset: number; entry: PersistedUsageEntry }>): void => {
    for (const { offset, entry } of batch) {
      // Normalization preserves hand-edited rows with a missing or non-numeric timestamp and
      // a missing model. A null timestamp is selected without a window and excluded by one,
      // exactly as the accumulator treats it.
      const timestamp = Number.isFinite(entry.timestamp) ? entry.timestamp : null;
      let attributions: ReturnType<typeof usageAttributions> = [];
      try {
        attributions = usageAttributions(entry);
      } catch {
        attributions = [];
      }
      const attributable = attributions.filter(attribution =>
        typeof attribution.provider === "string" && typeof attribution.model === "string");
      insertRow.run(
        generation,
        offset,
        timestamp,
        entry.apiKeyId ?? null,
        entry.client ?? null,
        entry.surface ?? null,
        entry.admissionKind ?? null,
        attributable.length === 0 ? 1 : 0,
      );
      for (const attribution of attributable) {
        // Keys are derived from the same attribution helper the accumulator filters with, so
        // the index can over-select but never reject a row the exact filter would keep.
        insertAttribution.run(
          generation,
          offset,
          baseProviderLabel(attribution.provider).toLowerCase(),
          attribution.model.toLowerCase(),
        );
      }
    }
  };
  /**
   * Commit one batch under `BEGIN IMMEDIATE`.
   *
   * A deferred `BEGIN` that later upgrades can fail with SQLITE_BUSY without consulting the
   * busy handler, which is exactly the shape two concurrent rebuilds produce. Taking the write
   * lock up front makes the handler apply, and the short synchronous retry rides out a batch
   * another process is committing.
   */
  const commit = (batch: Array<{ offset: number; entry: PersistedUsageEntry }>): void => {
    for (let attempt = 0; ; attempt += 1) {
      db.exec("BEGIN IMMEDIATE");
      try {
        writeBatch(batch);
        db.exec("COMMIT");
        onBatch?.();
        return;
      } catch (error) {
        try { db.exec("ROLLBACK"); } catch { /* the transaction never started */ }
        if (!isBusyError(error) || attempt >= BATCH_BUSY_RETRIES) throw error;
        Bun.sleepSync(BATCH_BUSY_RETRY_MS);
      }
    }
  };
  let pending: Array<{ offset: number; entry: PersistedUsageEntry }> = [];
  let rows = 0;
  let minTimestamp: number | null = null;
  let maxTimestamp: number | null = null;
  let callbackError: unknown = null;
  try {
    let scan: UsageLedgerScanResult;
    try {
      scan = await scanUsageLedgerCooperatively({
        startAtBytes,
        ...(expected
          ? { expectedIdentityKey: expected.identityKey, expectedProcessedThroughDigest: expected.digest }
          : {}),
        onEntry(entry, offset) {
          try {
            pending.push({ offset, entry });
            rows += 1;
            if (Number.isFinite(entry.timestamp)) {
              if (minTimestamp === null || entry.timestamp < minTimestamp) minTimestamp = entry.timestamp;
              if (maxTimestamp === null || entry.timestamp > maxTimestamp) maxTimestamp = entry.timestamp;
            }
            if (pending.length >= USAGE_FILTER_INDEX_INSERT_BATCH) {
              commit(pending);
              pending = [];
            }
          } catch (error) {
            // An index write failure is not a ledger read failure; keep it classified as one.
            callbackError = error;
            throw error;
          }
        },
      });
    } catch (error) {
      if (error instanceof UsageLedgerRebuildRequiredError) throw error;
      if (callbackError !== null) throw callbackError;
      // A ledger read failure is the authoritative read failing, not the index: surface it.
      throw new UsageFilterIndexSourceError(error);
    }
    if (pending.length > 0) commit(pending);
    return { scan, rows, minTimestamp, maxTimestamp };
  } finally {
    insertRow.finalize();
    insertAttribution.finalize();
  }
}

export function ingestPassesFor(path: string): number {
  return ingestPassesByPath.get(path) ?? 0;
}

function bumpIngestPasses(path: string): number {
  const next = ingestPassesFor(path) + 1;
  ingestPassesByPath.set(path, next);
  return next;
}

export function snapshotFrom(meta: IndexMeta, ingestedRows: number, ingestPasses: number): UsageFilterIndexSnapshot {
  return {
    revision: meta.revision,
    identityKey: usageLogIdentityKey(meta.revision),
    generation: meta.generation,
    indexedOffset: meta.indexedOffset,
    processedThroughDigest: meta.digest,
    indexedRows: meta.indexedRows,
    invalidRows: meta.invalidRows,
    oversizedRows: meta.oversizedRows,
    tornSuffix: meta.tornSuffix,
    minTimestamp: meta.minTimestamp,
    maxTimestamp: meta.maxTimestamp,
    ingestPasses,
    ingestedRows,
  };
}

function earlier(left: number | null, right: number | null): number | null {
  if (left === null) return right;
  if (right === null) return left;
  return Math.min(left, right);
}

function later(left: number | null, right: number | null): number | null {
  if (left === null) return right;
  if (right === null) return left;
  return Math.max(left, right);
}

function discardGeneration(db: Database, generation: string): void {
  db.query("DELETE FROM usage_rows WHERE generation = ?").run(generation);
  db.query("DELETE FROM usage_attributions WHERE generation = ?").run(generation);
  db.query("DELETE FROM usage_filter_index_writers WHERE generation = ?").run(generation);
  db.query("DELETE FROM usage_filter_index_generations WHERE generation = ?").run(generation);
}

/** Whether the process that staged a generation may still run: false only on ESRCH. */
function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  return holderPidMayBeAlive(pid);
}

/**
 * Record the writer that owns a staging generation.
 *
 * The lease is written before the first staged row and removed with the rows, so a generation
 * with rows but no lease cannot belong to a live writer. Reclamation uses the recorded pid as
 * owner evidence; a timestamp alone never deletes a generation whose writer is alive.
 */
function beginStaging(db: Database, path: string, generation: string): void {
  // Registry and lease must become visible together: a reclaimer that saw the registry row
  // without the lease would treat a live writer's generation as abandoned.
  db.exec("BEGIN IMMEDIATE");
  try {
    const now = Date.now();
    db.query("INSERT OR REPLACE INTO usage_filter_index_generations (generation, created_at) VALUES (?, ?)")
      .run(generation, now);
    currentUsageFilterIndexTestHooks()?.betweenStagingWrites?.({ dbPath: path, generation });
    db.query(
      "INSERT OR REPLACE INTO usage_filter_index_writers (generation, pid, started_at, heartbeat_at) VALUES (?, ?, ?, ?)",
    ).run(generation, process.pid, now, now);
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* the close releases the lock */ }
    throw error;
  }
}

function heartbeatLease(db: Database, generation: string): void {
  db.query("UPDATE usage_filter_index_writers SET heartbeat_at = ? WHERE generation = ?")
    .run(Date.now(), generation);
}

function endLease(db: Database, generation: string): void {
  db.query("DELETE FROM usage_filter_index_writers WHERE generation = ?").run(generation);
}

/**
 * Remove staging generations left behind by writers that are gone.
 *
 * Every staging generation writes its lease before its first row and removes it with the rows,
 * so the lease table is the complete set of in-flight generations. A generation is reclaimed
 * only when it is not published and its recorded writer pid is dead; a live writer's staging is
 * never touched, which is what keeps this from repeating the multi-writer row loss it cleans up
 * after. The published generation never has a lease and is never a candidate.
 */
function reclaimAbandonedStaging(db: Database, path: string, published: string): void {
  // Cheap pre-check without the write lock: most refreshes have nothing to reclaim.
  const generations = db.query(
    "SELECT g.generation AS generation, w.pid AS pid FROM usage_filter_index_generations g LEFT JOIN usage_filter_index_writers w ON w.generation = g.generation",
  ).all() as Array<{ generation: string; pid: number | null }>;
  const maybe = new Set<string>();
  for (const entry of generations) {
    if (entry.generation === published) continue;
    // No lease means no live writer ever owned it; a dead pid means its writer is gone.
    if (entry.pid === null || !processAlive(entry.pid)) maybe.add(entry.generation);
  }
  // A lease whose generation is no longer registered cannot belong to a live writer, because
  // registration and the lease commit together.
  const orphanLease = db.query(
    "SELECT 1 AS present FROM usage_filter_index_writers WHERE generation NOT IN (SELECT generation FROM usage_filter_index_generations) LIMIT 1",
  ).get() !== null;
  if (maybe.size === 0 && !orphanLease) return;
  currentUsageFilterIndexTestHooks()?.betweenReclaimCheckAndLock?.({ dbPath: path, candidates: [...maybe] });
  db.exec("BEGIN IMMEDIATE");
  try {
    // Re-read under the write lock: a writer may have registered its lease, or a publish may
    // have moved the watermark, since the pre-check. Eligibility is decided here, not outside.
    const currentPublished = metaText(db, META_KEYS.generation);
    for (const generation of maybe) {
      if (generation === currentPublished) continue;
      const lease = db.query("SELECT pid FROM usage_filter_index_writers WHERE generation = ?")
        .get(generation) as { pid: number } | null;
      if (lease && processAlive(lease.pid)) continue;
      db.query("DELETE FROM usage_rows WHERE generation = ?").run(generation);
      db.query("DELETE FROM usage_attributions WHERE generation = ?").run(generation);
      db.query("DELETE FROM usage_filter_index_writers WHERE generation = ?").run(generation);
      db.query("DELETE FROM usage_filter_index_generations WHERE generation = ?").run(generation);
    }
    // A lease whose generation is no longer registered cannot belong to a live writer:
    // registration is atomic, so this is a leftover record rather than an active one.
    db.query(
      "DELETE FROM usage_filter_index_writers WHERE generation NOT IN (SELECT generation FROM usage_filter_index_generations)",
    ).run();
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* the close releases the lock */ }
    throw error;
  }
}

/** The watermark a publish must still be standing on: the generation and its cursor. */
interface PublishFence {
  generation: string;
  indexedOffset: number;
}

/**
 * Publish one consistent meta snapshot, fenced on the watermark the writer started from.
 *
 * The fence covers the generation and its cursor: a stale append that started at an older offset
 * must not publish over a newer one, because that would regress the cursor and hide the rows in
 * between until the next read. Returns false when another writer moved the watermark first; the
 * caller then discards its staging set and retries. Pruning other generations happens here,
 * inside the fence, and never while they may still be the rows another writer is ingesting.
 */
export function publish(
  db: Database,
  fence: PublishFence,
  next: IndexMeta,
): boolean {
  db.exec("BEGIN IMMEDIATE");
  try {
    if (metaText(db, META_KEYS.generation) !== fence.generation
      || metaNumber(db, META_KEYS.indexedOffset) !== fence.indexedOffset) {
      db.exec("ROLLBACK");
      return false;
    }
    writeMetaStatements(db, next);
    // A published staging generation no longer needs its writer lease.
    endLease(db, next.generation);
    // Delete retired generations by equality. The registry is small and known, so this never
    // scans the row table under the write lock.
    const retired = db.query(
      "SELECT generation FROM usage_filter_index_generations WHERE generation <> ?",
    ).all(next.generation) as Array<{ generation: string }>;
    for (const { generation } of retired) {
      if (generation === "") continue;
      // A live writer still owns its staging generation. Its own publish will fail the fence
      // and retry, so leaving it here is what keeps its rows from being deleted mid-ingest.
      const liveLease = db.query("SELECT pid FROM usage_filter_index_writers WHERE generation = ?")
        .get(generation) as { pid: number } | null;
      if (liveLease && processAlive(liveLease.pid)) continue;
      db.query("DELETE FROM usage_rows WHERE generation = ?").run(generation);
      db.query("DELETE FROM usage_attributions WHERE generation = ?").run(generation);
      db.query("DELETE FROM usage_filter_index_generations WHERE generation = ?").run(generation);
      // Drop a dead writer's record with its generation; a live writer keeps its lease so the
      // fence can make it retry rather than look abandoned.
      db.query("DELETE FROM usage_filter_index_writers WHERE generation = ?").run(generation);
    }
    db.exec("COMMIT");
    return true;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* the close releases the lock */ }
    throw error;
  }
}

function assertHomeUnchanged(dir: string): void {
  if (getConfigDir() !== dir) throw new UsageFilterIndexHomeChangedError();
}

export async function rebuild(
  db: Database,
  dir: string,
  path: string,
  prior: IndexMeta,
): Promise<UsageFilterIndexSnapshot | null> {
  const staging = randomUUID();
  beginStaging(db, path, staging);
  let published = false;
  try {
    await currentUsageFilterIndexTestHooks()?.afterStagingRegistered?.({ dbPath: path, generation: staging });
    const result = await ingest(db, staging, 0, null, () => heartbeatLease(db, staging));
    const next: IndexMeta = {
      schemaVersion: USAGE_FILTER_INDEX_SCHEMA_VERSION,
      generation: staging,
      revision: result.scan.revision,
      indexedOffset: result.scan.processedThroughBytes,
      digest: result.scan.processedThroughDigest,
      indexedRows: result.rows,
      invalidRows: result.scan.invalidRows,
      oversizedRows: result.scan.oversizedRows,
      minTimestamp: result.minTimestamp,
      maxTimestamp: result.maxTimestamp,
      tornSuffix: result.scan.tornSuffix,
    };
    await currentUsageFilterIndexTestHooks()?.beforePublish?.({
      dbPath: path,
      stagedGeneration: staging,
      publishedGeneration: prior.generation,
    });
    // The ledger this ingest read is the live home's; publishing it under another home would
    // mix two installations.
    assertHomeUnchanged(dir);
    if (!publish(db, { generation: prior.generation, indexedOffset: prior.indexedOffset }, next)) {
      return null;
    }
    published = true;
    await currentUsageFilterIndexTestHooks()?.afterPublish?.({ dbPath: path, generation: staging });
    hardenSidecars(path);
    return snapshotFrom(next, result.rows, bumpIngestPasses(path));
  } finally {
    if (!published) {
      // A failed or crashed attempt must not leave its staging behind.
      discardGeneration(db, staging);
      endLease(db, staging);
    }
  }
}

export async function append(
  db: Database,
  dir: string,
  path: string,
  meta: IndexMeta,
): Promise<UsageFilterIndexSnapshot | null> {
  const result = await ingest(db, meta.generation, meta.indexedOffset, {
    identityKey: usageLogIdentityKey(meta.revision),
    digest: meta.digest,
  });
  const next: IndexMeta = {
    ...meta,
    revision: result.scan.revision,
    indexedOffset: result.scan.processedThroughBytes,
    digest: result.scan.processedThroughDigest,
    indexedRows: meta.indexedRows + result.rows,
    // The append re-read the suffix the previous scan left unterminated, so its old diagnostic is
    // replaced: a line the writer has since finished must stop counting as torn.
    invalidRows: meta.invalidRows - (meta.tornSuffix === "invalid" ? 1 : 0) + result.scan.invalidRows,
    oversizedRows: meta.oversizedRows - (meta.tornSuffix === "oversized" ? 1 : 0) + result.scan.oversizedRows,
    minTimestamp: earlier(meta.minTimestamp, result.minTimestamp),
    maxTimestamp: later(meta.maxTimestamp, result.maxTimestamp),
    tornSuffix: result.scan.tornSuffix,
  };
  await currentUsageFilterIndexTestHooks()?.beforePublish?.({
    dbPath: path,
    stagedGeneration: meta.generation,
    publishedGeneration: meta.generation,
  });
  assertHomeUnchanged(dir);
  if (!publish(db, { generation: meta.generation, indexedOffset: meta.indexedOffset }, next)) {
    return null;
  }
  await currentUsageFilterIndexTestHooks()?.afterPublish?.({ dbPath: path, generation: meta.generation });
  hardenSidecars(path);
  return snapshotFrom(next, result.rows, ingestPassesFor(path));
}

/**
 * Bring the projection up to the ledger's current EOF, appending only new complete rows.
 *
 * A same-size file whose revision metadata moved is a rewrite or replacement, not an append,
 * so it rebuilds. An append is verified by the scanner's boundary digest before any of its
 * rows are retained. Returns null when another writer won the publish race.
 */
async function refreshOnce(
  db: Database,
  dir: string,
  path: string,
): Promise<UsageFilterIndexSnapshot | null> {
  assertHomeUnchanged(dir);
  const meta = readMeta(db);
  reclaimAbandonedStaging(db, path, meta.generation);
  const revision = currentUsageLogRevision();
  if (meta.schemaVersion !== USAGE_FILTER_INDEX_SCHEMA_VERSION
    || !meta.generation
    || usageLogIdentityKey(meta.revision) !== usageLogIdentityKey(revision)) {
    return rebuildOrRetry(db, dir, path, meta);
  }
  if (revision === null) return snapshotFrom(meta, 0, ingestPassesFor(path));
  // Growth is measured against the physical size the snapshot recorded, not the processed
  // boundary: a torn suffix leaves the file larger than the boundary without being new content,
  // and treating that as growth would let a same-size rewrite masquerade as an append.
  const recordedSize = meta.revision?.size ?? 0;
  if (revision.size < recordedSize) return rebuildOrRetry(db, dir, path, meta);
  // A projection from before the torn suffix was recorded may still count a line the writer has
  // since finished, and an idle ledger would keep that warning forever. Only a rebuild can tell;
  // it runs once, and a projection without diagnostics keeps its rows.
  if (meta.tornSuffix === "unknown" && (meta.invalidRows > 0 || meta.oversizedRows > 0)) {
    return rebuildOrRetry(db, dir, path, meta);
  }
  if (revision.size === recordedSize) {
    if (meta.revision && usageLogRevisionKey(meta.revision) === usageLogRevisionKey(revision)) {
      return snapshotFrom(meta, 0, ingestPassesFor(path));
    }
    return rebuildOrRetry(db, dir, path, meta);
  }
  try {
    return await append(db, dir, path, meta);
  } catch (error) {
    // The append suffix failed the boundary digest: the ledger was rewritten under the
    // projection, so the answer is a full rebuild, not another attempt at the same suffix.
    if (error instanceof UsageLedgerRebuildRequiredError) {
      return rebuildOrRetry(db, dir, path, meta);
    }
    throw error;
  }
}

export async function rebuildOrRetry(
  db: Database,
  dir: string,
  path: string,
  meta: IndexMeta,
): Promise<UsageFilterIndexSnapshot | null> {
  try {
    return await rebuild(db, dir, path, meta);
  } catch (error) {
    if (error instanceof UsageLedgerRebuildRequiredError) return null;
    throw error;
  }
}

export async function refreshWithRetry(
  db: Database,
  dir: string,
  path: string,
): Promise<UsageFilterIndexSnapshot> {
  let lastError: unknown;
  for (let attempt = 0; attempt < MAX_REFRESH_ATTEMPTS; attempt += 1) {
    try {
      const snapshot = await refreshOnce(db, dir, path);
      if (snapshot) return snapshot;
    } catch (error) {
      if (error instanceof UsageLedgerRebuildRequiredError) {
        lastError = error;
        continue;
      }
      // A corrupt file this module owns is derived data: recreate its own tables and retry.
      if (isCorruptError(error) && attempt === 0) {
        try {
          recreateSchema(db);
          continue;
        } catch {
          throw error;
        }
      }
      throw error;
    }
  }
  throw lastError ?? new Error("usage filter index refresh did not settle");
}


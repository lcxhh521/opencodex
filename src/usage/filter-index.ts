/**
 * Derived candidate index for filtered usage queries (#7846).
 *
 * `usage.jsonl` stays the only authority. This module maintains a rebuildable SQLite
 * projection that records, per complete ledger row, its byte offset and the few fields a
 * filtered `GET /api/usage` selects on: timestamp, API-key id, client/surface/admission
 * labels, and one row per provider/model attribution the row can match. A filtered query
 * asks the index which rows qualify, then re-reads and normalizes only those rows.
 *
 * The alternative was a per-filter full scan: 143k rows cost roughly 25 seconds each time a
 * new provider/model/key/window combination is requested, and the work was repeated for
 * every distinct filter. Here the expensive pass happens once -- the initial build, and
 * again only when the ledger is replaced -- and every later query, including a brand-new
 * filter, reads a bounded candidate set.
 *
 * Crash and multi-process contract:
 * - Rows belong to a generation. Meta names the one published generation; readers only ever
 *   select rows of that generation, bounded by the published byte offset.
 * - A rebuild stages a fresh generation and publishes it in one short transaction that
 *   re-checks the generation it started from. Nothing deletes another writer's staged rows
 *   while it is still ingesting; only a successful publish prunes other generations. An
 *   interrupted rebuild therefore leaves the previously published generation intact, so a
 *   crash can never turn a complete projection into a complete-looking zero.
 * - An append writes into the published generation and publishes its new offset, digest,
 *   counts and span in the same transaction. A crash mid-append leaves rows beyond the
 *   published offset, which readers ignore and the next append replays idempotently.
 * - Two writers that stage concurrently get distinct generations, so neither can mix the
 *   other's rows. The loser's publish is fenced out and it retries against the winner.
 * - Metadata is written by one transaction; there is no window where the cursor, digest,
 *   counts and span describe different scans.
 *
 * Bounds and identity:
 * - Ingest reuses `scanUsageLedgerCooperatively`, so the 1 MiB row ceiling, the 1 MiB
 *   chunk, the cooperative yield, the opened-EOF snapshot boundary, and the
 *   path/dev/inode/birthtime identity with its 64 KiB boundary digest all stay owned by the
 *   ledger scanner rather than being re-implemented here.
 * - A replaced, truncated, or same-size rewritten ledger rebuilds the projection. Rows are
 *   only ever appended to the projection; the ledger is never truncated or rewritten.
 * - An index that disagrees with the ledger (a recorded offset no longer frames a complete
 *   row) is discarded and rebuilt rather than served partially.
 * - A file at the index path that is not this projection is never modified, and a passive
 *   management read never creates, writes or registers anything.
 *
 * Rebuild cost: the initial build normalizes every row once. It is cooperative, so the
 * event loop yields between chunks, and it is persisted, so a restart does not repeat it.
 * The projection stores offsets and keys, not row bodies, which keeps it far smaller than
 * the ledger it indexes. A nonselective filter (no provider/model/key, `client=all`,
 * `device=all`) still has to normalize every row in its window; the index makes the
 * selection exact, not sublinear.
 */
import {
  BATCH_BUSY_RETRIES,
  BATCH_BUSY_RETRY_MS,
  BUSY_RETRY_DELAYS_MS,
  MAX_REFRESH_ATTEMPTS,
  META_KEYS,
  META_TABLE,
  REBUILD_RETRY_DELAYS_MS,
  RETAINED_WAL_LIMIT_BYTES,
  SQLITE_BUSY_TIMEOUT_MS,
  USAGE_FILTER_INDEX_DB_FILENAME,
  USAGE_FILTER_INDEX_INSERT_BATCH,
  USAGE_FILTER_INDEX_SCHEMA_VERSION,
  UsageFilterIndexForeignError,
  UsageFilterIndexHomeChangedError,
  UsageFilterIndexPageError,
  UsageFilterIndexSourceError,
  type IndexMeta,
  type UsageFilterCandidateRead,
  type UsageFilterIndexQuery,
  type UsageFilterIndexSnapshot,
  type UsageFilterIndexTestHooks,
  type UsageFilterQueryStats,
} from "./filter-index-contract";
export {
  USAGE_FILTER_INDEX_DB_FILENAME,
  USAGE_FILTER_INDEX_INSERT_BATCH,
  USAGE_FILTER_INDEX_SCHEMA_VERSION,
  UsageFilterIndexForeignError,
  UsageFilterIndexHomeChangedError,
  UsageFilterIndexPageError,
  UsageFilterIndexSourceError,
  type UsageFilterCandidateRead,
  type UsageFilterIndexQuery,
  type UsageFilterIndexSnapshot,
  type UsageFilterIndexTestHooks,
  type UsageFilterQueryStats,
};
import { constants as sqliteConstants, Database } from "bun:sqlite";
import {
  append,
  clearFilterIndexIngestPasses,
  ingestPassesFor,
  publish,
  rebuild,
  refreshWithRetry,
  snapshotFrom,
} from "./filter-index-ingest";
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
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync } from "node:fs";
import { getConfigDir } from "../config";
import { recordOwnedConfigPath } from "../lib/config-ownership";
import {
  preparePrivateSqliteDatabase,
  SQLITE_SIDECAR_SUFFIXES,
  UnsafeSqlitePathError,
} from "../lib/private-sqlite-path";
import { hardenSecretPath } from "../lib/windows-secret-acl";
import { baseProviderLabel } from "../providers/label";
import {
  currentUsageLogRevision,
  usageLogIdentityKey,
  usageLogRevisionKey,
  type PersistedUsageEntry,
  type UsageLogRevision,
} from "./log";
import {
  readUsageLedgerRowsAtOffsets,
  scanUsageLedgerCooperatively,
  UsageLedgerRebuildRequiredError,
  type UsageLedgerScanResult,
} from "./ledger-scanner";
import { USAGE_CODEX_CLIENT_LABELS, type UsageSourceFilter } from "./source-filter";
import { usageAttributions } from "./summary";
import type { UsageTimeWindow } from "./time-range";
import { holderPidMayBeAlive } from "../lib/process-holder.mjs";


let ingestFlight: { path: string; promise: Promise<UsageFilterIndexSnapshot> } | null = null;
const rebuildRequestedPaths = new Set<string>();
/** Index paths whose kept sidecars this process has already registered for uninstall. */
const sidecarOwnershipChecked = new Set<string>();
let testHooks: UsageFilterIndexTestHooks | null = null;
export function currentUsageFilterIndexTestHooks(): UsageFilterIndexTestHooks | null {
  return testHooks;
}

export function usageFilterIndexPath(configDir: string): string {
  return `${configDir.replace(/[\\/]+$/, "")}/${USAGE_FILTER_INDEX_DB_FILENAME}`;
}

function indexPathForCurrentHome(): string {
  return usageFilterIndexPath(getConfigDir());
}

function errorCode(error: unknown): unknown {
  return error !== null && typeof error === "object" && "code" in error
    ? (error as { code?: unknown }).code
    : undefined;
}

export function isBusyError(error: unknown): boolean {
  const code = errorCode(error);
  if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") return true;
  const message = error instanceof Error ? error.message : "";
  return /database is locked|database table is locked/i.test(message);
}

export function isCorruptError(error: unknown): boolean {
  const code = errorCode(error);
  return code === "SQLITE_CORRUPT" || code === "SQLITE_NOTADB";
}

function keepWalSidecars(db: Database): void {
  db.fileControl(sqliteConstants.SQLITE_FCNTL_PERSIST_WAL, 1);
  db.exec(`PRAGMA journal_size_limit = ${RETAINED_WAL_LIMIT_BYTES}`);
}

/**
 * Register the WAL sidecars that now persist beside this projection.
 *
 * Creation registers the sidecar names up front, but an existing file skips that: a 0-byte
 * projection left by a crash between the private create and the first open, or one whose names
 * were never recorded. Its sidecars now persist and would otherwise survive uninstall. Called only
 * after the file classified as this projection and WAL mode is on, so every sidecar present is
 * this database's own. Sidecars appear only once SQLite has used the WAL, so the path is
 * remembered only when both exist and were offered for registration; until then each open checks.
 */
function registerKeptSidecars(dir: string, path: string): void {
  if (sidecarOwnershipChecked.has(path)) return;
  // The same crash leaves the projection file itself unrecorded; it is this projection now.
  recordOwnedConfigPath(dir, path);
  let present = 0;
  for (const suffix of ["-wal", "-shm"] as const) {
    const sidecar = `${path}${suffix}`;
    if (!existsSync(sidecar)) continue;
    recordOwnedConfigPath(dir, sidecar);
    present += 1;
  }
  if (present === 2) sidecarOwnershipChecked.add(path);
}

function openIndexForWrite(dir: string, path: string): Database {
  const existed = existsSync(path);
  preparePrivateSqliteDatabase(path);
  const db = new Database(path, { create: true });
  try {
    // Before the first read: another process creating or writing the projection holds its lock
    // for a moment, and that must wait (then retry), never read as a foreign file.
    db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
    const classification = classifyDatabase(db);
    if (classification === "foreign") throw new UsageFilterIndexForeignError();
    keepWalSidecars(db);
    if (!existed) {
      // Register only names this module is about to create; an existing sidecar may belong to
      // something else and is never adopted.
      recordOwnedConfigPath(dir, path);
      for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
        const sidecar = `${path}${suffix}`;
        if (!existsSync(sidecar)) recordOwnedConfigPath(dir, sidecar);
      }
      if (process.platform !== "win32") {
        try { chmodSync(path, 0o600); } catch { /* platform may ignore chmod */ }
      }
      hardenSecretPath(path, { required: false });
    }
    db.exec("PRAGMA journal_mode = WAL");
    registerKeptSidecars(dir, path);
    ensureSchema(db, classification);
    return db;
  } catch (error) {
    try { db.close(); } catch { /* already closed */ }
    throw error;
  }
}

/** Sidecars inherit the database's mode on creation; re-assert it after the first write. */
export function hardenSidecars(path: string): void {
  if (process.platform === "win32") return;
  for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
    try { chmodSync(`${path}${suffix}`, 0o600); } catch { /* not created yet */ }
  }
}

function openIndexForRead(path: string): Database {
  try {
    return new Database(path, { readonly: true });
  } catch (error) {
    // A WAL left without its index (a crash, or a writer that exited abruptly) cannot be
    // opened read-only; the read-write handle recovers it on open. Never create a database
    // that vanished: a missing file means the projection is gone, not that it should be
    // recreated without the private-path and ownership checks.
    if (!existsSync(path)) throw error;
    const db = new Database(path, { create: false });
    try {
      if (classifyDatabase(db) !== "ours") throw new UsageFilterIndexForeignError();
      keepWalSidecars(db);
      return db;
    } catch (inner) {
      try { db.close(); } catch { /* already closed */ }
      throw inner;
    }
  }
}

async function refreshUsageFilterIndex(
  dir: string,
  path: string,
): Promise<UsageFilterIndexSnapshot> {
  if (ingestFlight?.path === path) return ingestFlight.promise;
  const promise = (async () => {
    const db = openIndexForWrite(dir, path);
    try {
      if (rebuildRequestedPaths.delete(path)) {
        const rebuilt = await rebuild(db, dir, path, readMeta(db));
        return rebuilt ?? await refreshWithRetry(db, dir, path);
      }
      return await refreshWithRetry(db, dir, path);
    } finally {
      // A reader in another process can still pin the WAL; then this checkpoint is partial (SQLite
      // reports that as a result row, not an error) and a later writer's TRUNCATE empties it once
      // no reader pins it. The close itself never empties a kept WAL that still has frames.
      try { db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } catch { /* the close below still runs */ }
      db.close();
    }
  })();
  ingestFlight = { path, promise };
  try {
    return await promise;
  } finally {
    if (ingestFlight?.promise === promise) ingestFlight = null;
  }
}

interface CandidateBranch {
  /** Stable branch name; used to label a page statement in diagnostics and `EXPLAIN` seams. */
  label: string;
  sql: string;
  values: Array<string | number>;
}

/**
 * One branch of the candidate select. `paged` adds the keyset bound `byte_offset > ?`; the caller
 * appends the cursor value at the end of each branch's values.
 *
 * Every branch is served by an index whose key order is `(generation, <equality prefix>,
 * byte_offset, ...)`, so `ORDER BY byteOffset` walks the index and the `LIMIT` stops the scan.
 * That is the whole point of the split: a compound `UNION` cannot keep that order, because
 * SQLite sorts each compound operand, so the previous single-statement pager re-materialized and
 * sorted the entire candidate range on every page. The branches are merged in JS by offset
 * instead, which keeps the one ascending-order contract the accumulator and the tests rely on.
 */
function candidateBranches(
  query: UsageFilterIndexQuery,
  snapshot: UsageFilterIndexSnapshot,
  paged: boolean,
): CandidateBranch[] {
  const attrClauses: string[] = [];
  const attrValues: Array<string | number> = [];
  const rowClauses: string[] = [];
  const rowValues: Array<string | number> = [];
  const usesAttributions = query.provider !== null || query.model !== null;
  if (query.provider !== null) {
    attrClauses.push("a.provider = ?");
    attrValues.push(query.provider);
  }
  if (query.model !== null) {
    attrClauses.push("a.model = ?");
    attrValues.push(query.model);
  }
  if (query.apiKeyId !== null) {
    rowClauses.push("r.api_key_id = ?");
    rowValues.push(query.apiKeyId);
  }
  const device = query.sourceFilter?.device;
  if (device?.kind === "no-key") rowClauses.push("r.api_key_id IS NULL");
  else if (device?.kind === "key") {
    rowClauses.push("r.api_key_id = ?");
    rowValues.push(device.id);
  } else if (device?.kind === "unconfigured") {
    rowClauses.push("r.admission_kind = 'configured' AND r.api_key_id IS NOT NULL AND r.api_key_id <> ''");
    const ids = query.configuredApiKeyIds ?? [];
    if (ids.length > 0) {
      rowClauses.push(`r.api_key_id NOT IN (${ids.map(() => "?").join(", ")})`);
      rowValues.push(...ids);
    }
  }
  const client = query.sourceFilter?.client;
  // Each alternative is its own index-friendly predicate. Keeping the Codex and unknown
  // expansions as an OR inside one scan made SQLite walk the whole generation; as separate
  // branches each one searches the client index. The Codex roster is expanded one label per
  // branch for the same reason a pager needs it: `client IN (...)` matches across several key
  // values, so SQLite cannot also deliver ascending `byte_offset` from the index and sorts the
  // whole match set on every page. Separate equalities keep each branch a single ordered seek.
  const clientAlternatives: Array<{ clauses: string[]; values: Array<string | number> }> = [];
  if (client === "codex") {
    for (const label of USAGE_CODEX_CLIENT_LABELS) {
      clientAlternatives.push({ clauses: ["r.client = ?"], values: [label] });
    }
    // Mirrors matchesUsageSource: legacy Codex-surface rows are included too.
    clientAlternatives.push({ clauses: ["r.client IS NULL AND r.surface IS NULL"], values: [] });
  } else if (client === "unknown") {
    clientAlternatives.push({ clauses: ["r.client = ?"], values: ["unknown"] });
    // Mirrors matchesUsageSource: attributed-but-unclassified rows are unknown too.
    clientAlternatives.push({ clauses: ["r.client IS NULL AND r.surface IS NOT NULL"], values: [] });
  } else if (client !== undefined && client !== "all") {
    clientAlternatives.push({ clauses: ["r.client = ?"], values: [client] });
  } else {
    clientAlternatives.push({ clauses: [], values: [] });
  }
  if (query.window) {
    // A row without a usable timestamp is excluded, exactly as the accumulator skips it.
    rowClauses.push("r.timestamp >= ? AND r.timestamp <= ?");
    rowValues.push(query.window.since, query.window.until);
  }
  // A paged read starts every branch cursor at the append offset instead (see candidatePager): a
  // second lower bound on the same column makes SQLite seek from afterOffset on every page.
  if (query.afterOffset !== undefined && !paged) {
    rowClauses.push("r.byte_offset >= ?");
    rowValues.push(query.afterOffset);
  }
  // The indexed offset is where the next unindexed row starts. Pages run in separate
  // transactions, so a concurrent refresh can index a row at exactly that offset mid-read.
  rowClauses.push("r.byte_offset < ?");
  rowValues.push(snapshot.indexedOffset);
  const alternativeSql = clientAlternatives
    .map(alternative => alternative.clauses.length > 0 ? `(${alternative.clauses.join(" AND ")})` : "")
    .filter(clause => clause !== "")
    .join(" OR ");
  const rowSql = [rowClauses.join(" AND "), alternativeSql === "" ? "" : `(${alternativeSql})`]
    .filter(clause => clause !== "")
    .join(" AND ");
  if (!usesAttributions) {
    // Force the matching index for a selective row predicate. Without it SQLite's default
    // estimate prefers the row primary key, which examines every row in the ledger even when
    // one API key or client matches a handful.
    const baseIndex = rowAccessIndexWithoutClient(query);
    const cursor = paged ? " AND r.byte_offset > ?" : "";
    return clientAlternatives.map((alternative, ordinal) => {
      const index = alternative.clauses.length > 0 ? "idx_usage_rows_client" : baseIndex;
      const clauses = [...rowClauses, ...alternative.clauses];
      return {
        label: `row[${ordinal}]${index ? ` ${index}` : " primary key"}`,
        sql: `SELECT r.byte_offset AS byteOffset FROM usage_rows r${index ? ` INDEXED BY ${index}` : ""} WHERE r.generation = ? AND ${clauses.join(" AND ")}${cursor}`,
        values: [snapshot.generation, ...rowValues, ...alternative.values],
      };
    });
  }
  // Drive from the attribution index rather than scanning the row range: SQLite's default
  // estimate otherwise prefers the row primary key, which examines every row in the ledger.
  // A provider+model equality pair uses the tight `(provider, model, byte_offset)` index; a lone
  // provider or model still needs an offset-ordered index or the page would sort every match.
  const attrIndex = query.provider !== null && query.model !== null
    ? "idx_usage_attr_provider"
    : query.provider !== null
      ? "idx_usage_attr_provider_offset"
      : "idx_usage_attr_model_offset";
  // Rows with no usable attribution are selected too: the accumulator is what decides, and a
  // hand-edited row with a missing model must fail a provider/model filter exactly as the
  // streaming read does rather than disappear from the result.
  return [
    {
      label: `attribution ${attrIndex}`,
      sql: `SELECT DISTINCT a.byte_offset AS byteOffset FROM usage_attributions a INDEXED BY ${attrIndex} WHERE a.generation = ? AND ${attrClauses.join(" AND ")} AND a.byte_offset < ? AND EXISTS (SELECT 1 FROM usage_rows r WHERE r.generation = a.generation AND r.byte_offset = a.byte_offset AND ${rowSql})${paged ? " AND a.byte_offset > ?" : ""}`,
      values: [
        snapshot.generation,
        ...attrValues,
        snapshot.indexedOffset,
        ...rowValues,
        ...clientAlternatives.flatMap(alternative => alternative.values),
      ],
    },
    {
      label: "unattributable",
      sql: `SELECT r.byte_offset AS byteOffset FROM usage_rows r INDEXED BY idx_usage_rows_unattributable WHERE r.generation = ? AND r.unattributable = 1 AND ${rowSql}${paged ? " AND r.byte_offset > ?" : ""}`,
      values: [
        snapshot.generation,
        ...rowValues,
        ...clientAlternatives.flatMap(alternative => alternative.values),
      ],
    },
  ];
}

/** The index that answers the non-client part of a row-only filter. */
function rowAccessIndexWithoutClient(query: UsageFilterIndexQuery): string | null {
  if (query.apiKeyId !== null) return "idx_usage_rows_key";
  const device = query.sourceFilter?.device;
  if (device?.kind === "no-key" || device?.kind === "key") return "idx_usage_rows_key";
  if (device?.kind === "unconfigured") return "idx_usage_rows_admission";
  // The window is a residual predicate over a byte-offset-ordered index rather than a seek into
  // a timestamp-ordered one. A timestamp prefix cannot also deliver ascending `byte_offset`
  // without sorting, so the choice is a sort of every match on every page or one monotonic pass
  // over the generation's index entries; the latter is what a streaming scan would cost anyway.
  if (query.window) return "idx_usage_rows_window";
  return null;
}

export const CANDIDATE_PAGE_SIZE = 2_000;

/**
 * The page statements behind the candidate pager: each branch seeks from the page cursor and
 * stops at the page size, so a late page reads at most `CANDIDATE_PAGE_SIZE` rows per branch and
 * never sorts. The pager merges the branch pages by offset; the cursor value is appended at the
 * end of each branch's values, followed by the page size, when the statement runs.
 */
function candidatePageStatements(
  query: UsageFilterIndexQuery,
  snapshot: UsageFilterIndexSnapshot,
): Array<{ label: string; sql: string; values: Array<string | number> }> {
  return candidateBranches(query, snapshot, true).map(branch => ({
    label: branch.label,
    sql: `${branch.sql} ORDER BY byteOffset LIMIT ?`,
    values: branch.values,
  }));
}

/**
 * Keyset pager over the candidate select: bounded pages, each validated in its own transaction.
 *
 * Each branch is its own statement so its index order supplies `ORDER BY byteOffset`, and each
 * keeps its own fetch cursor plus the rows it fetched but the last page did not need. Those rows
 * are carried into the next page instead of being fetched again: the whole read therefore touches
 * each candidate about once, bounded by one page of surplus per branch, and never grows with the
 * number of pages already served. Merging the branch heads yields one ascending, de-duplicated
 * page; an offset that appears in two branches is emitted once because every head at that value is
 * consumed together.
 */
function candidatePager(
  db: Database,
  snapshot: UsageFilterIndexSnapshot,
  query: UsageFilterIndexQuery,
): Pick<UsageFilterCandidateRead, "candidateRows" | "nextPage"> {
  // An append read starts at its offset; the cursor is exclusive, so start one byte before it.
  const startCursor = (query.afterOffset ?? 0) - 1;
  const branches = candidatePageStatements(query, snapshot).map(branch => ({
    statement: db.query(branch.sql),
    values: branch.values,
    /** Ascending matches fetched after `fetchCursor` but not yet returned. */
    pending: [] as number[],
    /** Read position in `pending`; advancing it keeps draining linear instead of shifting. */
    head: 0,
    /** The last offset this branch fetched; each branch bounds its own next fetch by it. */
    fetchCursor: startCursor,
    exhausted: false,
  }));
  let cursor = startCursor;
  const pager = {
    candidateRows: 0,
    /**
     * Returns the next bounded page of ascending offsets, re-validating schema and generation
     * inside its own transaction; a changed generation throws `UsageLedgerRebuildRequiredError`.
     */
    nextPage(): number[] {
      try {
        db.exec("BEGIN");
        const meta = readMeta(db);
        if (meta.schemaVersion !== USAGE_FILTER_INDEX_SCHEMA_VERSION
          || meta.generation !== snapshot.generation) {
          throw new UsageLedgerRebuildRequiredError("content_changed");
        }
        const offsets: number[] = [];
        while (offsets.length < CANDIDATE_PAGE_SIZE) {
          // Refill only a branch that ran dry, so a candidate fetched once is never fetched again.
          for (const branch of branches) {
            if (branch.head < branch.pending.length || branch.exhausted) continue;
            branch.pending.length = 0;
            branch.head = 0;
            const rows = branch.statement.all(
              ...branch.values,
              branch.fetchCursor,
              CANDIDATE_PAGE_SIZE,
            ) as Array<{ byteOffset: number }>;
            let accepted = 0;
            for (const row of rows) {
              // A branch that ignored its own bound cannot re-offer an already fetched offset.
              if (row.byteOffset <= branch.fetchCursor) continue;
              branch.fetchCursor = row.byteOffset;
              branch.pending.push(row.byteOffset);
              accepted += 1;
            }
            // A short page is the end; so is a page that made no progress, which stops a branch
            // that returns the same rows from spinning the merge without advancing the cursor.
            if (rows.length < CANDIDATE_PAGE_SIZE || accepted === 0) branch.exhausted = true;
          }
          let lowest: number | null = null;
          for (const branch of branches) {
            const value = branch.pending[branch.head];
            if (value !== undefined && (lowest === null || value < lowest)) lowest = value;
          }
          if (lowest === null) break;
          // Consume every head holding that offset, which de-duplicates across branches.
          for (const branch of branches) {
            if (branch.pending[branch.head] === lowest) branch.head += 1;
          }
          // Defensive: the merge only moves forward, so a rewind is a branch contract violation.
          if (lowest > cursor) {
            cursor = lowest;
            offsets.push(lowest);
          }
        }
        db.exec("COMMIT");
        pager.candidateRows += offsets.length;
        return offsets;
      } catch (error) {
        try { db.exec("ROLLBACK"); } catch { /* nothing to roll back */ }
        // A generation change keeps the rebuild retry; every other index-side failure means
        // this projection cannot serve the page, so the caller streams the ledger instead.
        if (error instanceof UsageLedgerRebuildRequiredError) throw error;
        // Paging cannot repair a damaged projection; ask the next active refresh to rebuild it.
        if (isCorruptError(error)) requestUsageFilterIndexRebuild();
        throw new UsageFilterIndexPageError(error);
      }
    },
  };
  return pager;
}

/** A published generation with a nonzero row count must actually hold rows. */
function hasPublishedRows(db: Database, generation: string): boolean {
  return db.query("SELECT 1 AS present FROM usage_rows WHERE generation = ? LIMIT 1")
    .get(generation) !== null;
}

/** A validated, open handle on the published generation; the caller closes `db`. */
interface PublishedProjection {
  db: Database;
  snapshot: UsageFilterIndexSnapshot;
}

/**
 * Refreshes the projection, then opens the published generation. Throws
 * `UsageLedgerRebuildRequiredError` when the published meta moved under the open.
 */
async function openActive(dir: string, path: string): Promise<PublishedProjection> {
  const refreshed = await refreshUsageFilterIndex(dir, path);
  testHooks?.afterRefresh?.({ dbPath: path });
  const db = openIndexForRead(path);
  try {
    db.exec("BEGIN");
    try {
      const meta = readMeta(db);
      if (meta.schemaVersion !== USAGE_FILTER_INDEX_SCHEMA_VERSION
        || meta.generation !== refreshed.generation) {
        throw new UsageLedgerRebuildRequiredError("content_changed");
      }
      const snapshot: UsageFilterIndexSnapshot = {
        ...snapshotFrom(meta, 0, ingestPassesFor(path)),
        ingestedRows: refreshed.ingestedRows,
        ingestPasses: refreshed.ingestPasses,
      };
      if (meta.indexedRows > 0 && !hasPublishedRows(db, meta.generation)) {
        // The published generation claims rows it no longer has. Never serve that as a
        // complete zero; drop the projection and rebuild. The refresh alone cannot see this
        // (the cursor and identity still match), so the rebuild must be requested explicitly.
        requestUsageFilterIndexRebuild();
        throw new UsageLedgerRebuildRequiredError("content_changed");
      }
      db.exec("COMMIT");
      return { db, snapshot };
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch { /* nothing to roll back */ }
      throw error;
    }
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Wraps an open projection in the keyset pager; the reader owns and closes the handle. */
function candidateReader(
  { db, snapshot }: PublishedProjection,
  query: UsageFilterIndexQuery,
): UsageFilterCandidateRead {
  try {
    const pager = candidatePager(db, snapshot, query);
    return {
      snapshot,
      get candidateRows() { return pager.candidateRows; },
      nextPage: () => pager.nextPage(),
      close: () => db.close(),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

/**
 * Refresh the projection, then select the candidate offsets for one filter.
 *
 * Returns null when the projection cannot be used -- a foreign file at its path, an unsafe or
 * unwritable path, a full disk, or sustained write contention -- so the caller falls back to
 * the streaming read. A failure to read `usage.jsonl` itself is rethrown: that is the
 * authoritative source failing, not the acceleration.
 */
export async function readUsageFilterCandidates(
  query: UsageFilterIndexQuery,
): Promise<UsageFilterCandidateRead | null> {
  return withActiveProjection(projection => candidateReader(projection, query));
}

/**
 * Refresh and open the published projection, retrying a moved publish or brief contention, then
 * hand it to `use`, which owns the handle. Returns null when the projection cannot be used.
 */
async function withActiveProjection<T>(
  use: (projection: PublishedProjection) => T | Promise<T>,
): Promise<T | null> {
  // Capture the home once: every open and ownership registration for this call must target the
  // directory the flight was keyed on, even if the environment changes mid-flight.
  const dir = getConfigDir();
  const path = usageFilterIndexPath(dir);
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await use(await openActive(dir, path));
    } catch (error) {
      if (error instanceof UsageFilterIndexSourceError) throw error;
      // A changed home never heals on a re-check; every later open targets the new directory.
      if (error instanceof UsageFilterIndexHomeChangedError) {
        return null;
      }
      // A foreign classification or unsafe-path flag can still be a transient view: the file at
      // this path can be replaced mid-flight, or a sidecar appears or vanishes mid-stat while
      // another writer transacts. Give them the short re-check schedule before degrading, exactly
      // like a moved publish.
      if (error instanceof UsageLedgerRebuildRequiredError
        || error instanceof UsageFilterIndexForeignError
        || error instanceof UnsafeSqlitePathError) {
        const delay = REBUILD_RETRY_DELAYS_MS[attempt];
        if (delay === undefined) return null;
        if (testHooks?.beforeRetryDelay?.({ dbPath: path, attempt, delayMs: delay }) !== true) {
          await new Promise<void>(resolve => setTimeout(resolve, delay));
        }
        continue;
      }
      if (isBusyError(error)) {
        // Contention, including a peer still creating the projection, is waited out briefly rather
        // than read as a foreign file. The bound is the BUSY_RETRY_DELAYS_MS sum (85 ms) plus up to
        // four busy timeouts before the request falls back to the streaming read.
        const delay = BUSY_RETRY_DELAYS_MS[attempt];
        if (delay === undefined) return null;
        testHooks?.beforeBusyRetry?.({ dbPath: path, attempt });
        if (testHooks?.beforeRetryDelay?.({ dbPath: path, attempt, delayMs: delay }) !== true) {
          await new Promise<void>(resolve => setTimeout(resolve, delay));
        }
        continue;
      }
      // Any other index-side failure (permissions, disk full, a corrupt file) degrades to the
      // streaming read rather than failing a request the authoritative scan can answer.
      return null;
    }
  }
}

/** One distinct source combination in a window and how many rows carry it. */
export interface UsageSourceGroup {
  client: string | null;
  surface: string | null;
  apiKeyId: string | null;
  admissionKind: string | null;
  requests: number;
}

export interface UsageSourceGroupRead {
  snapshot: UsageFilterIndexSnapshot;
  groups: UsageSourceGroup[];
}

/** Ledger bytes folded per SQL statement; each slice is its own short transaction. */
export const USAGE_SOURCE_GROUP_SLICE_BYTES = 32 * 1024 * 1024;
/** More distinct combinations than this means the projection is not the right tool; stream. */
export const MAX_USAGE_SOURCE_GROUPS = 65_536;

/**
 * Count rows per (client, surface, API key, admission) combination inside `window`.
 *
 * The source picker needs counts for every app and device option at once; selecting candidate
 * offsets and re-reading the ledger would normalize every row in the window. These four columns
 * are exactly what `matchesUsageSource` reads, so grouping by them in the projection gives the
 * caller the same answer without touching `usage.jsonl`. The fold walks the published generation
 * in byte-offset slices of the primary key, re-checks the generation in every slice and yields
 * between slices, so a large ledger never holds the event loop for one long statement.
 *
 * Returns null when the projection cannot serve the read (see `readUsageFilterCandidates`) or the
 * window holds more than `MAX_USAGE_SOURCE_GROUPS` combinations; the caller then streams.
 */
export async function readUsageSourceGroups(window: UsageTimeWindow): Promise<UsageSourceGroupRead | null> {
  return withActiveProjection(async ({ db, snapshot }) => {
    try {
      const statement = db.query(
        "SELECT client, surface, api_key_id AS apiKeyId, admission_kind AS admissionKind, COUNT(*) AS requests "
        + "FROM usage_rows WHERE generation = ? AND byte_offset >= ? AND byte_offset < ? "
        + "AND timestamp >= ? AND timestamp <= ? GROUP BY client, surface, api_key_id, admission_kind",
      );
      const groups = new Map<string, UsageSourceGroup>();
      for (let start = 0; start < snapshot.indexedOffset; start += USAGE_SOURCE_GROUP_SLICE_BYTES) {
        if (start > 0) await new Promise<void>(resolve => setTimeout(resolve, 0));
        const end = Math.min(start + USAGE_SOURCE_GROUP_SLICE_BYTES, snapshot.indexedOffset);
        db.exec("BEGIN");
        try {
          const meta = readMeta(db);
          if (meta.schemaVersion !== USAGE_FILTER_INDEX_SCHEMA_VERSION || meta.generation !== snapshot.generation) {
            throw new UsageLedgerRebuildRequiredError("content_changed");
          }
          const rows = statement.all(snapshot.generation, start, end, window.since, window.until) as UsageSourceGroup[];
          db.exec("COMMIT");
          for (const row of rows) {
            const key = JSON.stringify([row.client, row.surface, row.apiKeyId, row.admissionKind]);
            const existing = groups.get(key);
            if (existing) existing.requests += row.requests;
            else groups.set(key, { ...row });
          }
        } catch (error) {
          try { db.exec("ROLLBACK"); } catch { /* nothing to roll back */ }
          if (isCorruptError(error)) requestUsageFilterIndexRebuild();
          throw error;
        }
        if (groups.size > MAX_USAGE_SOURCE_GROUPS) return null;
      }
      // The slices yielded: a ledger replaced or rewritten meanwhile (retention, a restore) has not
      // been re-indexed yet, so these counts may include rows it no longer holds. The same check
      // the candidate reader runs before trusting its offsets raises a rebuild, which retries.
      await readUsageLedgerRowsAtOffsets({
        offsets: [],
        expectedIdentityKey: snapshot.identityKey,
        expectedRevisionKey: usageLogRevisionKey(snapshot.revision),
        expectedProcessedThroughBytes: snapshot.indexedOffset,
        expectedProcessedThroughDigest: snapshot.processedThroughDigest,
        expectedFileSize: snapshot.revision?.size,
      });
      return { snapshot, groups: [...groups.values()] };
    } finally {
      db.close();
    }
  });
}

export interface UsageApiKeyRollupGroup {
  apiKeyId: string;
  totalRequests: number;
  requests7d: number;
  lastUsedAt: number | null;
}

/** Group attribution in bounded slices of the validated published projection. */
export async function readUsageApiKeyRollupGroups(configuredIds: string[], cutoff: number): Promise<{
  snapshot: UsageFilterIndexSnapshot;
  groups: UsageApiKeyRollupGroup[];
  attributionSince: number | null;
} | null> {
  const ids = [...new Set(configuredIds.filter(Boolean))];
  if (configuredIds.length > 900) return null;
  return withActiveProjection(async ({ db, snapshot }) => {
    try {
      const usable = "timestamp BETWEEN -8640000000000000 AND 8640000000000000";
      const groupStatement = ids.length ? db.query(
        `SELECT api_key_id AS apiKeyId, COUNT(*) AS totalRequests, SUM(CASE WHEN ${usable} AND timestamp >= ? THEN 1 ELSE 0 END) AS requests7d, MAX(CASE WHEN ${usable} THEN timestamp END) AS lastUsedAt, SUM(CASE WHEN ${usable} AND (timestamp < -62167219200000 OR timestamp >= 253402300800000) THEN 1 ELSE 0 END) AS extendedYears FROM usage_rows WHERE generation = ? AND byte_offset >= ? AND byte_offset < ? AND admission_kind = 'configured' AND api_key_id IN (${ids.map(() => "?").join(",")}) GROUP BY api_key_id`,
      ) : null;
      const sinceStatement = db.query(`SELECT MIN(timestamp) AS since FROM usage_rows WHERE generation = ? AND byte_offset >= ? AND byte_offset < ? AND admission_kind IS NOT NULL AND admission_kind != '' AND ${usable}`);
      const groups = new Map<string, UsageApiKeyRollupGroup>();
      let attributionSince: number | null = null;
      for (let start = 0; start < snapshot.indexedOffset; start += USAGE_SOURCE_GROUP_SLICE_BYTES) {
        if (start > 0) await new Promise<void>(resolve => setTimeout(resolve, 0));
        const end = Math.min(start + USAGE_SOURCE_GROUP_SLICE_BYTES, snapshot.indexedOffset);
        db.exec("BEGIN");
        try {
          const meta = readMeta(db);
          if (meta.schemaVersion !== USAGE_FILTER_INDEX_SCHEMA_VERSION || meta.generation !== snapshot.generation) throw new UsageLedgerRebuildRequiredError("content_changed");
          const rows = groupStatement ? groupStatement.all(cutoff, snapshot.generation, start, end, ...ids) as (UsageApiKeyRollupGroup & { extendedYears: number })[] : [];
          const since = (sinceStatement.get(snapshot.generation, start, end) as { since: number | null }).since;
          db.exec("COMMIT");
          if (since !== null && (attributionSince === null || since < attributionSince)) attributionSince = since;
          // The accumulator compares ISO strings; extended years do not sort chronologically.
          if (rows.some(row => row.extendedYears > 0)) return null;
          for (const row of rows) {
            const old = groups.get(row.apiKeyId);
            if (!old) groups.set(row.apiKeyId, { apiKeyId: row.apiKeyId, totalRequests: row.totalRequests, requests7d: row.requests7d, lastUsedAt: row.lastUsedAt });
            else {
              old.totalRequests += row.totalRequests; old.requests7d += row.requests7d;
              if (row.lastUsedAt !== null && (old.lastUsedAt === null || row.lastUsedAt > old.lastUsedAt)) old.lastUsedAt = row.lastUsedAt;
            }
          }
        } catch (error) {
          try { db.exec("ROLLBACK"); } catch { /* nothing to roll back */ }
          if (isCorruptError(error)) requestUsageFilterIndexRebuild();
          throw error;
        }
      }
      await readUsageLedgerRowsAtOffsets({ offsets: [], expectedIdentityKey: snapshot.identityKey, expectedRevisionKey: usageLogRevisionKey(snapshot.revision), expectedProcessedThroughBytes: snapshot.indexedOffset, expectedProcessedThroughDigest: snapshot.processedThroughDigest, expectedFileSize: snapshot.revision?.size });
      return { snapshot, groups: [...groups.values()], attributionSince };
    } finally { db.close(); }
  });
}

/**
 * Read the projection without writing anything, for a passive management read.
 *
 * Returns a published prefix projection when its boundary is still valid, even if the ledger has
 * grown past it. The caller validates and streams the unindexed suffix. No database, WAL or
 * ownership write happens here.
 */
export async function readUsageFilterCandidatesPassive(
  query: UsageFilterIndexQuery,
): Promise<UsageFilterCandidateRead | null> {
  const path = indexPathForCurrentHome();
  if (!existsSync(path)) return null;
  let db: Database;
  try {
    db = new Database(path, { readonly: true });
  } catch {
    return null;
  }
  try {
    // A foreign SQLite file that happens to carry a meta table is not this projection.
    const tables = new Set(tableNames(db));
    if (!tables.has(META_TABLE)
      || !tables.has("usage_rows")
      || !tables.has("usage_attributions")
      || !tables.has("usage_filter_index_writers")) {
      throw new UsageFilterIndexForeignError();
    }
    db.exec("BEGIN");
    try {
      const meta = readMeta(db);
      const revision = currentUsageLogRevision();
      if (meta.schemaVersion !== USAGE_FILTER_INDEX_SCHEMA_VERSION || !meta.generation) {
        throw new UsageLedgerRebuildRequiredError("content_changed");
      }
      if (!revision
        || usageLogIdentityKey(meta.revision) !== usageLogIdentityKey(revision)
        || revision.size < meta.indexedOffset
        || (meta.tornSuffix === "unknown" && (meta.invalidRows > 0 || meta.oversizedRows > 0))) {
        throw new UsageLedgerRebuildRequiredError("content_changed");
      }
      const snapshot = snapshotFrom(meta, 0, 0);
      // The exact revision match above already proves the ledger is the one indexed; the
      // empty read keeps the passive path on the same validation as the active one.
      await readUsageLedgerRowsAtOffsets({
        offsets: [],
        expectedIdentityKey: snapshot.identityKey,
        expectedRevisionKey: usageLogRevisionKey(snapshot.revision),
        expectedProcessedThroughBytes: snapshot.indexedOffset,
        expectedProcessedThroughDigest: snapshot.processedThroughDigest,
        expectedFileSize: snapshot.revision?.size,
      });
      if (meta.indexedRows > 0 && !hasPublishedRows(db, meta.generation)) {
        // Same guard as the active read: a published generation that lost its rows must not
        // be reported as a complete zero.
        throw new UsageLedgerRebuildRequiredError("content_changed");
      }
      const pager = candidatePager(db, snapshot, query);
      db.exec("COMMIT");
      return {
        snapshot,
        get candidateRows() { return pager.candidateRows; },
        nextPage: () => pager.nextPage(),
        close: () => {
          db.close();
        },
      };
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch { /* read-only transaction */ }
      throw error;
    }
  } catch {
    try { db.exec("ROLLBACK"); } catch { /* transaction may not have started */ }
    db.close();
    return null;
  }
}

/**
 * Test seam: the SQLite plan for one filter's candidate statements, one labeled block per branch.
 * `paged` explains the statement the pager actually runs, including its keyset bound and `LIMIT`;
 * the unpaged form is the same branch without the cursor. Neither form may sort: an index-ordered
 * branch is the contract that keeps a page proportional to its page size rather than to the
 * candidate set.
 */
export function usageFilterCandidatePlan(
  query: UsageFilterIndexQuery,
  options: { paged?: boolean } = {},
): string[] {
  const path = indexPathForCurrentHome();
  const db = new Database(path, { readonly: true });
  try {
    const meta = readMeta(db);
    const snapshot = snapshotFrom(meta, 0, 0);
    const statements = options.paged
      ? candidatePageStatements(query, snapshot)
      : candidateBranches(query, snapshot, false)
        .map(branch => ({ label: branch.label, sql: branch.sql, values: branch.values }));
    return statements.flatMap(statement => {
      const params = options.paged
        ? [...statement.values, 0, CANDIDATE_PAGE_SIZE]
        : statement.values;
      const rows = db.query(`EXPLAIN QUERY PLAN ${statement.sql}`).all(...params) as
        Array<{ detail: string }>;
      return [`-- ${statement.label}`, ...rows.map(row => row.detail)];
    });
  } finally {
    db.close();
  }
}

/** Test seam: simulate a crash or a competing writer at the publish boundary. */
export function setUsageFilterIndexTestHooksForTests(hooks: UsageFilterIndexTestHooks | null): void {
  testHooks = hooks;
}

/** Discard the projection on the next refresh; used when an offset no longer frames a row. */
export function requestUsageFilterIndexRebuild(): void {
  rebuildRequestedPaths.add(indexPathForCurrentHome());
}

/** Test-only process-state reset for isolated harnesses. */
export function resetUsageFilterIndexForTests(): void {
  ingestFlight = null;
  clearFilterIndexIngestPasses();
  rebuildRequestedPaths.clear();
  sidecarOwnershipChecked.clear();
  testHooks = null;
}

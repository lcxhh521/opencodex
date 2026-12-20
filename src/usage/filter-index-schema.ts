/**
 * Schema and metadata for the usage filter index.
 *
 * Opening the database and ingesting rows stay in filter-index.ts.
 */
import { constants as sqliteConstants, Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
  META_KEYS,
  META_TABLE,
  SCHEMA_DDL,
  USAGE_FILTER_INDEX_SCHEMA_VERSION,
  UsageFilterIndexForeignError,
  type IndexMeta,
} from "./filter-index-contract";
import type { UsageLogRevision } from "./log";
import { isBusyError } from "./filter-index";

export function metaText(db: Database, key: string): string {
  const row = db.query(`SELECT value FROM ${META_TABLE} WHERE key = ?`).get(key) as
    | { value: string }
    | undefined;
  return row?.value ?? "";
}

export function metaNumber(db: Database, key: string): number {
  const value = metaText(db, key);
  if (value === "") return 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function setMeta(db: Database, key: string, value: string | number): void {
  db.query(
    `INSERT INTO ${META_TABLE} (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(key, String(value));
}

export function readMeta(db: Database): IndexMeta {
  const path = metaText(db, META_KEYS.sourcePath);
  const revision: UsageLogRevision | null = path
    ? {
      path,
      dev: metaText(db, META_KEYS.sourceDev),
      ino: metaText(db, META_KEYS.sourceIno),
      birthtimeMs: metaNumber(db, META_KEYS.sourceBirthtimeMs),
      size: metaNumber(db, META_KEYS.sourceSize),
      mtimeMs: metaNumber(db, META_KEYS.sourceMtimeMs),
      ctimeMs: metaNumber(db, META_KEYS.sourceCtimeMs),
    }
    : null;
  const minTimestamp = metaText(db, META_KEYS.minTimestamp);
  const maxTimestamp = metaText(db, META_KEYS.maxTimestamp);
  return {
    schemaVersion: metaNumber(db, META_KEYS.schemaVersion),
    generation: metaText(db, META_KEYS.generation),
    revision,
    indexedOffset: metaNumber(db, META_KEYS.indexedOffset),
    digest: metaText(db, META_KEYS.boundaryDigest),
    indexedRows: metaNumber(db, META_KEYS.indexedRows),
    invalidRows: metaNumber(db, META_KEYS.invalidRows),
    oversizedRows: metaNumber(db, META_KEYS.oversizedRows),
    minTimestamp: minTimestamp === "" ? null : Number(minTimestamp),
    maxTimestamp: maxTimestamp === "" ? null : Number(maxTimestamp),
    tornSuffix: tornSuffixFrom(metaText(db, META_KEYS.tornSuffix)),
  };
}

function tornSuffixFrom(value: string): IndexMeta["tornSuffix"] {
  return value === "none" || value === "invalid" || value === "oversized" ? value : "unknown";
}

export function writeMetaStatements(db: Database, meta: IndexMeta): void {
  setMeta(db, META_KEYS.schemaVersion, meta.schemaVersion);
  setMeta(db, META_KEYS.generation, meta.generation);
  setMeta(db, META_KEYS.sourcePath, meta.revision?.path ?? "");
  setMeta(db, META_KEYS.sourceDev, meta.revision?.dev ?? "");
  setMeta(db, META_KEYS.sourceIno, meta.revision?.ino ?? "");
  setMeta(db, META_KEYS.sourceBirthtimeMs, meta.revision?.birthtimeMs ?? 0);
  setMeta(db, META_KEYS.sourceSize, meta.revision?.size ?? 0);
  setMeta(db, META_KEYS.sourceMtimeMs, meta.revision?.mtimeMs ?? 0);
  setMeta(db, META_KEYS.sourceCtimeMs, meta.revision?.ctimeMs ?? 0);
  setMeta(db, META_KEYS.indexedOffset, meta.indexedOffset);
  setMeta(db, META_KEYS.boundaryDigest, meta.digest);
  setMeta(db, META_KEYS.indexedRows, meta.indexedRows);
  setMeta(db, META_KEYS.invalidRows, meta.invalidRows);
  setMeta(db, META_KEYS.oversizedRows, meta.oversizedRows);
  setMeta(db, META_KEYS.minTimestamp, meta.minTimestamp === null ? "" : meta.minTimestamp);
  setMeta(db, META_KEYS.maxTimestamp, meta.maxTimestamp === null ? "" : meta.maxTimestamp);
  setMeta(db, META_KEYS.tornSuffix, meta.tornSuffix);
}

function emptyMeta(generation: string): IndexMeta {
  return {
    schemaVersion: USAGE_FILTER_INDEX_SCHEMA_VERSION,
    generation,
    revision: null,
    indexedOffset: 0,
    digest: "",
    indexedRows: 0,
    invalidRows: 0,
    oversizedRows: 0,
    minTimestamp: null,
    maxTimestamp: null,
    tornSuffix: "none",
  };
}

export function tableNames(db: Database): string[] {
  const rows = db.query(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
  ).all() as Array<{ name: string }>;
  return rows.map(row => row.name);
}

/**
 * `fresh` is an empty database, `ours` carries this projection's meta table, anything else is
 * foreign. Contention is not an answer: a lock held by another writer rethrows, so the caller
 * retries instead of classifying a projection it simply could not read yet as someone else's.
 */
export function classifyDatabase(db: Database): "fresh" | "ours" | "foreign" {
  let names: string[];
  try {
    names = tableNames(db);
  } catch (error) {
    if (isBusyError(error)) throw error;
    return "foreign";
  }
  if (names.length === 0) return "fresh";
  // Require a data table as well as the meta table: a foreign database that happens to use the
  // meta table's name is not this projection and must never have its tables dropped.
  const ours = names.includes(META_TABLE)
    && (names.includes("usage_rows") || names.includes("usage_attributions"));
  return ours ? "ours" : "foreign";
}

/**
 * Create the schema in one transaction, deciding under the write lock.
 *
 * Two processes can both see the empty file. Created table by table, the second could observe the
 * meta table without the data tables and classify a half-built projection as foreign, giving up
 * the index for that request. One transaction makes the schema appear whole, and re-reading the
 * table list under the lock adopts a schema another process finished first.
 */
function createSchema(db: Database): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    const classification = classifyDatabase(db);
    if (classification === "foreign") throw new UsageFilterIndexForeignError();
    if (classification === "fresh") {
      db.exec(SCHEMA_DDL);
      const generation = randomUUID();
      writeMetaStatements(db, emptyMeta(generation));
      db.query("INSERT OR REPLACE INTO usage_filter_index_generations (generation, created_at) VALUES (?, ?)")
        .run(generation, Date.now());
    }
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* the close releases the lock */ }
    throw error;
  }
}

/**
 * Recreate the projection's own tables. Only called for a database already classified as
 * ours, so a file this module did not create is never dropped.
 *
 * `onlyIfStale` re-reads the schema under the write lock first: two processes that both saw an
 * outdated schema must not have the second drop the tables (and any staged rows) the first just
 * recreated.
 */
export function recreateSchema(db: Database, options: { onlyIfStale?: boolean } = {}): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    if (options.onlyIfStale && schemaIsCurrent(db)) {
      db.exec("COMMIT");
      return;
    }
    db.exec("DROP TABLE IF EXISTS usage_rows");
    db.exec("DROP TABLE IF EXISTS usage_attributions");
    db.exec("DROP TABLE IF EXISTS usage_filter_index_writers");
    db.exec("DROP TABLE IF EXISTS usage_filter_index_generations");
    db.exec(`DROP TABLE IF EXISTS ${META_TABLE}`);
    db.exec(SCHEMA_DDL);
    const generation = randomUUID();
    writeMetaStatements(db, emptyMeta(generation));
    db.query("INSERT OR REPLACE INTO usage_filter_index_generations (generation, created_at) VALUES (?, ?)")
      .run(generation, Date.now());
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* the close below releases the lock */ }
    throw error;
  }
}

function schemaIsCurrent(db: Database): boolean {
  const tables = new Set(tableNames(db));
  return metaNumber(db, META_KEYS.schemaVersion) === USAGE_FILTER_INDEX_SCHEMA_VERSION
    && tables.has("usage_rows")
    && tables.has("usage_attributions")
    && tables.has("usage_filter_index_writers")
    && tables.has("usage_filter_index_generations");
}

export function ensureSchema(db: Database, classification: "fresh" | "ours"): void {
  if (classification === "fresh") {
    createSchema(db);
    // Another process may have created the schema first; verify it like any existing one.
  }
  if (schemaIsCurrent(db)) return;
  // A schema change can alter column shape, so the derived tables are recreated rather than
  // migrated. The ledger is untouched and the next refresh rebuilds from it.
  recreateSchema(db, { onlyIfStale: true });
}

/**
 * Keep the WAL and shared-memory sidecars after the last connection closes.
 *
 * SQLite's default deletes both on the final close, so every filtered query created and removed two
 * entries in the config directory. On Windows that churn is not free: the config directory's ACL
 * memo is keyed on its change time, so the next config load re-ran icacls over the directory, the
 * inherited-ACE rewrite moved usage.jsonl's ChangeTime, and both the usage aggregate and this
 * index then rebuilt from the whole ledger. macOS's system SQLite already persists WAL; this makes
 * every platform behave that way. Read-only connections never delete the sidecars, so only the
 * connections that can write set it, and only after the file classified as this projection: a
 * foreign WAL database keeps SQLite's default and leaves nothing behind.
 *
 * The writer also checkpoints with TRUNCATE before it closes (see refreshUsageFilterIndex), so a
 * clean close leaves the kept WAL empty on every SQLite build: a large rebuild does not leave its
 * bytes on disk, and no stale frames remain to replay into whatever file later sits at this path.
 * The size limit bounds the WAL between checkpoints.
 */

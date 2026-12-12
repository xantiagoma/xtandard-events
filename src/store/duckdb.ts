/**
 * The DuckDB event store: in-process analytics on `@duckdb/node-api` (Node and Bun). The report
 * SQL is the shared Drizzle SQL layer (`src/store/sql/`), rendered by Drizzle's Postgres dialect
 * and bound natively by DuckDB; only the JSON reads differ ({@link duckdbDialect}). It adds
 * Parquet export / import (`COPY … TO … (FORMAT parquet)`, `read_parquet`), locally or on
 * S3 / R2 / GCS through DuckDB's `httpfs` (ADR 0013).
 *
 * @module
 */

import { DuckDBInstance, type DuckDBConnection } from "@duckdb/node-api";
import { sql, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { ACTIVITY_TYPES, type StoredEvent } from "../schema.ts";
import { normalizeExport } from "../reports/list.ts";
import type {
  EventStore,
  EventStoreCapabilities,
  ParquetCredentials,
  ParquetExportQuery,
  ParquetExportResult,
  ParquetImportOptions,
  ParquetImportResult,
} from "./contract.ts";
import { bucketExpr } from "./sql/dialect.ts";
import { duckdbDialect } from "./sql/dialect-duckdb.ts";
import { createMutex, type Executor } from "./sql/exec.ts";
import { tableNames, type TableNames } from "./sql/schema.ts";
import { createSqlEventStore } from "./sql/store.ts";

/** Options for {@link createDuckdbEventStore}. */
export interface DuckdbEventStoreOptions {
  /**
   * A database file (created when missing), or `":memory:"` (the default). Ignored when
   * `instance` is given.
   */
  path?: string;
  /**
   * An open `DuckDBInstance` to share (the store opens its own connection on it and never
   * closes the instance).
   */
  instance?: DuckDBInstance;
  /** Table name prefix, `[a-z_][a-z0-9_]*`. Default `"xtandard_events_"`. */
  tablePrefix?: string;
  /** Override capability flags. */
  capabilities?: Partial<EventStoreCapabilities>;
  /** New person ids. Default `prs_` + ULID. */
  generateId?: () => string;
  /** Clock for identity ordering. Default `Date.now`. */
  now?: () => number;
}

/** The DuckDB event store: an {@link EventStore} with Parquet export / import and raw SQL. */
export interface DuckdbEventStore extends EventStore {
  /** The table names in use. */
  readonly tables: TableNames;
  exportParquet(query: ParquetExportQuery): Promise<ParquetExportResult>;
  importParquet(path: string, options?: ParquetImportOptions): Promise<ParquetImportResult>;
  /**
   * Run a read-only-by-convention SQL statement on the store's connection and get plain rows
   * (`BIGINT` as `number` when safe). `$1`, `$2`… bind `params`. For BI / agents (`sql: true`).
   */
  query<T = Record<string, unknown>>(text: string, params?: readonly unknown[]): Promise<T[]>;
  /** The store's DuckDB connection (opened on first use). */
  connection(): Promise<DuckDBConnection>;
  /** Close the connection, and the instance when the store opened it. */
  close(): Promise<void>;
}

type DuckValue = string | number | bigint | boolean | null;

const pg = new PgDialect();

/** A bound value: integers as `BIGINT` (DuckDB infers `INTEGER` for small JS numbers). */
function bindValue(v: unknown): DuckValue {
  if (v === undefined || v === null) return null;
  if (typeof v === "number") return Number.isSafeInteger(v) ? BigInt(v) : v;
  if (typeof v === "string" || typeof v === "boolean" || typeof v === "bigint") return v;
  if (v instanceof Date) return v.toISOString();
  return JSON.stringify(v);
}

/** A result value: safe `BIGINT` / `HUGEINT` as `number`. */
function readValue(v: unknown): unknown {
  if (typeof v === "bigint") {
    return v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(v)
      : v;
  }
  return v;
}

async function runRows(
  conn: DuckDBConnection,
  text: string,
  params: readonly unknown[],
): Promise<Record<string, unknown>[]> {
  const reader = await conn.runAndReadAll(
    text,
    params.length ? (params.map(bindValue) as never) : undefined,
  );
  const rows = reader.getRowObjectsJS() as Record<string, unknown>[];
  for (const row of rows) for (const k of Object.keys(row)) row[k] = readValue(row[k]);
  return rows;
}

/**
 * An executor over one DuckDB connection. Every statement and transaction is serialized on it
 * (a transaction on a connection would otherwise see the statements of concurrent callers).
 */
function duckdbExecutor(connect: () => Promise<DuckDBConnection>): {
  exec: Executor;
  raw: (text: string, params: readonly unknown[]) => Promise<Record<string, unknown>[]>;
} {
  const lock = createMutex();
  const run = async (query: SQL) => {
    const { sql: text, params } = pg.sqlToQuery(query);
    return runRows(await connect(), text, params);
  };
  const make = (inTx: boolean): Executor => {
    const exec: Executor = {
      all: async <T>(query: SQL) => (inTx ? run(query) : lock(() => run(query))) as Promise<T[]>,
      tx: (fn) => {
        if (inTx) return fn(exec);
        return lock(async () => {
          const conn = await connect();
          await conn.run("BEGIN TRANSACTION");
          try {
            const result = await fn(make(true));
            await conn.run("COMMIT");
            return result;
          } catch (error) {
            await conn.run("ROLLBACK");
            throw error;
          }
        });
      },
    };
    return exec;
  };
  return {
    exec: make(false),
    raw: (text, params) => lock(async () => runRows(await connect(), text, params)),
  };
}

/** A single-quoted SQL string literal (for the places DuckDB takes no parameters). */
const literal = (s: string): string => `'${s.replaceAll("'", "''")}'`;

/** `true` for an `s3://`, `r2://`, `gs://` / `gcs://` or `http(s)://` path. */
export const isRemoteParquetPath = (path: string): boolean =>
  /^(s3|r2|gs|gcs|https?):\/\//i.test(path);

let secretCounter = 0;

const SECRET_TYPES: readonly string[] = ["s3", "r2", "gcs"];

/** `error` with every credential value (raw or SQL-escaped) replaced by `***`. */
function redactCredentials(error: unknown, credentials: ParquetCredentials): Error {
  const values = [credentials.keyId, credentials.secret, credentials.sessionToken].filter(
    (v): v is string => typeof v === "string" && v.length > 0,
  );
  let message = error instanceof Error ? error.message : String(error);
  for (const v of values) {
    message = message.split(v).join("***").split(v.replaceAll("'", "''")).join("***");
  }
  return new Error(`DuckDB refused the Parquet credentials: ${message}`);
}

/**
 * The `CREATE OR REPLACE TEMPORARY SECRET` statement for {@link ParquetCredentials} (scoped to
 * the bucket of `path` when it has one).
 */
export function parquetSecretSql(
  name: string,
  credentials: ParquetCredentials,
  path?: string,
): string {
  const c = credentials;
  // `TYPE` is a keyword, not a string: never let a value become SQL (or an error echoing the rest).
  if (!SECRET_TYPES.includes(c.type)) {
    throw new TypeError(`credentials.type must be one of ${SECRET_TYPES.join(", ")}`);
  }
  if (c.urlStyle !== undefined && c.urlStyle !== "path" && c.urlStyle !== "vhost") {
    throw new TypeError(`credentials.urlStyle must be "path" or "vhost"`);
  }
  const parts = [`TYPE ${c.type}`, `KEY_ID ${literal(c.keyId)}`, `SECRET ${literal(c.secret)}`];
  if (c.sessionToken) parts.push(`SESSION_TOKEN ${literal(c.sessionToken)}`);
  if (c.region) parts.push(`REGION ${literal(c.region)}`);
  if (c.endpoint) parts.push(`ENDPOINT ${literal(c.endpoint)}`);
  if (c.accountId) parts.push(`ACCOUNT_ID ${literal(c.accountId)}`);
  if (c.urlStyle) parts.push(`URL_STYLE ${literal(c.urlStyle)}`);
  if (c.useSsl !== undefined) parts.push(`USE_SSL ${c.useSsl ? "true" : "false"}`);
  const bucket = path?.match(/^([a-z0-9]+:\/\/[^/]+)/i)?.[1];
  if (bucket) parts.push(`SCOPE ${literal(bucket)}`);
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`invalid secret name ${name}`);
  return `CREATE OR REPLACE TEMPORARY SECRET ${name} (${parts.join(", ")})`;
}

const EVENT_COLUMN_NAMES = [
  "id",
  "project",
  "message_id",
  "type",
  "event",
  "distinct_id",
  "user_id",
  "anonymous_id",
  "group_id",
  "timestamp",
  "received_at",
  "sent_at",
  "properties",
  "traits",
  "context",
  "ip",
  "country",
  "region",
  "city",
  "bot",
] as const;

const quoted = (c: string) => `"${c}"`;
const COLUMNS = EVENT_COLUMN_NAMES.map(quoted).join(", ");
const COMPRESSIONS = ["zstd", "snappy", "gzip", "uncompressed"];

/** The typed projection of a Parquet file onto the events columns (`project` optionally fixed). */
function importProjection(project: string | undefined): SQL {
  const cast = (c: string, type: string) =>
    sql.raw(`CAST(${quoted(c)} AS ${type}) AS ${quoted(c)}`);
  return sql.join(
    EVENT_COLUMN_NAMES.map((c) => {
      if (c === "project" && project !== undefined)
        return sql`CAST(${project} AS VARCHAR) AS "project"`;
      if (c === "timestamp" || c === "received_at" || c === "sent_at") return cast(c, "BIGINT");
      if (c === "properties" || c === "context") {
        return sql.raw(`COALESCE(CAST(${quoted(c)} AS JSON), CAST('{}' AS JSON)) AS ${quoted(c)}`);
      }
      if (c === "traits") return cast(c, "JSON");
      if (c === "bot") return sql.raw(`COALESCE(CAST(bot AS BOOLEAN), false) AS bot`);
      return cast(c, "VARCHAR");
    }),
    sql`, `,
  );
}

/**
 * Create a DuckDB {@link EventStore}. The connection opens on first use; call `migrate()` once
 * (idempotent). Needs the `@duckdb/node-api` peer.
 *
 * @example
 * ```ts
 * import { createDuckdbEventStore } from "@xtandard/events/store/duckdb";
 *
 * const store = createDuckdbEventStore({ path: "./events.duckdb" });
 * await store.migrate();
 * await store.exportParquet({ project: "app", path: "./app.parquet" });
 * ```
 */
export function createDuckdbEventStore(options: DuckdbEventStoreOptions = {}): DuckdbEventStore {
  const tables = tableNames(options.tablePrefix);
  const ownsInstance = options.instance === undefined;
  let opened: Promise<{ instance: DuckDBInstance; conn: DuckDBConnection }> | undefined;
  let closed = false;
  const open = () =>
    (opened ??= (async () => {
      const instance =
        options.instance ?? (await DuckDBInstance.create(options.path ?? ":memory:"));
      const conn = await instance.connect();
      // The shared bucket arithmetic divides integers with `/` (Postgres / SQLite semantics).
      await conn.run("SET SESSION integer_division = true");
      return { instance, conn };
    })());
  const connect = async () => {
    if (closed) throw new Error("The DuckDB event store is closed");
    return (await open()).conn;
  };
  const { exec, raw } = duckdbExecutor(connect);
  const capabilities: Partial<EventStoreCapabilities> = { parquet: true, ...options.capabilities };
  const base = createSqlEventStore({
    exec,
    dialect: duckdbDialect,
    tables,
    capabilities,
    generateId: options.generateId,
    now: options.now,
  });
  const rollups = base.capabilities.rollups;
  const T = { events: sql.raw(tables.events), rollups: sql.raw(tables.dailyRollups) };

  async function withSecret<R>(
    ex: Executor,
    credentials: ParquetCredentials | undefined,
    path: string,
    fn: () => Promise<R>,
  ): Promise<R> {
    if (!credentials) return fn();
    const name = `xtandard_events_secret_${secretCounter++}`;
    const statement = parquetSecretSql(name, credentials, path);
    try {
      await ex.all(sql.raw(statement));
    } catch (error) {
      // DuckDB errors quote the statement: it holds the secret.
      throw redactCredentials(error, credentials);
    }
    try {
      return await fn();
    } finally {
      await ex.all(sql.raw(`DROP TEMPORARY SECRET IF EXISTS ${name}`));
    }
  }

  async function exportParquet(query: ParquetExportQuery): Promise<ParquetExportResult> {
    const q = normalizeExport(query);
    const compression = query.compression ?? "zstd";
    if (!COMPRESSIONS.includes(compression)) throw new Error(`unknown compression ${compression}`);
    const conds: SQL[] = [sql`e.project = ${q.project}`];
    if (q.from !== null) conds.push(sql`e."timestamp" >= ${q.from}`);
    if (q.to !== null) conds.push(sql`e."timestamp" < ${q.to}`);
    if (q.personId !== null) {
      conds.push(
        sql`e.distinct_id IN (SELECT distinct_id FROM ${sql.raw(tables.identities)} WHERE project = ${q.project} AND person_id = ${q.personId})`,
      );
    }
    const select = sql`SELECT ${sql.raw(EVENT_COLUMN_NAMES.map((c) => `e.${quoted(c)}`).join(", "))} FROM ${T.events} e WHERE ${sql.join(conds, sql` AND `)} ORDER BY e."timestamp" ASC, e.id ASC`;
    return exec.tx(async (ex) =>
      withSecret(ex, query.credentials, query.path, async () => {
        const [row] = await ex.all(
          sql`COPY (${select}) TO ${query.path} (FORMAT parquet, COMPRESSION ${sql.raw(compression)})`,
        );
        return { rows: Number(row?.Count ?? row?.count ?? 0), path: query.path };
      }),
    );
  }

  async function importParquet(
    path: string,
    opts: ParquetImportOptions = {},
  ): Promise<ParquetImportResult> {
    const staged = sql.raw(`${tables.events}_import`);
    const fresh = sql.raw(`${tables.events}_import_new`);
    return exec.tx(async (ex) =>
      withSecret(ex, opts.credentials, path, async () => {
        await ex.all(
          sql`CREATE OR REPLACE TEMPORARY TABLE ${staged} AS SELECT ${importProjection(opts.project)} FROM read_parquet(${path})`,
        );
        try {
          // New rows: not in the store yet, and the first of each messageId within the file.
          await ex.all(
            sql`CREATE OR REPLACE TEMPORARY TABLE ${fresh} AS SELECT * EXCLUDE (rn) FROM (SELECT s.*, ROW_NUMBER() OVER (PARTITION BY s.project, s.message_id ORDER BY s."timestamp", s.id) AS rn FROM ${staged} s WHERE NOT EXISTS (SELECT 1 FROM ${T.events} e WHERE e.project = s.project AND e.message_id = s.message_id)) z WHERE rn = 1`,
          );
          const [total] = await ex.all(sql`SELECT COUNT(*) AS n FROM ${staged}`);
          const [added] = await ex.all(sql`SELECT COUNT(*) AS n FROM ${fresh}`);
          await ex.all(
            sql`INSERT INTO ${T.events} (${sql.raw(COLUMNS)}) SELECT ${sql.raw(COLUMNS)} FROM ${fresh}`,
          );
          if (rollups) {
            const activity = sql.raw(ACTIVITY_TYPES.map((t) => `'${t}'`).join(", "));
            await ex.all(
              sql`INSERT INTO ${T.rollups} (project, day, event, count) SELECT project, day, event, COUNT(*) FROM (SELECT f.project, ${bucketExpr(sql`f."timestamp"`, "day")} AS day, f.event FROM ${fresh} f WHERE f.bot = false AND f."type" IN (${activity})) z GROUP BY project, day, event ON CONFLICT (project, day, event) DO UPDATE SET count = ${T.rollups}.count + excluded.count`,
            );
          }
          const inserted = Number(added?.n ?? 0);
          return { inserted, duplicates: Number(total?.n ?? 0) - inserted };
        } finally {
          await ex.all(sql`DROP TABLE IF EXISTS ${fresh}`);
          await ex.all(sql`DROP TABLE IF EXISTS ${staged}`);
        }
      }),
    );
  }

  return Object.assign(base, {
    tables,
    exportParquet,
    importParquet,
    query: async <T = Record<string, unknown>>(text: string, params: readonly unknown[] = []) =>
      (await raw(text, params)) as T[],
    connection: connect,
    async close() {
      if (closed) return;
      closed = true;
      if (!opened) return;
      const { instance, conn } = await opened;
      conn.closeSync();
      if (ownsInstance) instance.closeSync();
    },
  }) as DuckdbEventStore;
}

/** Options for {@link writeEventsParquet}. */
export type WriteEventsParquetOptions = Pick<
  ParquetExportQuery,
  "path" | "credentials" | "compression"
>;

/**
 * Write events from any store (e.g. `store.exportEvents(...)` of Postgres or SQLite) to a Parquet
 * file with the same columns as {@link DuckdbEventStore.exportParquet}, through a temporary
 * in-memory DuckDB. Every event must belong to one project. Rows are buffered in DuckDB memory
 * (spilling to disk when large), not in JS.
 *
 * @example
 * ```ts
 * import { writeEventsParquet } from "@xtandard/events/store/duckdb";
 *
 * await writeEventsParquet(sqliteStore.exportEvents({ project: "app" }), { path: "app.parquet" });
 * ```
 */
export async function writeEventsParquet(
  events: AsyncIterable<StoredEvent> | Iterable<StoredEvent>,
  options: WriteEventsParquetOptions,
): Promise<ParquetExportResult> {
  const temp = createDuckdbEventStore({ capabilities: { rollups: false } });
  try {
    await temp.migrate();
    const projects = new Set<string>();
    let batch: StoredEvent[] = [];
    for await (const e of events) {
      projects.add(e.project);
      if (projects.size > 1) throw new Error("writeEventsParquet: events of more than one project");
      batch.push(e);
      if (batch.length >= 500) {
        await temp.insertEvents(batch);
        batch = [];
      }
    }
    if (batch.length) await temp.insertEvents(batch);
    const [project = "-"] = projects;
    return await temp.exportParquet({ project, ...options });
  } finally {
    await temp.close();
  }
}

/** Options for {@link readEventsParquet}. */
export interface ReadEventsParquetOptions extends ParquetImportOptions {}

/**
 * Read a Parquet file written by `exportParquet()` / {@link writeEventsParquet} as events (oldest
 * first per project), through a temporary in-memory DuckDB: e.g. to load an archive into a
 * Postgres or SQLite store with `insertEvents`. Rows with a repeated `(project, messageId)` are
 * read once.
 *
 * @example
 * ```ts
 * import { readEventsParquet } from "@xtandard/events/store/duckdb";
 *
 * let batch = [];
 * for await (const e of readEventsParquet("app.parquet", { project: "app" })) batch.push(e);
 * await postgresStore.insertEvents(batch);
 * ```
 */
export async function* readEventsParquet(
  path: string,
  options: ReadEventsParquetOptions = {},
): AsyncIterable<StoredEvent> {
  const temp = createDuckdbEventStore({ capabilities: { rollups: false } });
  try {
    await temp.migrate();
    await temp.importParquet(path, options);
    const projects = await temp.query<{ project: string }>(
      `SELECT DISTINCT project FROM ${temp.tables.events} ORDER BY project`,
    );
    for (const { project } of projects) yield* temp.exportEvents({ project });
  } finally {
    await temp.close();
  }
}

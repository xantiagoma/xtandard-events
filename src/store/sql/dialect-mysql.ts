/**
 * The MySQL 8.0+ / MariaDB 10.6+ pieces of the shared Drizzle SQL layer: the {@link Dialect}
 * (JSON through `JSON_EXTRACT` / `JSON_UNQUOTE` / `JSON_TABLE`, case-sensitive text through a
 * binary collation, `DIV`, `ON DUPLICATE KEY UPDATE`), the `CREATE TABLE IF NOT EXISTS` DDL
 * (indexes inline: MySQL has no `CREATE INDEX IF NOT EXISTS`) and an {@link Executor} over a
 * Drizzle `mysql-core` database (mysql2).
 *
 * @module
 */

import type { MysqlKeyCollation } from "@xtandard/kit/drizzle/mysql";
import { sql, type SQL } from "drizzle-orm";
import { checkPath, type Dialect } from "./dialect.ts";
import { createMutex, type Executor } from "./exec.ts";
import type { TableNames } from "./schema.ts";

/**
 * A binary (case- and accent-sensitive) utf8mb4 collation for ids, names and JSON text (the
 * kit's `MysqlKeyCollation`): `utf8mb4_bin` (PAD SPACE: `"a "` equals `"a"`), or a NO PAD one —
 * `utf8mb4_0900_bin` (MySQL 8.0+) or `utf8mb4_nopad_bin` (MariaDB).
 */
export type MysqlCollation = MysqlKeyCollation;

const COLLATIONS: readonly MysqlCollation[] = [
  "utf8mb4_bin",
  "utf8mb4_0900_bin",
  "utf8mb4_nopad_bin",
];

/** Throw unless `c` is one of the supported binary collations (it is inlined into SQL). */
export function checkCollation(c: string): MysqlCollation {
  if (!COLLATIONS.includes(c as MysqlCollation)) {
    throw new Error(`Invalid MySQL collation ${JSON.stringify(c)}: use ${COLLATIONS.join(", ")}`);
  }
  return c as MysqlCollation;
}

const mysqlPath = (path: readonly string[]): SQL => {
  checkPath(path);
  return sql.raw(`'$${path.map((s) => `."${s}"`).join("")}'`);
};

const NUMBER_TYPES = "'INTEGER', 'UNSIGNED INTEGER', 'DOUBLE', 'DECIMAL'";

/**
 * Translate a `LIKE … ESCAPE '\'` pattern to one escaped with `!` (backslash escapes depend on
 * the server's `NO_BACKSLASH_ESCAPES` mode; `!` does not): `\x` → `!x` for the wildcards, a
 * literal `!` → `!!`, a trailing lone backslash stays a literal backslash.
 */
export function likeToBang(pattern: string): string {
  let out = "";
  const chars = [...pattern];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    if (ch === "\\" && i + 1 < chars.length) {
      const next = chars[++i]!;
      out += next === "%" || next === "_" || next === "!" ? `!${next}` : next;
    } else if (ch === "!") out += "!!";
    else out += ch;
  }
  return out;
}

/** The MySQL / MariaDB {@link Dialect} for a binary collation (default `utf8mb4_bin`). */
export function mysqlDialect(collation: MysqlCollation = "utf8mb4_bin"): Dialect {
  const coll = sql.raw(checkCollation(collation));
  // Text compared by code point, whatever the connection's default collation.
  const bin = (x: SQL): SQL => sql`(CONVERT(${x} USING utf8mb4) COLLATE ${coll})`;
  // Text for filter comparisons and breakdown grouping: bytes. A PAD SPACE collation (`utf8mb4_bin`, the
  // default) makes `'pro' = 'pro '` true and groups them; a binary string compares byte-wise
  // (UTF-8 bytes order like code points) with trailing spaces significant, on every server —
  // MySQL's NO PAD `utf8mb4_0900_bin` doesn't exist on MariaDB and vice versa. Drivers return it
  // as bytes; the store reads breakdown values with `String()`, which decodes UTF-8.
  const bytes = (x: SQL): SQL => sql`CAST(${x} AS BINARY)`;
  const at = (col: SQL, path: readonly string[]): SQL =>
    sql`JSON_EXTRACT(${col}, ${mysqlPath(path)})`;
  return {
    engine: "mysql",
    // A JSON column takes its text (MySQL parses it; MariaDB's JSON is checked LONGTEXT).
    json: (value) => sql`${JSON.stringify(value)}`,
    bool: (value) => (value ? 1 : 0),
    notBot: (alias) => sql.raw(`${alias}.bot = 0`),
    jsonText: (col, path) =>
      sql`(CASE WHEN JSON_TYPE(${at(col, path)}) = 'STRING' THEN ${bin(sql`JSON_UNQUOTE(${at(col, path)})`)} END)`,
    jsonNumber: (col, path) =>
      sql`(CASE WHEN JSON_TYPE(${at(col, path)}) IN (${sql.raw(NUMBER_TYPES)}) THEN JSON_UNQUOTE(${at(col, path)}) + 0e0 END)`,
    jsonBool: (col, path) =>
      sql`(CASE WHEN JSON_TYPE(${at(col, path)}) = 'BOOLEAN' THEN (CASE WHEN JSON_UNQUOTE(${at(col, path)}) = 'true' THEN 1 ELSE 0 END) END)`,
    jsonBreakdown: (col, path) =>
      sql`(CASE WHEN JSON_TYPE(${at(col, path)}) IN ('STRING', 'BOOLEAN', ${sql.raw(NUMBER_TYPES)}) THEN ${bytes(sql`JSON_UNQUOTE(${at(col, path)})`)} END)`,
    like: (expr, pattern) => sql`(${bin(expr)} LIKE ${likeToBang(pattern)} ESCAPE '!')`,
    ilike: (expr, pattern) =>
      sql`(LOWER(${bin(expr)}) LIKE LOWER(${likeToBang(pattern)}) ESCAPE '!')`,
    binary: bin,
    compareText: bytes,
    least: (a, b) => sql`LEAST(${a}, ${b})`,
    greatest: (a, b) => sql`GREATEST(${a}, ${b})`,
    jsonKeys: (col, alias) =>
      sql`JSON_TABLE(JSON_KEYS(${col}), '$[*]' COLUMNS (\`key\` VARCHAR(1024) CHARACTER SET utf8mb4 COLLATE ${coll} PATH '$')) AS ${sql.raw(alias)}`,
    idiv: (a, b) => sql`(${a}) DIV (${b})`,
    // DO NOTHING is a no-op update (unlike INSERT IGNORE, it does not hide other errors).
    upsert: (target, set) =>
      set === null
        ? sql.raw(
            `ON DUPLICATE KEY UPDATE ${target.split(",")[0]!.trim()} = ${target.split(",")[0]!.trim()}`,
          )
        : sql`ON DUPLICATE KEY UPDATE ${set}`,
    excluded: (col) => sql.raw(`VALUES(${col})`),
    returning: false,
    materialize: false,
    textType: "CHAR",
  };
}

/** Longest id / name the key columns hold (`varchar(255)`; ingest caps ids and names at 200). */
export const MYSQL_KEY_LENGTH = 255;

/**
 * The `CREATE TABLE IF NOT EXISTS` statements for MySQL / MariaDB (InnoDB, utf8mb4, the binary
 * `collation` on every text column; indexes inline). Matches `eventsMysqlSchema()`.
 */
export function mysqlDdl(t: TableNames, collation: MysqlCollation = "utf8mb4_bin"): string[] {
  const c = checkCollation(collation);
  const key = `varchar(${MYSQL_KEY_LENGTH})`;
  const int = "bigint";
  const bool = "boolean NOT NULL DEFAULT false";
  const table = `ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=${c}`;
  return [
    `CREATE TABLE IF NOT EXISTS ${t.events} (
  id ${key} NOT NULL,
  project ${key} NOT NULL,
  message_id ${key} NOT NULL,
  type varchar(16) NOT NULL,
  event ${key} NOT NULL,
  distinct_id ${key} NOT NULL,
  user_id ${key},
  anonymous_id ${key},
  group_id ${key},
  timestamp ${int} NOT NULL,
  received_at ${int} NOT NULL,
  sent_at ${int},
  properties json NOT NULL,
  traits json,
  context json NOT NULL,
  ip text,
  country ${key},
  region ${key},
  city ${key},
  bot ${bool},
  PRIMARY KEY (project, id),
  UNIQUE KEY message_idx (project, message_id),
  KEY ts_idx (project, timestamp, id),
  KEY event_idx (project, event, timestamp),
  KEY distinct_idx (project, distinct_id, timestamp),
  KEY group_idx (project, group_id, timestamp),
  KEY received_idx (project, received_at, id)
) ${table}`,
    `CREATE TABLE IF NOT EXISTS ${t.identities} (
  project ${key} NOT NULL,
  distinct_id ${key} NOT NULL,
  person_id ${key} NOT NULL,
  created_at ${int} NOT NULL,
  PRIMARY KEY (project, distinct_id),
  KEY person_idx (project, person_id)
) ${table}`,
    `CREATE TABLE IF NOT EXISTS ${t.persons} (
  project ${key} NOT NULL,
  id ${key} NOT NULL,
  traits json NOT NULL,
  identified ${bool},
  first_seen ${int} NOT NULL,
  last_seen ${int} NOT NULL,
  created_at ${int} NOT NULL,
  PRIMARY KEY (project, id),
  KEY last_seen_idx (project, last_seen, id),
  KEY first_seen_idx (project, first_seen)
) ${table}`,
    `CREATE TABLE IF NOT EXISTS ${t.groups} (
  project ${key} NOT NULL,
  id ${key} NOT NULL,
  traits json NOT NULL,
  first_seen ${int} NOT NULL,
  last_seen ${int} NOT NULL,
  PRIMARY KEY (project, id),
  KEY last_seen_idx (project, last_seen, id)
) ${table}`,
    `CREATE TABLE IF NOT EXISTS ${t.groupMembers} (
  project ${key} NOT NULL,
  group_id ${key} NOT NULL,
  person_id ${key} NOT NULL,
  first_seen ${int} NOT NULL,
  last_seen ${int} NOT NULL,
  PRIMARY KEY (project, group_id, person_id),
  KEY person_idx (project, person_id, last_seen)
) ${table}`,
    `CREATE TABLE IF NOT EXISTS ${t.dailyRollups} (
  project ${key} NOT NULL,
  day ${int} NOT NULL,
  event ${key} NOT NULL,
  count ${int} NOT NULL,
  PRIMARY KEY (project, day, event)
) ${table}`,
    `CREATE TABLE IF NOT EXISTS ${t.kv} (
  \`key\` varchar(512) CHARACTER SET utf8mb4 COLLATE ${c} NOT NULL,
  \`value\` json NOT NULL,
  PRIMARY KEY (\`key\`)
) ${table}`,
  ];
}

/** The lock-row table of a table prefix (ADR 0015): `<prefix>locks`. */
export const mysqlLocksTable = (t: TableNames): string => t.events.replace(/events$/, "locks");

/** `CREATE TABLE IF NOT EXISTS` for the lock rows: one per project, locked `FOR UPDATE`-style. */
export function mysqlLocksDdl(t: TableNames, collation: MysqlCollation = "utf8mb4_bin"): string {
  const c = checkCollation(collation);
  return `CREATE TABLE IF NOT EXISTS ${mysqlLocksTable(t)} (
  project varchar(${MYSQL_KEY_LENGTH}) NOT NULL,
  PRIMARY KEY (project)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=${c}`;
}

/**
 * The project's write lock (ADR 0015): an upsert of its lock row, which holds the row's exclusive
 * InnoDB lock until the transaction ends (`GET_LOCK` is session-scoped and could be released
 * before the commit is visible). Creates the row on first use.
 */
export function mysqlProjectLock(
  t: TableNames,
): (exec: Executor, project: string) => Promise<void> {
  const table = sql.raw(mysqlLocksTable(t));
  return async (exec, project) => {
    await exec.all(
      sql`INSERT INTO ${table} (project) VALUES (${project}) ON DUPLICATE KEY UPDATE project = project`,
    );
  };
}

/** The structural slice of a Drizzle `mysql-core` database the store uses. */
export interface MysqlLikeDatabase {
  execute(query: SQL): PromiseLike<unknown>;
  transaction<T>(
    fn: (tx: MysqlLikeDatabase) => Promise<T>,
    config?: { isolationLevel?: "read committed" },
  ): Promise<T>;
  /** The driver client (`drizzle()` sets it): a mysql2 pool has `getConnection`. */
  $client?: unknown;
}

const isHeader = (x: unknown): boolean =>
  typeof x === "object" && x !== null && !Array.isArray(x) && "affectedRows" in x;

/** Rows of a Drizzle MySQL `execute()` result (mysql2: `[rows | ResultSetHeader, fields]`). */
export function mysqlRows(result: unknown): Record<string, unknown>[] {
  if (Array.isArray(result)) {
    const first: unknown = result[0];
    if (Array.isArray(first)) return first as Record<string, unknown>[];
    if (isHeader(first)) return [];
    return result as Record<string, unknown>[];
  }
  const rows = (result as { rows?: unknown } | null)?.rows;
  return Array.isArray(rows) ? (rows as Record<string, unknown>[]) : [];
}

/** InnoDB deadlock (`ER_LOCK_DEADLOCK`), possibly wrapped by Drizzle (`DrizzleQueryError.cause`). */
function isDeadlock(error: unknown): boolean {
  for (let e = error as { errno?: unknown; code?: unknown; cause?: unknown } | undefined; e; ) {
    if (e.errno === 1213 || e.code === "ER_LOCK_DEADLOCK") return true;
    e = e.cause as typeof e;
  }
  return false;
}

/** How many times a transaction that lost an InnoDB deadlock is retried. */
const DEADLOCK_RETRIES = 5;

/**
 * An executor over a Drizzle `mysql-core` database. Transactions run at `READ COMMITTED` (the
 * Postgres default the shared SQL assumes) and are retried when InnoDB picks them as a deadlock
 * victim. On a single connection (not a pool) transactions are serialized in-process.
 */
export function mysqlExecutor(db: MysqlLikeDatabase): Executor {
  const client = db.$client as { getConnection?: unknown } | undefined;
  const serialize = client !== undefined && typeof client.getConnection !== "function";
  const lock = createMutex();
  const make = (handle: MysqlLikeDatabase, inTx: boolean): Executor => {
    const exec: Executor = {
      all: async <T>(query: SQL) => mysqlRows(await handle.execute(query)) as T[],
      tx: (fn) => {
        if (inTx) return fn(exec);
        const run = async () => {
          for (let attempt = 0; ; attempt++) {
            try {
              return await handle.transaction((tx) => fn(make(tx, true)), {
                isolationLevel: "read committed",
              });
            } catch (error) {
              if (attempt >= DEADLOCK_RETRIES || !isDeadlock(error)) throw error;
              await new Promise((r) => setTimeout(r, 5 + Math.random() * 20 * (attempt + 1)));
            }
          }
        };
        return serialize ? lock(run) : run();
      },
    };
    return exec;
  };
  return make(db, false);
}

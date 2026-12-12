/**
 * A tiny executor over a Drizzle database: run raw `sql` and get rows back, in or out of a
 * transaction, whatever the driver (node-postgres, postgres.js, PGlite, Bun SQL; bun:sqlite,
 * better-sqlite3, libsql).
 *
 * @module
 */

import { sql, type SQL } from "drizzle-orm";

/** A raw-SQL runner. */
export interface Executor {
  /** Run a statement and return its rows (`RETURNING` rows for writes). */
  all<T = Record<string, unknown>>(query: SQL): Promise<T[]>;
  /** Run `fn` atomically. Nested calls reuse the outer transaction. */
  tx<T>(fn: (exec: Executor) => Promise<T>): Promise<T>;
}

/** A promise-chain mutex: one holder at a time, FIFO. */
export function createMutex(): <T>(fn: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tail.then(fn, fn);
    tail = run.catch(() => undefined);
    return run;
  };
}

const rowsOf = (result: unknown): Record<string, unknown>[] => {
  if (Array.isArray(result)) return result as Record<string, unknown>[];
  const rows = (result as { rows?: unknown } | null)?.rows;
  return Array.isArray(rows) ? (rows as Record<string, unknown>[]) : [];
};

/** The structural slice of a Drizzle `pg-core` database the store uses. */
export interface PgLikeDatabase {
  execute(query: SQL): PromiseLike<unknown>;
  transaction<T>(fn: (tx: PgLikeDatabase) => Promise<T>): Promise<T>;
}

/** An executor over a Drizzle `pg-core` database. */
export function pgExecutor(db: PgLikeDatabase): Executor {
  const make = (handle: PgLikeDatabase, inTx: boolean): Executor => {
    const exec: Executor = {
      all: async <T>(query: SQL) => rowsOf(await handle.execute(query)) as T[],
      tx: (fn) => (inTx ? fn(exec) : handle.transaction((tx) => fn(make(tx, true)))),
    };
    return exec;
  };
  return make(db, false);
}

/**
 * Postgres project write lock (ADR 0015): a transaction-scoped advisory lock on a 64-bit hash of
 * `namespace:project`, released at COMMIT / ROLLBACK. Statements after it see everything the
 * previous holder committed (`READ COMMITTED`). A hash collision only over-serializes.
 */
export function pgProjectLock(
  namespace: string,
): (exec: Executor, project: string) => Promise<void> {
  return async (exec, project) => {
    await exec.all(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${namespace}:${project}`}, 0)) AS locked`,
    );
  };
}

/** The structural slice of a Drizzle `sqlite-core` database the store uses. */
export interface SqliteLikeDatabase {
  /** `"sync"` (bun:sqlite, better-sqlite3) or `"async"` (libsql). */
  resultKind?: "sync" | "async";
  all(query: SQL): unknown;
  run(query: SQL): unknown;
  transaction<T>(fn: (tx: SqliteLikeDatabase) => T): T;
}

/** Options for {@link sqliteExecutor}. */
export interface SqliteExecutorOptions {
  /**
   * `PRAGMA busy_timeout` (ms) set on the connection before its first statement when the
   * connection has none (0): how long a writer waits for another process's write lock instead
   * of failing with `SQLITE_BUSY`. `0` leaves the connection as it is. Default 5000.
   */
  busyTimeoutMs?: number;
}

/**
 * An executor over a Drizzle `sqlite-core` database. Transactions are serialized in-process (one
 * writer at a time, like SQLite itself) and take SQLite's write lock up front, so they are
 * serialized across processes sharing the file too: sync drivers get `BEGIN IMMEDIATE` /
 * `COMMIT` on the single connection; async drivers (libsql) use Drizzle's transaction (a libsql
 * `"write"` transaction, `BEGIN IMMEDIATE`).
 */
export function sqliteExecutor(
  db: SqliteLikeDatabase,
  options: SqliteExecutorOptions = {},
): Executor {
  const lock = createMutex();
  const sync = db.resultKind !== "async";
  const busyTimeoutMs = options.busyTimeoutMs ?? 5000;
  let ready: Promise<void> | null = busyTimeoutMs > 0 ? null : Promise.resolve();
  const setup = () =>
    (ready ??= (async () => {
      try {
        const [row] = rowsOf(await db.all(sql.raw("PRAGMA busy_timeout")));
        const current = Number(row ? Object.values(row)[0] : 0);
        if (!(current > 0))
          await db.run(sql.raw(`PRAGMA busy_timeout = ${Math.floor(busyTimeoutMs)}`));
      } catch {
        // A remote database (libsql over HTTP) may refuse PRAGMAs: its server handles locking.
      }
    })());
  const make = (handle: SqliteLikeDatabase, inTx: boolean): Executor => {
    const exec: Executor = {
      all: async <T>(query: SQL) => {
        if (!inTx) await setup();
        return rowsOf(await handle.all(query)) as T[];
      },
      tx: (fn) => {
        if (inTx) return fn(exec);
        return lock(async () => {
          await setup();
          if (!sync) {
            return (await handle.transaction(
              (tx) => fn(make(tx, true)) as unknown as never,
            )) as Awaited<ReturnType<typeof fn>>;
          }
          await handle.run(sql.raw("BEGIN IMMEDIATE"));
          try {
            const result = await fn(make(handle, true));
            await handle.run(sql.raw("COMMIT"));
            return result;
          } catch (error) {
            await handle.run(sql.raw("ROLLBACK"));
            throw error;
          }
        });
      },
    };
    return exec;
  };
  return make(db, false);
}

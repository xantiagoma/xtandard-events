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

/** The structural slice of a Drizzle `sqlite-core` database the store uses. */
export interface SqliteLikeDatabase {
  /** `"sync"` (bun:sqlite, better-sqlite3) or `"async"` (libsql). */
  resultKind?: "sync" | "async";
  all(query: SQL): unknown;
  run(query: SQL): unknown;
  transaction<T>(fn: (tx: SqliteLikeDatabase) => T): T;
}

/**
 * An executor over a Drizzle `sqlite-core` database. Transactions are serialized in-process (one
 * writer at a time, like SQLite itself). Sync drivers get `BEGIN IMMEDIATE` / `COMMIT` on the
 * single connection; async drivers (libsql) use Drizzle's transaction.
 */
export function sqliteExecutor(db: SqliteLikeDatabase): Executor {
  const lock = createMutex();
  const sync = db.resultKind !== "async";
  const make = (handle: SqliteLikeDatabase, inTx: boolean): Executor => {
    const exec: Executor = {
      all: async <T>(query: SQL) => rowsOf(await handle.all(query)) as T[],
      tx: (fn) => {
        if (inTx) return fn(exec);
        return lock(async () => {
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

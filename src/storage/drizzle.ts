/**
 * Drizzle storage adapter — an {@link EventsStorage} over a
 * **consumer-owned** Drizzle table and database. Unlike
 * {@link ./postgres.createPostgresStorage} it issues **no DDL** (the table lives
 * in your Drizzle schema + migrations) and **owns no connection** (it reuses the
 * `db` you pass, and never closes it).
 *
 * Dialect-agnostic: works with Postgres, MySQL, and SQLite Drizzle databases
 * (the dialect is read from the `db`, or set explicitly with `dialect`). Build
 * the backing table with the matching factory —
 * {@link ../drizzle/pg.pgEventsKvTable} /
 * {@link ../drizzle/mysql.mysqlEventsKvTable} /
 * {@link ../drizzle/sqlite.sqliteEventsKvTable} — whose fixed `key`/`value`
 * columns this adapter reads and writes.
 *
 * - `getKeys` matches prefixes literally and case-sensitively: `LIKE … ESCAPE
 *   '!'` on Postgres/MySQL (a backslash escape is a syntax error on MySQL),
 *   `GLOB` on SQLite (whose `LIKE` folds ASCII case).
 * - `compareAndSwap` is one conditional `UPDATE` (or a conflict-ignoring
 *   `INSERT` when absence is expected): `jsonb` equality on Postgres, `JSON`
 *   equality on MySQL, canonical-JSON text equality on SQLite (values are
 *   written with sorted object keys).
 *
 * @example
 * ```ts
 * import { drizzle } from "drizzle-orm/node-postgres";
 * import { createDrizzleStorage } from "@xtandard/events/storage/drizzle";
 * import { pgEventsKvTable } from "@xtandard/events/drizzle/pg";
 *
 * export const eventsKv = pgEventsKvTable(); // add to your schema + migrate
 * const db = drizzle(pool);                            // your existing pool
 * const storage = createDrizzleStorage({ db, table: eventsKv });
 * ```
 *
 * The driver is `@xtandard/kit/storage/drizzle`. On MySQL, reads, removes and
 * swaps match keys byte-exactly, and a write whose key differs from a stored
 * key only by trailing spaces throws {@link KeyCollisionError} on a PAD SPACE
 * (`utf8mb4_bin`) key column.
 *
 * @module
 */

import * as kit from "@xtandard/kit/storage/drizzle";

export {
  detectDrizzleDialect,
  affectedRows,
  type DrizzleLikeDatabase,
} from "@xtandard/kit/storage/drizzle/internals";
export {
  KeyCollisionError,
  type DrizzleDialect,
  type DrizzleStorageOptions,
} from "@xtandard/kit/storage/drizzle";
export type { DrizzleKvTable } from "../drizzle/table.ts";

/**
 * A compare-and-swap capable storage over a Drizzle table. For push
 * change-notifications, compose it with `withWatch` + a change source (e.g.
 * `pgListenNotify`) — `watch` is orthogonal to the adapter.
 *
 * The kit's `DrizzleKvStorage`, declared here so a host that emits declarations
 * (`export const storage = createDrizzleStorage(…)`, `store.kv()`) can name it
 * through `@xtandard/events` (with an isolated install the kit is not importable
 * from the host: TS2742 / TS2883).
 */
export interface DrizzleEventsStorage extends kit.DrizzleKvStorage {}

/**
 * Create a Drizzle-backed {@link DrizzleEventsStorage}. No DDL, no
 * connection ownership.
 *
 * @example
 * ```ts
 * import { drizzle } from "drizzle-orm/node-postgres";
 * import { createDrizzleStorage } from "@xtandard/events/storage/drizzle";
 * import { pgEventsKvTable } from "@xtandard/events/drizzle/pg";
 *
 * export const eventsKv = pgEventsKvTable(); // add to your schema + migrate
 * const storage = createDrizzleStorage({ db: drizzle(pool), table: eventsKv });
 * ```
 */
export function createDrizzleStorage(options: kit.DrizzleStorageOptions): DrizzleEventsStorage {
  return kit.createDrizzleStorage({
    subpath: "@xtandard/events/storage/drizzle",
    ...options,
  });
}

/**
 * `@xtandard/events/drizzle/sqlite` — the SQLite Drizzle table factory for
 * the events config KV store. Schema-only (imports just `drizzle-orm/sqlite-core`
 * through the kit).
 *
 * Keys are `text PRIMARY KEY` with SQLite's default `BINARY` collation
 * (case-sensitive); the adapters match prefixes with `GLOB`, never the
 * case-folding `LIKE`.
 *
 * @example
 * ```ts
 * import { sqliteEventsKvTable } from "@xtandard/events/drizzle/sqlite";
 * export const eventsKv = sqliteEventsKvTable();
 * ```
 *
 * The table is `sqliteKvTable` from `@xtandard/kit/drizzle/sqlite`.
 *
 * @module
 */

import { sqliteKvTable, type SqliteKvTableOptions } from "@xtandard/kit/drizzle/sqlite";
import type { DrizzleKvTable } from "./table.ts";

export type { DrizzleKvTable } from "./table.ts";

/** Options for {@link sqliteEventsKvTable}: `extraColumns` and `extraIndexes`. */
export type SqliteEventsKvTableOptions = SqliteKvTableOptions;

/**
 * Build the SQLite `sqliteTable` for the events config KV store: `key text
 * PRIMARY KEY`, `value text NOT NULL` (JSON mode). The table name defaults to
 * `"xtandard_events_kv"`.
 */
export function sqliteEventsKvTable(
  name = "xtandard_events_kv",
  opts?: SqliteEventsKvTableOptions,
): DrizzleKvTable {
  return sqliteKvTable(name, opts);
}

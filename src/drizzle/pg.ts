/**
 * `@xtandard/events/drizzle/pg` — the Drizzle table factory for the
 * events config KV store on Postgres.
 *
 * Schema-only (imports just `drizzle-orm/pg-core` through the kit, never the
 * engine), so it is safe to use inside a Drizzle schema file. Adding the table
 * to your schema brings it into your normal `drizzle-kit` generate/migrate flow
 * instead of an adapter-side `CREATE TABLE`. The key column is `text COLLATE
 * "C"` so ordering and `LIKE` prefixes are bytewise and case-sensitive whatever
 * the database default collation.
 *
 * @example
 * ```ts
 * // schema.ts
 * import { pgEventsKvTable } from "@xtandard/events/drizzle/pg";
 * export const eventsKv = pgEventsKvTable();
 *
 * // then: createDrizzleStorage({ db, table: eventsKv })
 * ```
 *
 * The table is `pgKvTable` from `@xtandard/kit/drizzle/pg`, with the
 * events name and `COLLATE "C"` key passed explicitly.
 *
 * @module
 */

import { pgKvTable, type PgKvTableOptions } from "@xtandard/kit/drizzle/pg";
import type { DrizzleKvTable } from "./table.ts";

export type { DrizzleKvTable } from "./table.ts";

/**
 * Options for {@link pgEventsKvTable}: `schema`, `extraColumns`,
 * `extraIndexes`, and `keyCollation` (default `"C"`; `null` declares a plain
 * `text` key).
 */
export type PgEventsKvTableOptions = PgKvTableOptions;

/**
 * Build the Drizzle `pgTable` for the events config KV store. Base columns are
 * fixed — `key text COLLATE "C" PRIMARY KEY`, `value jsonb NOT NULL` — and
 * required by `createDrizzleStorage`; `schema`/`extraColumns`/`extraIndexes`
 * extend it. The table name defaults to `"xtandard_events_kv"`.
 */
export function pgEventsKvTable(
  name = "xtandard_events_kv",
  opts?: PgEventsKvTableOptions,
): DrizzleKvTable {
  return pgKvTable(name, { keyCollation: "C", ...opts });
}

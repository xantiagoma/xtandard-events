/**
 * `@xtandard/events/drizzle/mysql` — the MySQL Drizzle table factory for
 * the events config KV store. Schema-only (imports just `drizzle-orm/mysql-core`
 * through the kit).
 *
 * The key column is `varchar(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`:
 * MySQL's default `utf8mb4_0900_ai_ci` is case- and accent-insensitive, which
 * would make `evt/projects/Acme` and `evt/projects/acme` the same primary key.
 *
 * @example
 * ```ts
 * import { mysqlEventsKvTable } from "@xtandard/events/drizzle/mysql";
 * export const eventsKv = mysqlEventsKvTable();
 * ```
 *
 * The table is `mysqlKvTable` from `@xtandard/kit/drizzle/mysql`.
 *
 * @module
 */

import { mysqlKvTable, type MysqlKvTableOptions } from "@xtandard/kit/drizzle/mysql";
import type { DrizzleKvTable } from "./table.ts";

export type { DrizzleKvTable } from "./table.ts";
export type { MysqlKeyCollation } from "@xtandard/kit/drizzle/mysql";

/**
 * Options for {@link mysqlEventsKvTable}: `keyLength` (default `512`),
 * `keyCollation` (default `"utf8mb4_bin"`; pass `"utf8mb4_0900_bin"` on MySQL
 * 8.0+ or `"utf8mb4_nopad_bin"` on MariaDB for a NO PAD key), `extraColumns`
 * and `extraIndexes`.
 */
export type MysqlEventsKvTableOptions = MysqlKvTableOptions;

/**
 * Build the MySQL `mysqlTable` for the events config KV store: `key varchar
 * … COLLATE utf8mb4_bin PRIMARY KEY`, `value json NOT NULL`. The table name
 * defaults to `"xtandard_events_kv"`.
 */
export function mysqlEventsKvTable(
  name = "xtandard_events_kv",
  opts?: MysqlEventsKvTableOptions,
): DrizzleKvTable {
  return mysqlKvTable(name, opts);
}

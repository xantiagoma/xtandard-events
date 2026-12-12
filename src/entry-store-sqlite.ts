/**
 * The SQLite event store: `createSqliteEventStore({ db, tablePrefix? })` on any Drizzle
 * `sqlite-core` database, sync (bun:sqlite, better-sqlite3) or async (libsql / Turso), the Drizzle
 * schema of its tables (`eventsSqliteSchema()`) and `store.kv()` for project config.
 *
 * Import from `@xtandard/events/store/sqlite`. Needs the `drizzle-orm` peer.
 *
 * @module store/sqlite
 */

export {
  createSqliteEventStore,
  eventsSqliteSchema,
  type EventsSqliteSchema,
  type SqliteEventStoreOptions,
} from "./store/sqlite.ts";
export type { DrizzleEventStore, DrizzleEventsStorage, TableNames } from "./store/drizzle-types.ts";
export type { DrizzleKvTable } from "./drizzle/table.ts";
export { DEFAULT_TABLE_PREFIX } from "./store/sql/schema.ts";

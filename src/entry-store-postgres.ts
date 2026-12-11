/**
 * The Postgres event store: `createPostgresEventStore({ db, tablePrefix? })` on any Drizzle
 * `pg-core` database (node-postgres, postgres.js, PGlite, Bun SQL), the Drizzle schema of its
 * tables (`eventsPgSchema()`) and `store.kv()` for project config on the same database.
 *
 * Import from `@xtandard/events/store/postgres`. Needs the `drizzle-orm` peer.
 *
 * @module store/postgres
 */

export {
  createPostgresEventStore,
  eventsPgSchema,
  type PostgresEventStoreOptions,
} from "./store/postgres.ts";
export type { DrizzleEventStore, TableNames } from "./store/drizzle-types.ts";
export { DEFAULT_TABLE_PREFIX } from "./store/sql/schema.ts";

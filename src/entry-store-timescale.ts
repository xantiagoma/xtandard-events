/**
 * The TimescaleDB event store: `createTimescaleEventStore({ db, tablePrefix?, chunkIntervalMs? })`
 * on a Drizzle `pg-core` database connected to TimescaleDB — the Postgres store with the events
 * table as a hypertable on its epoch-ms `timestamp` — plus the Drizzle schema of the layout
 * (`eventsTimescaleSchema()`) and `store.kv()` for project config on the same database.
 *
 * Import from `@xtandard/events/store/timescale`. Needs the `drizzle-orm` peer and a Postgres
 * driver (`pg`, postgres.js…).
 *
 * @module store/timescale
 */

export {
  createTimescaleEventStore,
  DEFAULT_CHUNK_INTERVAL_MS,
  eventsTimescaleSchema,
  type EventsTimescaleSchema,
  timescaleTableNames,
  type TimescaleEventStore,
  type TimescaleEventStoreOptions,
  type TimescaleTableNames,
} from "./store/timescale.ts";
export type { DrizzleEventStore, DrizzleEventsStorage, TableNames } from "./store/drizzle-types.ts";
export type { DrizzleKvTable } from "./drizzle/table.ts";
export { DEFAULT_TABLE_PREFIX } from "./store/sql/schema.ts";

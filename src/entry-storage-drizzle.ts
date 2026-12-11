/**
 * Drizzle state storage: `createDrizzleStorage()` reads and writes a table you
 * own (built with the `drizzle/*` factories) through the Drizzle database you
 * pass. No DDL, no connection of its own; Postgres, MySQL or SQLite.
 *
 * Import from `@xtandard/events/storage/drizzle`.
 *
 * @module storage/drizzle
 */

export { createDrizzleStorage } from "./storage/drizzle.ts";
export type {
  DrizzleDialect,
  DrizzleEventsStorage,
  DrizzleKvTable,
  DrizzleStorageOptions,
} from "./storage/drizzle.ts";

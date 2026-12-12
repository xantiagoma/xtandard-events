/**
 * Types shared by the Drizzle stores.
 *
 * @module
 */

import type { DrizzleEventsStorage } from "../storage/drizzle.ts";
import type { EventStore } from "./contract.ts";
import type { TableNames } from "./sql/schema.ts";

/** A Drizzle-backed event store with its table names and a KV storage on the same database. */
export interface DrizzleEventStore extends EventStore {
  /** The table names in use. */
  readonly tables: TableNames;
  /**
   * The kit Drizzle KV storage on the same database (table `<prefix>kv`, created by `migrate()`),
   * for `createEvents({ storage })` so one database holds everything (ADR 0002 §4).
   */
  kv(): DrizzleEventsStorage;
}

export type { DrizzleEventsStorage, TableNames };

/**
 * Declaration emit (`declaration: true`) of `@xtandard/events/drizzle/sqlite` alone: every exported value's inferred type must be
 * nameable through packages the consumer can import, never the kit's internals (TS2883).
 *
 * @module
 */

import { sqliteEventsKvTable } from "@xtandard/events/drizzle/sqlite";

export const kv = sqliteEventsKvTable();
export const named = sqliteEventsKvTable("app_kv");

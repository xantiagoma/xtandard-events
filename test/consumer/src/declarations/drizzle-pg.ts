/**
 * Declaration emit (`declaration: true`) of `@xtandard/events/drizzle/pg` alone: every exported value's inferred type must be
 * nameable through packages the consumer can import, never the kit's internals (TS2883).
 *
 * @module
 */

import { pgEventsKvTable } from "@xtandard/events/drizzle/pg";

export const kv = pgEventsKvTable();
export const named = pgEventsKvTable("app_kv");

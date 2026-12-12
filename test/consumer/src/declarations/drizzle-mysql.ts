/**
 * Declaration emit (`declaration: true`) of `@xtandard/events/drizzle/mysql` alone: every exported value's inferred type must be
 * nameable through packages the consumer can import, never the kit's internals (TS2883).
 *
 * @module
 */

import { mysqlEventsKvTable } from "@xtandard/events/drizzle/mysql";

export const kv = mysqlEventsKvTable();
export const named = mysqlEventsKvTable("app_kv");

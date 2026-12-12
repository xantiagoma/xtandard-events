/**
 * Declaration emit (`declaration: true`) of `@xtandard/events/store/sqlite` alone: every exported value's inferred type must be
 * nameable through packages the consumer can import, never the kit's internals (TS2883).
 *
 * @module
 */

import { eventsSqliteSchema } from "@xtandard/events/store/sqlite";

export const schema = eventsSqliteSchema("app_");
export const kv = eventsSqliteSchema("app2_").kv;
export const { events, identities, persons, groups, groupMembers, dailyRollups } =
  eventsSqliteSchema("app3_");

/**
 * Declaration emit (`declaration: true`) of `@xtandard/events/store/mysql` alone: every exported value's inferred type must be
 * nameable through packages the consumer can import, never the kit's internals (TS2883).
 *
 * @module
 */

import { eventsMysqlSchema } from "@xtandard/events/store/mysql";

export const schema = eventsMysqlSchema("app_");
export const kv = eventsMysqlSchema("app2_", { collation: "utf8mb4_bin" }).kv;
export const { events, identities, persons, groups, groupMembers, dailyRollups, locks } =
  eventsMysqlSchema("app3_");

/**
 * Declaration emit (`declaration: true`) of `@xtandard/events/store/postgres` alone: every exported value's inferred type must be
 * nameable through packages the consumer can import, never the kit's internals (TS2883).
 *
 * @module
 */

import { createPostgresEventStore, eventsPgSchema } from "@xtandard/events/store/postgres";

export const schema = eventsPgSchema("app_");
export const kv = eventsPgSchema("app2_").kv;
export const { events, identities, persons, groups, groupMembers, dailyRollups } =
  eventsPgSchema("app3_");

export const store = createPostgresEventStore({ db: {} });
export const storage = store.kv();

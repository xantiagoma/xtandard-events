/**
 * Declaration emit (`declaration: true`) of `@xtandard/events/store/timescale` alone: every exported value's inferred type must be
 * nameable through packages the consumer can import, never the kit's internals (TS2883).
 *
 * @module
 */

import { eventsTimescaleSchema } from "@xtandard/events/store/timescale";

export const schema = eventsTimescaleSchema("app_");
export const kv = eventsTimescaleSchema("app2_").kv;
export const { events, messageIds, identities, persons, groups, groupMembers, dailyRollups } =
  eventsTimescaleSchema("app3_");

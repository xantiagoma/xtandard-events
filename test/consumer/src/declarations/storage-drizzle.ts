/**
 * Declaration emit (`declaration: true`) of `@xtandard/events/storage/drizzle` alone: the storage's type must
 * be nameable through `@xtandard/events`, never the kit's internals (TS2742 / TS2883).
 *
 * @module
 */

import { pgEventsKvTable } from "@xtandard/events/drizzle/pg";
import { createDrizzleStorage } from "@xtandard/events/storage/drizzle";

export const storage = createDrizzleStorage({ db: {}, table: pgEventsKvTable() });

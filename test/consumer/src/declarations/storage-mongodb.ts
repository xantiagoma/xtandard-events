/**
 * Declaration emit (`declaration: true`) of `@xtandard/events/storage/mongodb` alone: the storage's type must
 * be nameable through `@xtandard/events`, never the kit's internals (TS2742 / TS2883).
 *
 * @module
 */

import { createMongoStorage } from "@xtandard/events/storage/mongodb";

export const storage = createMongoStorage({} as Parameters<typeof createMongoStorage>[0]);

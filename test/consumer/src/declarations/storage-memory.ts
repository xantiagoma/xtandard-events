/**
 * Declaration emit (`declaration: true`) of `@xtandard/events/storage/memory` alone: the storage's type must
 * be nameable through `@xtandard/events`, never the kit's internals (TS2742 / TS2883).
 *
 * @module
 */

import { createMemoryStorage } from "@xtandard/events/storage/memory";

export const storage = createMemoryStorage();

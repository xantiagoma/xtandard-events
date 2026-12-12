/**
 * Declaration emit (`declaration: true`) of `@xtandard/events/storage/unstorage` alone: the storage's type must
 * be nameable through `@xtandard/events`, never the kit's internals (TS2742 / TS2883).
 *
 * @module
 */

import { createUnstorageStorage } from "@xtandard/events/storage/unstorage";

export const storage = createUnstorageStorage({} as Parameters<typeof createUnstorageStorage>[0]);

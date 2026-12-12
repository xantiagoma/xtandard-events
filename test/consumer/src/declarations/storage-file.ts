/**
 * Declaration emit (`declaration: true`) of `@xtandard/events/storage/file` alone: the storage's type must
 * be nameable through `@xtandard/events`, never the kit's internals (TS2742 / TS2883).
 *
 * @module
 */

import { createFileStorage } from "@xtandard/events/storage/file";

export const storage = createFileStorage({ dir: ".events" });

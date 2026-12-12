/**
 * Declaration emit (`declaration: true`) of `@xtandard/events/storage/libsql` alone: the storage's type must
 * be nameable through `@xtandard/events`, never the kit's internals (TS2742 / TS2883).
 *
 * @module
 */

import { createLibsqlStorage } from "@xtandard/events/storage/libsql";

export const storage = createLibsqlStorage({} as Parameters<typeof createLibsqlStorage>[0]);

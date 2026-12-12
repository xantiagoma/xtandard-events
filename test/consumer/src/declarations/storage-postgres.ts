/**
 * Declaration emit (`declaration: true`) of `@xtandard/events/storage/postgres` alone: the storage's type must
 * be nameable through `@xtandard/events`, never the kit's internals (TS2742 / TS2883).
 *
 * @module
 */

import { createPostgresStorage } from "@xtandard/events/storage/postgres";

export const storage = createPostgresStorage({ url: "postgres://localhost/app" });

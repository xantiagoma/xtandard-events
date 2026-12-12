/**
 * Declaration emit (`declaration: true`) of `@xtandard/events/storage/redis` alone: the storage's type must
 * be nameable through `@xtandard/events`, never the kit's internals (TS2742 / TS2883).
 *
 * @module
 */

import { createRedisStorage } from "@xtandard/events/storage/redis";

export const storage = createRedisStorage({
  client: {} as Parameters<typeof createRedisStorage>[0]["client"],
});

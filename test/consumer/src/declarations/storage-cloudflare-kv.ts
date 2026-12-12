/**
 * Declaration emit (`declaration: true`) of `@xtandard/events/storage/cloudflare-kv` alone: the storage's type must
 * be nameable through `@xtandard/events`, never the kit's internals (TS2742 / TS2883).
 *
 * @module
 */

import { createCloudflareKvStorage } from "@xtandard/events/storage/cloudflare-kv";

export const storage = createCloudflareKvStorage(
  {} as Parameters<typeof createCloudflareKvStorage>[0],
);

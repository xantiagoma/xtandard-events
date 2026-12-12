/**
 * Cloudflare Workers KV storage adapter. It wraps a `KVNamespace` **binding** —
 * the object Workers exposes on `env.MY_KV` — so it works in production Workers,
 * in local dev via `wrangler dev` / [Miniflare](https://miniflare.dev), and in
 * tests against any object that satisfies the small {@link KVNamespaceLike}
 * surface. There is **no npm peer dependency**: the binding is provided by the
 * runtime, so this adapter only needs the structural type.
 *
 * KV is eventually consistent (writes take up to ~60 s to reach every
 * location) and has list pagination — fine for projects and write keys,
 * which change rarely, but it has **no atomic primitive**: there is no
 * `compareAndSwap`. A write-key revocation may take a while to reach every
 * location, so prefer a database driver when revocation must be immediate. An optional `prefix`
 * namespaces every key (joined with `:`) and is stripped from
 * {@link CloudflareKvEventsStorage.getKeys} results, so several
 * deployments can share one namespace.
 *
 * ```ts
 * import { createCloudflareKvStorage } from "@xtandard/events/storage/cloudflare-kv";
 *
 * export default {
 *   async fetch(req: Request, env: { EVENTS: KVNamespace }) {
 *     const storage = createCloudflareKvStorage({ namespace: env.EVENTS, prefix: "prod" });
 *     // …build the engine over `storage`…
 *   },
 * };
 * ```
 *
 * The driver is `@xtandard/kit/storage/cloudflare-kv`.
 *
 * @module
 */

import * as kit from "@xtandard/kit/storage/cloudflare-kv";

export type {
  CloudflareKvStorageOptions,
  KVNamespaceLike,
} from "@xtandard/kit/storage/cloudflare-kv";

/**
 * The Workers KV storage. Declared here so a host that emits declarations can name it through
 * `@xtandard/events` (TS2742 / TS2883 otherwise).
 */
export interface CloudflareKvEventsStorage extends kit.CloudflareKvStorage {}

/** Create a {@link CloudflareKvEventsStorage} over a Workers KV namespace binding. */
export function createCloudflareKvStorage(
  options: kit.CloudflareKvStorageOptions,
): CloudflareKvEventsStorage {
  return kit.createCloudflareKvStorage(options);
}

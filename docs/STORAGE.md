# Storage

`@xtandard/events` keeps state in **two** places (ADR 0002):

- **The event store** (`store`, ADR 0003) holds everything a report reads: events, the identity
  merge table, persons, groups and daily rollups. It is a dedicated port with its own conformance
  suite — see the event-store docs.
- **Config storage** (`storage`, this page) holds the low-volume config that ingest reads on every
  request and the panel edits: **projects** and **write keys**. It is the four-method key/value
  contract every xtandard product shares.

The ten drivers are [`@xtandard/kit`](https://me.xantiagoma.com/xtandard-kit/)'s; each
`@xtandard/events/storage/*` subpath is a thin wrapper that passes the events defaults (the `evt`
key root, the `xtandard_events_kv` table / collection) and its own import path for error messages.

## The contract

```ts
interface EventsStorage {
  getItem<T>(key: string): Promise<T | null>;
  setItem<T>(key: string, value: T): Promise<void>;
  removeItem(key: string): Promise<void>;
  getKeys(prefix: string): Promise<string[]>;
}
```

Anything that implements the four methods works. Run the kit's conformance suite
(`@xtandard/kit/storage/testing`) against a bespoke backend; this repo runs it, with the `evt` key
root, on every wrapped driver (`test/storage-*.test.ts`, `test/sqlite.bun.test.ts`; the Redis,
MongoDB, Postgres and MySQL live suites run when `REDIS_URL`, `MONGO_URL`, `POSTGRES_URL` or
`MYSQL_URL` is set).

## Drivers

| Subpath                                           | Factory                                        | Peers            |
| ------------------------------------------------- | ---------------------------------------------- | ---------------- |
| `storage/memory`                                  | `createMemoryStorage`                          | —                |
| `storage/file`                                    | `createFileStorage`                            | —                |
| `storage/redis`                                   | `createRedisStorage`, `createRedisJSONStorage` | `redis`          |
| `storage/postgres`                                | `createPostgresStorage`                        | `pg` / PGlite    |
| `storage/drizzle`                                 | `createDrizzleStorage`                         | `drizzle-orm`    |
| `drizzle/pg` · `drizzle/mysql` · `drizzle/sqlite` | `pgEventsKvTable` etc. (table factories)       | `drizzle-orm`    |
| `storage/mongodb`                                 | `createMongoStorage`                           | `mongodb`        |
| `storage/sqlite`                                  | `createSqliteStorage`                          | — (`bun:sqlite`) |
| `storage/libsql`                                  | `createLibsqlStorage`                          | `@libsql/client` |
| `storage/unstorage`                               | `createUnstorageStorage`                       | `unstorage`      |
| `storage/cloudflare-kv`                           | `createCloudflareKvStorage`                    | — (a binding)    |

Defaults say events: the SQL table is `xtandard_events_kv`; the MongoDB database / collection is
`xtandard_events` / `xtandard_events_kv`. Redis and Cloudflare KV take an optional `prefix`.

```ts
import { createEvents } from "@xtandard/events";
import { createMemoryEventStore } from "@xtandard/events/store/memory";
import { createPostgresStorage } from "@xtandard/events/storage/postgres";
import { createDrizzleStorage } from "@xtandard/events/storage/drizzle";
import { pgEventsKvTable } from "@xtandard/events/drizzle/pg";

// Postgres: one jsonb table (`xtandard_events_kv`), created on first use.
const storage = createPostgresStorage({ client: pool });

// Or Drizzle: a table in your schema, migrated with drizzle-kit; no DDL from the driver.
export const eventsKv = pgEventsKvTable();
const viaDrizzle = createDrizzleStorage({ db: drizzle(pool), table: eventsKv });

const events = createEvents({ store: createMemoryEventStore(), storage });
```

`createDrizzleStorage({ run })` routes every operation through your runner: each `getItem`,
`setItem`, `compareAndSwap`… is one `run(fn)` call, and its statements run on the `db` handed to
`fn`. Use it for a transaction that sets the tenant first (`SET LOCAL`, for row-level security), a
replica router or a retry wrapper:

```ts
const storage = createDrizzleStorage({
  db,
  table: eventsKv,
  run: (fn) =>
    db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('app.tenant', ${currentTenant()}, true)`);
      return fn(tx);
    }),
});
```

The table factories are named `*EventsKvTable` (not `*EventsTable`) because the Drizzle event
stores own tables for the events themselves.

Conventions shared by every kit driver: borrowed clients are never closed; optional peers (and
`bun:sqlite`) load lazily on first use with an error naming the package to install; keys are case-,
accent- and byte-exact on every driver and `getKeys(prefix)` matches literally. The per-driver
details are in the [kit's storage guide](https://me.xantiagoma.com/xtandard-kit/).

**Default:** without `storage`, config lives in memory and is lost on restart; the engine warns once
the first time a project or key is written there. Static projects (below) need no storage at all.

## Key layout

Every key starts with the `evt/` root (`ROOT` in `src/keys.ts`); ids are `encodeURIComponent`-ed.

| Key                   | Value      | Notes                                                 |
| --------------------- | ---------- | ----------------------------------------------------- |
| `evt/projects/{id}`   | `Project`  | one key per project                                   |
| `evt/keys/{writeKey}` | `WriteKey` | one key per write key: the ingest lookup is one `get` |

```ts
interface Project {
  id: string; // [a-z0-9][a-z0-9_-]{0,62}
  name: string;
  ipMode: "hash" | "drop" | "keep";
  botMode: "drop" | "keep";
  clientGroups?: "trust" | "ignore";
  timezone: string; // IANA zone reports bucket by (ADR 0014), default "UTC"
  static?: boolean; // declared in code
  createdAt: string; // ISO-8601
  updatedAt: string;
}

interface WriteKey {
  key: string; // "wk_" + 32 url-safe characters (static keys: any non-empty string)
  project: string;
  label: string;
  createdAt: string;
  revokedAt: string | null;
}
```

Several products can share one database: each uses its own key root and, by default, its own table.

## Projects

```ts
await events.projects.create({ id: "web", name: "Web app", ipMode: "hash", botMode: "drop" });
await events.projects.update("web", { botMode: "keep" });
await events.projects.list(); // static first, then stored, by id
await events.projects.delete("web"); // its write keys AND all its events, persons and groups
```

- **Static projects** — `createEvents({ projects: [{ id, name?, writeKeys: [...], ipMode?,
botMode? }] })` declares projects in code. They need no storage, are listed first with
  `static: true`, and are read-only: updating or deleting them, or creating / revoking their keys,
  throws `ReadonlyError`.
- **The default project** (`defaultProject`, default `"default"`) always exists. Until it is stored
  it reads as an implicit project with the engine defaults (`ip.mode`, `bots.mode`); `update()`
  stores it.
- New projects take `ipMode` / `botMode` from `createEvents({ ip: { mode }, bots: { mode } })`
  (defaults `"hash"` / `"drop"`).

## Write keys

```ts
const key = await events.keys.create("web", { label: "browser" }); // { key: "wk_…", … }
await events.keys.list("web"); // static keys, then stored ones newest first (revoked included)
await events.keys.revoke(key.key);
await events.keys.lookup(key.key); // the active key or null (what ingest uses)
```

Lookups are cached in-process for **30 seconds** (hits and misses). A create or revoke in this
process takes effect immediately; another process sees a revocation within the TTL. Keys are 192
random bits (`wk_` + 32 base64url characters).

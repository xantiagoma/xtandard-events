# Event stores

Events, identities, persons, accounts and daily rollups live behind one port, the **`EventStore`**
(`src/store/contract.ts`, ADR 0003). Project config and write keys don't: they are on kit KV storage
(ADR 0002, [STORAGE.md](./STORAGE.md)). The stores (ADR 0003, ADR 0013):

| Subpath                             | Factory                               | Runs on                                                                      |
| ----------------------------------- | ------------------------------------- | ---------------------------------------------------------------------------- |
| `@xtandard/events/store/memory`     | `createMemoryEventStore()`            | plain arrays and maps (tests, demos, one small process)                      |
| `@xtandard/events/store/postgres`   | `createPostgresEventStore({ db })`    | any Drizzle `pg-core` db: node-postgres, postgres.js, PGlite, Bun SQL        |
| `@xtandard/events/store/sqlite`     | `createSqliteEventStore({ db })`      | any Drizzle `sqlite-core` db: bun:sqlite, better-sqlite3, libsql / Turso     |
| `@xtandard/events/store/duckdb`     | `createDuckdbEventStore({ path })`    | in-process DuckDB (`@duckdb/node-api`, Node and Bun) + Parquet (0.2)         |
| `@xtandard/events/store/clickhouse` | `createClickhouseEventStore({ url })` | ClickHouse over its HTTP interface (`fetch`, no driver), 23.3+ / Cloud (0.2) |

All of them pass the same conformance suite, including report fixtures whose expected numbers were
computed by hand.

## The port

```ts
interface EventStore {
  readonly capabilities: EventStoreCapabilities;
  migrate(): Promise<void>;
  insertEvents(events): Promise<{ inserted: string[]; duplicates: string[] }>; // idempotent by (project, messageId)
  // identity primitives (the engine owns the rules, ADR 0004)
  resolve / ensurePerson / linkIdentity / mergePersons / updatePerson / getPerson / listPersons
  upsertGroup / addGroupMember / currentGroup / getGroup / listGroups
  // reads
  events(query): Promise<Page<StoredEvent>>; // timelines, filters, live stream (`after`)
  trends / funnel / retention
  eventNames(project); propertyKeys(project, event?, groupId?);
  // data rights
  deletePerson(project, personId); exportEvents(query); deleteProject(project);
  // optional, when capabilities.parquet
  exportParquet?(query): Promise<{ rows; path }>; importParquet?(path, options?): Promise<{ inserted; duplicates }>;
}
```

`capabilities` says what a store can do (`rollups`, `trends`, `funnels`, `retention`, `timelines`,
`exactUniques`, `sql`, `maxFunnelSteps`, `maxRangeDays`, and from 0.2 `parquet`, `identity`,
`timeZones`, `sampled`); the engine, the API and the UI adapt to it. Every bundled store reports the 0.1 defaults (`DEFAULT_CAPABILITIES`): 6 funnel steps, 366-day
ranges. Pass `capabilities: { … }` to any factory to lower a limit or turn rollups off.

### Report semantics, in one place

The memory store's reports **are** the specification: `src/reports/reference.ts`. In short (full
text in PLAN.md "Report semantics" and ADR 0005):

- **Common.** One project; `from` inclusive, `to` exclusive (epoch ms within ±8.64e15 — the `Date`
  range — or ISO-8601; anything else, and a cursor outside that range, is a `ValidationError`); UTC day or ISO
  week (Monday) buckets; bot events never count; an event's person is the person its `distinctId`
  maps to now (or the distinct id itself when unmapped); `"$any"` matches `track` / `page` /
  `screen`.
- **Trends.** Up to 5 series of `total` / `uniques` (persons, or accounts with `unit: "group"`) /
  `sum` of a numeric `properties.` path. Contiguous, zero-filled buckets; `uniques` totals are
  distinct over the range. A breakdown keeps the top `limit` (default 10, max 50) values by line
  total and computes the rest as one `"$other"` line; a missing value is `"(none)"`.
- **Funnels.** 2–6 steps; the range bounds the first step only. Per first-step event at `t1`, each
  next step is the earliest matching event with `t > t_prev` (strictly later) and `t ≤ t1 + window`
  (default 14 days, max 90). A unit's chain is its deepest; ties take the earliest `t1`, then the
  smallest event id. A breakdown reads the chosen first-step event.
- **Retention.** Cohorts by `firstSeen` (default) or the first `startEvent` over all history;
  cell k counts members with a return event at or after their entry inside period k of the cohort
  (k = 0 is the cohort period). Every cohort period of the range is listed.
- **Rollup fast path.** `daily_rollups` (written in the insert transaction, decremented by
  `deletePerson`) answer trends when every series is a plain `total` without `where`, there is no
  breakdown, and `from` / `to` are UTC midnights. `fromRollups: true` says so.
- **Event names** (`eventNames`, the pickers) never scan the whole table: activity names come from
  `daily_rollups` (exact `count`, `lastSeen` = UTC start of the last day seen); `$identify` /
  `$group` / `$alias` — and every name when rollups are off — are counted over the 90 days up to
  the project's latest event (exact `lastSeen`). The engine caches the answer per project for 10 s.

### Filters and fields

`where` is a flat AND list of [`@xtandard/lib/filters`](https://me.xantiagoma.com/xtandard-lib/)
column filters. A field is a top-level column (`event`, `type`, `distinctId`, `userId`,
`anonymousId`, `groupId`, `country`, `region`, `city`; kinds `text` / `enum`) or a path into a JSON
column: `properties.<path>`, `context.<path>`, `traits.<path>` with segments `[A-Za-z0-9_$-]+`
(kinds `text`, `enum`, `number`, `boolean`). A segment may not be all digits: paths never index
into arrays (`properties.items.0.sku` is refused — Postgres would read `0` as an index, SQLite and
the reference as a key). Anything else is a `ValidationError`.

JSON values are read **by type** on every engine: a `text` filter sees strings only, a `number`
filter numbers only (the string `"12"` is not `12`), a `boolean` filter booleans only. NULLs follow
SQL's three-valued logic (`ne "pro"` does not match a missing plan). A breakdown value is the string
itself or the JSON text of a number / boolean (`12.5`, `true`).

## Postgres

```ts
import { drizzle } from "drizzle-orm/node-postgres";
import { createPostgresEventStore } from "@xtandard/events/store/postgres";
import { createEvents } from "@xtandard/events";

const store = createPostgresEventStore({ db: drizzle(process.env.DATABASE_URL!) });
await store.migrate(); // CREATE TABLE / INDEX IF NOT EXISTS — idempotent

const events = createEvents({ store, storage: store.kv() }); // config on the same database
```

- `tablePrefix` (default `xtandard_events_`, `[a-z_][a-z0-9_]*`) names every table.
- `eventsPgSchema(prefix?)` returns the tables as Drizzle schema, so drizzle-kit can own the
  migrations instead of `migrate()`.
- Text keys are `COLLATE "C"` (code-point order for keyset paging and breakdown ties), JSON is
  `jsonb`, times are `bigint` epoch ms, booleans `boolean`.
- `store.kv()` is the kit's Drizzle KV driver on table `<prefix>kv` (created by `migrate()`).

## SQLite

```ts
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { createSqliteEventStore } from "@xtandard/events/store/sqlite";

const store = createSqliteEventStore({ db: drizzle(new Database("events.db")) });
await store.migrate();
```

- Sync drivers (bun:sqlite, better-sqlite3) and async ones (libsql / Turso) both work. Writes are
  serialized in-process (SQLite has one writer anyway).
- **libsql `:memory:` doesn't work for writes:** a libsql transaction takes the client's connection
  and the next one opens a fresh, empty in-memory database. Use a file or a remote database.
- Needs SQLite 3.38+ (the JSON `->` operator); every current driver bundles a newer one.
- JSON is `text`, booleans `0` / `1`, times `integer` epoch ms. `eventsSqliteSchema(prefix?)`
  returns the Drizzle schema.
- Text matching follows Postgres: the `like` filter is case-sensitive (rendered as `GLOB` with a
  translated pattern, `\` escapes honoured). Case-insensitive matching — `ilike`, `notIlike`,
  `contains`, `startsWith`, `endsWith` and the persons / accounts `search` — uses SQLite's
  `LIKE` / `lower()`, which fold **ASCII letters only**: `"É"` and `"é"` differ on SQLite, not on
  Postgres or the memory store.

## DuckDB

In-process, columnar analytics: the store for large event volumes on one machine, for notebooks,
and for archiving to Parquet. It runs the same report SQL as Postgres and SQLite (the shared
Drizzle layer, rendered with Drizzle's Postgres dialect and bound natively by DuckDB) and adds
Parquet export / import. Needs the optional peers `@duckdb/node-api` (tested with 1.4 LTS and 2.0)
and `drizzle-orm`; it loads under Node and Bun alike.

```ts
import { createEvents } from "@xtandard/events";
import { createFileStorage } from "@xtandard/events/storage/file";
import { createDuckdbEventStore } from "@xtandard/events/store/duckdb";

const store = createDuckdbEventStore({ path: "./events.duckdb" }); // or nothing: in memory
await store.migrate(); // CREATE TABLE IF NOT EXISTS — idempotent

// The DuckDB store has no KV table: config goes to any kit storage.
const events = createEvents({ store, storage: createFileStorage({ dir: "./.events/config" }) });
```

- **Options.** `path` (a file, created when missing; default `":memory:"`) or `instance` (a
  `DuckDBInstance` you own: the store opens its own connection on it and never closes the
  instance), `tablePrefix`, `capabilities`, `generateId`, `now`. `store.close()` closes the
  connection (and the instance it opened).
- **Capabilities.** The 0.1 defaults plus `parquet: true`.
- **Tables.** The [layout below](#table-layout) without the `kv` table, typed `VARCHAR` (DuckDB
  compares by byte, i.e. code point, like Postgres `COLLATE "C"`), `JSON`, `BOOLEAN` and `BIGINT`
  epoch ms. Only the keys are indexed (primary keys and the unique `(project, message_id)` that
  makes inserts idempotent): DuckDB scans columns with zone maps, and secondary ART indexes would
  only slow bulk inserts.
- **One connection, serialized.** Every statement and transaction of a store runs on its own
  connection, one at a time (insert + rollups is one transaction, as on the other SQL stores). The
  connection runs `SET SESSION integer_division = true` (the shared bucket arithmetic uses `/`).
  A DuckDB file has one writer process: open it from one server process, and read it elsewhere
  with `ATTACH '…' (READ_ONLY)`, or export Parquet.
- **SQL access.** `store.query(sql, params?)` runs SQL on the store's connection (`$1`… bind
  `params`; `BIGINT` comes back as `number`). JSON reads are
  `json_extract_string(properties, '$.plan')`; a UTC day is `"timestamp" - "timestamp" % 86400000`
  (or `epoch_ms("timestamp")` for a `TIMESTAMP`); the rules in [SQL access](#sql-access-bi-tools-agents)
  apply unchanged.
- **Parquet.** `store.exportParquet({ project, from?, to?, personId?, path, credentials?,
compression? })` writes `COPY (SELECT … ORDER BY timestamp, id) TO path (FORMAT parquet)` — the
  events table's columns, bots included; `store.importParquet(path, { project?, credentials? })`
  loads such a file back like `insertEvents` (idempotent by `(project, message_id)`, rollups
  follow; `project` re-targets every row). Paths may be `s3://`, `r2://` or `gs://`: pass
  `credentials` (`{ type: "s3" | "r2" | "gcs", keyId, secret, region?, endpoint?, accountId?,
urlStyle?, useSsl?, sessionToken? }`) and the store creates a temporary DuckDB secret for the
  call (DuckDB's `httpfs` extension, installed on first use), or create the secret yourself on a
  shared instance. See [Export → Parquet](./EXPORT.md#parquet).
- **Any store to Parquet.** `writeEventsParquet(iterable, { path })` and
  `readEventsParquet(path, { project? })` (same subpath) go through a temporary in-memory DuckDB, so
  a Postgres or SQLite deployment can archive to Parquet and load it back with `insertEvents`;
  the CLI's `export --format parquet` uses them for stores without the capability.
- **Limits.** JSON path segments are object keys only (`properties.items.0` reads a key `"0"`, as
  on SQLite; Postgres would index an array). A Parquet file holds events, not persons or
  identities: after an import, events count by distinct id until their ids are linked again
  (identify / alias calls), and retention "by first seen" needs persons.

## ClickHouse

```ts
import { createClickhouseEventStore } from "@xtandard/events/store/clickhouse";
import { createEvents } from "@xtandard/events";

const store = createClickhouseEventStore({
  url: process.env.CLICKHOUSE_URL!, // http://localhost:8123, https://xyz.clickhouse.cloud:8443
  database: "default", // default
  username: process.env.CLICKHOUSE_USER, // default "default"
  password: process.env.CLICKHOUSE_PASSWORD,
});
await store.migrate(); // CREATE TABLE IF NOT EXISTS — idempotent

const events = createEvents({ store, storage }); // config on any kit KV storage
```

- **No driver.** The store talks to the HTTP interface with `fetch` (pass `fetch` to inject one),
  so it runs on Node, Bun, Deno and edge runtimes and adds no peer dependency. Every value is a
  server-side query parameter (`{p0:String}` + `param_p0=…`), never spliced into SQL; inserts are
  `JSONEachRow`. `settings` adds ClickHouse settings to every request.
- **Versions.** Tested on `clickhouse/clickhouse-server:24` (CI and locally); needs 23.3+
  (lightweight `DELETE`, `ReplacingMergeTree(version, is_deleted)`, window functions). ClickHouse
  Cloud works as is (its `MergeTree`s are replicated; the store disables insert block dedupe so
  repeated rollup deltas aren't dropped). `clickhouseSchema({ enginePrefix: "Replicated" })` emits
  `Replicated*` engines for a self-managed cluster with default replica macros.
- **Capabilities.** Everything: rollups, trends, funnels, retention, timelines, `exactUniques`
  (`uniqExact`), `sql`.
- `tablePrefix` (default `xtandard_events_`) names the tables; `clickhouseSchema()` returns the DDL
  if you manage it yourself. `store.http` is the raw client (`select`, `command`, `insert`) for
  your own SQL against the same database. There is no `store.kv()`: keep project config on any
  kit KV storage ([STORAGE.md](./STORAGE.md)).

### ClickHouse tables

| Table (default prefix)          | Engine, order key                                                           | Notes                                                                                                                                                                 |
| ------------------------------- | --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `xtandard_events_events`        | `MergeTree`, `(project, event, timestamp, id)`                              | the same columns as the SQL stores; JSON as `String` (ZSTD), `bot Bool`, times `Int64` epoch ms; bloom-filter skip indexes on `message_id`, `distinct_id`, `group_id` |
| `xtandard_events_identities`    | `ReplacingMergeTree(version, is_deleted)`, `(project, distinct_id)`         | the merge table: a re-point inserts a new version; read with `FINAL`                                                                                                  |
| `xtandard_events_persons`       | `ReplacingMergeTree(version, is_deleted)`, `(project, id)`                  | `traits`, `identified`, `first_seen`, `last_seen`, `created_at`; a deleted / merged-away person is a tombstone (`is_deleted = 1`)                                     |
| `xtandard_events_groups`        | `ReplacingMergeTree(version, is_deleted)`, `(project, id)`                  | `traits`, `first_seen`, `last_seen`                                                                                                                                   |
| `xtandard_events_group_members` | `ReplacingMergeTree(version, is_deleted)`, `(project, group_id, person_id)` | `first_seen`, `last_seen`                                                                                                                                             |
| `xtandard_events_daily_rollups` | `SummingMergeTree(count)`, `(project, day, event)`                          | written by the store (`+n` per inserted batch, `−n` on `deletePerson`); always read as `sum(count)`                                                                   |

`version` is a microsecond clock, strictly increasing within one process.

### ClickHouse writes, dedupe and concurrency

ClickHouse has neither transactions nor unique constraints, so:

- **Idempotent inserts** are a read-before-insert: per batch, the store looks the message ids up
  (`message_id` bloom filter) and inserts only the new ones, then the rollup deltas. The
  conformance suite's duplicate cases hold.
- **Identity primitives** read the latest row version, then insert the next one (or a tombstone).
- Both are serialized **per project inside one process** (an async mutex), which is what makes
  concurrent `ensurePerson` calls agree on one person and a retried batch a no-op.
- **Multi-writer caveat.** Two processes writing the same project can race: both may insert the
  same `messageId` (a duplicate event), or create two persons for one new distinct id. Run one
  writer per project (one ingest worker, or route by project), or accept rare duplicates. Reads
  don't dedupe events.
- **GDPR erase and `deleteProject`** are lightweight `DELETE`s (`mutations_sync = 2`, so they
  finish before the call returns) of every row version; `deletePerson` also writes negative rollup
  deltas. Deleted rows disappear from queries at once and from disk on the next merge.

### ClickHouse SQL access

Same rules as the SQL stores — resolve people through `identities` (with `FINAL`), skip bots,
bucket epoch ms with integer arithmetic — in ClickHouse SQL. JSON lives in `String` columns:
read it by type with `JSONType` + `JSONExtract*`, as the store does.

```sql
-- Daily unique persons doing anything, March 2026
SELECT e.timestamp - e.timestamp % 86400000 AS day_ms,
       uniqExact(coalesce(i.person_id, e.distinct_id)) AS persons
FROM xtandard_events_events AS e
LEFT JOIN (SELECT distinct_id, person_id FROM xtandard_events_identities FINAL
           WHERE project = 'default') AS i ON i.distinct_id = e.distinct_id
WHERE e.project = 'default' AND e.bot = 0
  AND e.type IN ('track', 'page', 'screen')
  AND e.timestamp >= 1772323200000 AND e.timestamp < 1775001600000
GROUP BY day_ms ORDER BY day_ms
SETTINGS join_use_nulls = 1;

-- Sign-ups by plan
SELECT if(JSONType(properties, 'plan') = 'String', JSONExtractString(properties, 'plan'), '(none)') AS plan,
       count() AS n
FROM xtandard_events_events
WHERE project = 'default' AND event = 'Signed Up' AND bot = 0
GROUP BY plan ORDER BY n DESC;

-- Event volume per day from the rollups (cheap at any size)
SELECT day, event, sum(count) AS n
FROM xtandard_events_daily_rollups
WHERE project = 'default'
GROUP BY day, event HAVING n > 0 ORDER BY day, n DESC;
```

### How the ClickHouse reports run

- Trends: `count()`, `sum()` and `uniqExact()` per bucket and over the range; the rollup fast path
  reads `daily_rollups`.
- Funnels reproduce the reference chain rule with window functions (a running `min` per unit over
  chain rows and step events, newest first). `windowFunnel` is not used: it returns no step times
  (`avgSecondsFromPrevious`), no chosen first event (breakdowns) and has its own same-millisecond
  rules.
- The ClickHouse-SQL builder (`src/store/clickhouse/sql.ts`) is shared with the ClickHouse-dialect
  stores to come (Tinybird, Analytics Engine): it renders with bound parameters or escaped
  literals, and both give identical reports (tested live).

### ClickHouse limits

- No `store.kv()`; config goes on another KV storage.
- Single-writer-per-project dedupe (above).
- `FINAL` reads merge the identity tables at query time; on very large identity tables, schedule
  `OPTIMIZE TABLE … FINAL` off-peak.
- Event lists sort by `(timestamp, id)` across the project's rows; the order key favours
  per-event-name reports, not the newest-first timeline.

## Table layout

Every table carries `project`; every query filters on it first.

| Table (default prefix)          | Key                              | Columns / indexes                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------- | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `xtandard_events_events`        | `(project, id)`                  | `message_id` (unique per project), `type`, `event`, `distinct_id`, `user_id`, `anonymous_id`, `group_id`, `timestamp`, `received_at`, `sent_at`, `properties`, `traits`, `context`, `ip`, `country`, `region`, `city`, `bot`. Indexes: `(project, timestamp, id)`, `(project, event, timestamp)`, `(project, distinct_id, timestamp)`, `(project, group_id, timestamp)`, `(project, received_at, id)` |
| `xtandard_events_identities`    | `(project, distinct_id)`         | `person_id`, `created_at`; index `(project, person_id)` — the merge table                                                                                                                                                                                                                                                                                                                             |
| `xtandard_events_persons`       | `(project, id)`                  | `traits`, `identified`, `first_seen`, `last_seen`, `created_at`; indexes `(project, last_seen, id)`, `(project, first_seen)`                                                                                                                                                                                                                                                                          |
| `xtandard_events_groups`        | `(project, id)`                  | `traits`, `first_seen`, `last_seen`                                                                                                                                                                                                                                                                                                                                                                   |
| `xtandard_events_group_members` | `(project, group_id, person_id)` | `first_seen`, `last_seen`; index `(project, person_id, last_seen)`                                                                                                                                                                                                                                                                                                                                    |
| `xtandard_events_daily_rollups` | `(project, day, event)`          | `count` — non-bot track / page / screen events per UTC day (`day` = epoch ms of midnight)                                                                                                                                                                                                                                                                                                             |
| `xtandard_events_kv`            | `key`                            | `value` — kit KV storage (projects, write keys; not on DuckDB)                                                                                                                                                                                                                                                                                                                                        |

Events are never updated. Identity merges re-point `identities` rows, so every past report sees a
merge at once.

## SQL access (BI tools, agents)

The tables are plain SQL; anything that can read your database can read your analytics. Resolve
people through `identities`, skip bots, and bucket epoch ms with integer arithmetic. Postgres
examples (SQLite: replace `properties->>'plan'` with `json_extract(properties, '$.plan')` and
`bot = false` with `bot = 0`):

```sql
-- Daily unique persons doing anything, March 2026
SELECT e."timestamp" - e."timestamp" % 86400000 AS day_ms,
       COUNT(DISTINCT COALESCE(i.person_id, e.distinct_id)) AS persons
FROM xtandard_events_events e
LEFT JOIN xtandard_events_identities i
  ON i.project = e.project AND i.distinct_id = e.distinct_id
WHERE e.project = 'default' AND e.bot = false
  AND e."type" IN ('track', 'page', 'screen')
  AND e."timestamp" >= 1772323200000 AND e."timestamp" < 1775001600000
GROUP BY 1 ORDER BY 1;

-- Sign-ups by plan
SELECT COALESCE(properties->>'plan', '(none)') AS plan, COUNT(*)
FROM xtandard_events_events
WHERE project = 'default' AND event = 'Signed Up' AND bot = false
GROUP BY 1 ORDER BY 2 DESC;

-- A 2-step funnel by hand: persons who signed up, and of those, purchased within 14 days
WITH s AS (
  SELECT COALESCE(i.person_id, e.distinct_id) AS person, MIN(e."timestamp") AS t1
  FROM xtandard_events_events e
  LEFT JOIN xtandard_events_identities i ON i.project = e.project AND i.distinct_id = e.distinct_id
  WHERE e.project = 'default' AND e.event = 'Signed Up' AND e.bot = false
    AND e."timestamp" >= 1772323200000 AND e."timestamp" < 1775001600000
  GROUP BY 1
)
SELECT COUNT(*) AS signed_up,
       COUNT(*) FILTER (WHERE EXISTS (
         SELECT 1 FROM xtandard_events_events p
         LEFT JOIN xtandard_events_identities pi ON pi.project = p.project AND pi.distinct_id = p.distinct_id
         WHERE p.project = 'default' AND p.event = 'Purchased' AND p.bot = false
           AND COALESCE(pi.person_id, p.distinct_id) = s.person
           AND p."timestamp" > s.t1 AND p."timestamp" <= s.t1 + 14 * 86400000
       )) AS purchased
FROM s;
```

The hand-written funnel starts each person at its first sign-up; the built-in funnel tries every
sign-up and keeps the deepest chain, so it can be higher.

## Writing a store

1. Implement `EventStore` (start from the memory store: it is the smallest complete one).
2. Reuse the shared pieces rather than re-deriving them: validation (`validateTrends`,
   `validateFunnel`, `validateRetention`, `normalizeEventList`), the field grammar and typed reads
   (`src/reports/fields.ts`), bucketing (`src/reports/time.ts`) and cursors
   (`src/reports/cursor.ts`: base64url of `[number, id]`, interchangeable between stores).
3. Run the conformance suite under your test runner:

```ts
import { describe, expect, test } from "vitest"; // or "bun:test"
import { runEventStoreConformance } from "@xtandard/events/testing";

runEventStoreConformance({ describe, test, expect }, async () => myStore, { name: "my store" });
```

`makeStore` may return the same (migrated) store each time: every case uses fresh project ids.
`reportFixtures` and `loadReportFixtures(store, project)` are exported too, for ad-hoc checks.

## Adding a report

1. Write the reference implementation in `src/reports/reference.ts` (pure, over `ReportData`), and
   its validation in `src/reports/validate.ts`.
2. Add **hand-computed** fixtures to `src/testing/fixtures.ts`: extend the dataset if needed and
   write the expected result as literals, with the computation in a comment. Never generate them
   with the reference. Then break the reference on purpose and check that a fixture fails.
3. Add the method to the port (`src/store/contract.ts`) and a capability flag if some stores can't
   answer it.
4. Implement it in the memory store (call the reference) and in `src/store/sql/store.ts` (bounded,
   parameterized SQL; dialect differences go in `src/store/sql/dialect.ts`).
5. Run the conformance suite on every store: memory, PGlite (`test/store-postgres.test.ts`),
   bun:sqlite (`test/store-sqlite.bun.test.ts`), libsql (`test/store-libsql.test.ts`) and DuckDB
   (`test/store-duckdb.test.ts`, `test/store-duckdb.bun.test.ts`).

## Engine differences worth knowing

- **Case folding.** `ilike` / `contains` and person / group search fold Unicode case on Postgres and
  DuckDB, and ASCII only on SQLite; `like` is case-sensitive on Postgres and ASCII-insensitive on SQLite. The
  memory store follows Postgres.
- **Floats.** `sum` and averages can differ in the last bits between engines (summation order).
- **Large or exotic numbers** in breakdowns (`1e21`) print as each engine's JSON text.
- **Concurrency.** `ensurePerson` is insert-if-absent on the identities key, so concurrent first
  sightings agree on one person. Trait updates are read-modify-write: across processes the last
  writer wins (ADR 0004).

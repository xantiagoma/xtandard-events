# Event stores

Events, identities, persons, accounts and daily rollups live behind one port, the **`EventStore`**
(`src/store/contract.ts`, ADR 0003). Project config and write keys don't: they are on kit KV storage
(ADR 0002, [STORAGE.md](./STORAGE.md)). The stores (ADR 0003, ADR 0013):

| Subpath                             | Factory                               | Runs on                                                                      |
| ----------------------------------- | ------------------------------------- | ---------------------------------------------------------------------------- |
| `@xtandard/events/store/memory`     | `createMemoryEventStore()`            | plain arrays and maps (tests, demos, one small process)                      |
| `@xtandard/events/store/postgres`   | `createPostgresEventStore({ db })`    | any Drizzle `pg-core` db: node-postgres, postgres.js, PGlite, Bun SQL        |
| `@xtandard/events/store/sqlite`     | `createSqliteEventStore({ db })`      | any Drizzle `sqlite-core` db: bun:sqlite, better-sqlite3, libsql / Turso     |
| `@xtandard/events/store/mysql`      | `createMysqlEventStore({ db })`       | a Drizzle `mysql-core` db (mysql2) on MySQL 8.0+ or MariaDB 10.6+            |
| `@xtandard/events/store/timescale`  | `createTimescaleEventStore({ db })`   | a Drizzle `pg-core` db on TimescaleDB: the Postgres store on a hypertable    |
| `@xtandard/events/store/duckdb`     | `createDuckdbEventStore({ path })`    | in-process DuckDB (`@duckdb/node-api`, Node and Bun) + Parquet (0.2)         |
| `@xtandard/events/store/clickhouse` | `createClickhouseEventStore({ url })` | ClickHouse over its HTTP interface (`fetch`, no driver), 23.3+ / Cloud (0.2) |
| `@xtandard/events/store/mongodb`    | `createMongoEventStore({ db })`       | MongoDB 6.0+ on the `mongodb` driver; reports as aggregation pipelines (0.2) |

Two more keep only events and lean on a **companion** store for identities
([below](#companion-identity)):

| Subpath                                   | Factory                                                       | Runs on                                                                                   |
| ----------------------------------------- | ------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `@xtandard/events/store/tinybird`         | `createTinybirdEventStore({ token, companion })`              | a Tinybird data source: Events API writes, Query API (ClickHouse SQL) reads; every report |
| `@xtandard/events/store/analytics-engine` | `createAnalyticsEngineEventStore({ datasetName, companion })` | Workers Analytics Engine: binding writes, SQL API reads; sampled, trends + timelines only |

All of them pass the same conformance suite, including report fixtures whose expected numbers were
computed by hand; a store skips only the parts its capability flags say it can't do (funnels,
retention, cross-batch dedupe, deletes on Analytics Engine).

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
  // optional, multi-writer (ADR 0015)
  withProjectLock?(project, fn: (view: EventStore) => Promise<T>): Promise<T>; // when identityLocks
  reconcilePersons?(project, { graceMs }?): Promise<{ emptyPersons; danglingIdentities; unresolvedEvents }>;
  rebuildRollups?(project): Promise<{ rows; fixed }>;
  // optional, ADR 0016 (when capabilities.paths / cohorts)
  paths?(query): Promise<PathsResult>;
  cohortMembers?(project, filter, { asOf?, cursor?, limit?, groupId? }): Promise<Page<string>>;
  cohortCount?(project, filter, { asOf?, groupId? }): Promise<number>;
}
```

`capabilities` says what a store can do (`rollups`, `trends`, `funnels`, `retention`, `timelines`,
`exactUniques`, `sql`, `maxFunnelSteps`, `maxRangeDays`, and from 0.2 `parquet`, `identity`,
`timeZones`, `sampled`, then `identityLocks`, `transactions` (ADR 0015), then `unorderedFunnels`,
`cohorts`, `paths` (ADR 0016)); the engine, the API and the UI
adapt to it. Every bundled store reports the 0.1 defaults (`DEFAULT_CAPABILITIES`): 6 funnel steps, 366-day
ranges, plus `timeZones: true` and the three ADR 0016 flags — except Tinybird (no `cohorts`) and
Analytics Engine (none) — (the defaults stay `false`, so a third-party store that spreads
`DEFAULT_CAPABILITIES` must opt in). The companion wrapper (`createCompanionEventStore`) passes
`paths` through when the backend implements it and always reports `cohorts: false`. Pass `capabilities: { … }` to any factory to lower a limit or
turn rollups off.

### Several writers (ADR 0015)

`identityLocks` means the store has `withProjectLock(project, fn)`: `fn` holds the project's write
lock **across processes** and works through the view it receives (bound to one transaction when
`transactions` is true). The engine runs each ingest batch's identity steps + insert, every
`persons.delete` / `projects.delete` and the maintenance calls in it, so several app servers can
ingest into one project. Without it, only writers in one process are serialized.

| Store                      | `identityLocks` | `transactions` | How                                                                          | `reconcilePersons` | `rebuildRollups` |
| -------------------------- | --------------- | -------------- | ---------------------------------------------------------------------------- | ------------------ | ---------------- |
| memory                     | —               | —              | one process by nature                                                        | —                  | —                |
| Postgres, Timescale        | ✓               | ✓              | `pg_advisory_xact_lock(hashtextextended('<events table>:<project>', 0))`     | —                  | —                |
| MySQL, MariaDB             | ✓               | ✓              | row lock on the project's row in `<prefix>locks` (`migrate()` creates it)    | —                  | —                |
| SQLite                     | ✓               | ✓              | the transaction's `BEGIN IMMEDIATE` + `busyTimeoutMs` (default 5000)         | —                  | —                |
| MongoDB                    | ✓               | —              | lease document in `<prefix>locks` (`lockLeaseMs` 30 s, `lockTimeoutMs` 60 s) | ✓                  | ✓                |
| DuckDB                     | —               | —              | one read-write process per file (DuckDB's rule)                              | —                  | —                |
| ClickHouse                 | —               | —              | none: run one writer per project, or reconcile on a schedule                 | ✓                  | ✓                |
| Tinybird, Analytics Engine | the companion's | —              | the companion's `withProjectLock` (identity); event dedupe is per process    | —                  | —                |

`reconcilePersons` and `rebuildRollups` are exposed as `events.maintenance.*` and as
`xtandard-events maintenance reconcile|rebuild-rollups --project <id>`; on a store without them the
engine throws `UnsupportedError` (the SQL stores keep identity and rollups in the insert's
transaction, so there is nothing to repair). `test/multiwriter-harness.ts` runs 4 Bun processes
against one project and checks the invariants; reuse it for a new store.

### Report semantics, in one place

The memory store's reports **are** the specification: `src/reports/reference.ts`. In short (full
text in PLAN.md "Report semantics" and ADR 0005):

- **Common.** One project; `from` inclusive, `to` exclusive (epoch ms within ±8.64e15 — the `Date`
  range — or ISO-8601; anything else, and a cursor outside that range, is a `ValidationError`); day or ISO
  week (Monday) buckets in the report's time zone (UTC by default; see below); bot events never count; an event's person is the person its `distinctId`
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
- **Unordered funnels, cohorts, paths** (ADR 0016, [Reports](./REPORTS.md#saved-cohorts)).
  `order: "unordered"`: any step anchors, a step completes at its first event in
  `[ta, ta + window]`, step k counts units that completed ≥ k + 1 steps. A `cohort` filter
  reaches a store already resolved to a `CohortFilter` and becomes one predicate over persons,
  evaluated as of the report's `to`; events count when their person is a member. Paths number
  each unit's windowed sequence after (or before) its anchor, collapse repeats, aggregate nodes and
  links, then relabel all but the top `limit` events per step as `"$other"` (in TypeScript,
  shared by every store).
- **Rollup fast path.** `daily_rollups` (written in the insert transaction, decremented by
  `deletePerson`) answer trends when every series is a plain `total` without `where`, there is no
  breakdown, the time zone is UTC and `from` / `to` are UTC midnights. `fromRollups: true` says so.
- **Time zones** (ADR 0014, `capabilities.timeZones`). Trends and retention take an IANA
  `timeZone`; buckets are local days / ISO weeks. Stores never use the database's tz support:
  validation builds `q.grid` (`bucketGrid` in `src/reports/zone.ts`) with the bucket boundaries,
  `at` labels and the zone's offset spans over the range. The reference buckets by the last
  boundary `<=` the timestamp. SQL groups by the **key**
  `bucketExpr(timestamp + CASE WHEN timestamp < until₁ THEN off₀ … ELSE offₙ END)` (shared
  `bucketKeyExpr` / `localExpr`; ClickHouse uses `multiIf`, MongoDB nested `$cond`) and maps keys back with
  `q.grid.indexOfKey`. A retention period is `(returnKey − cohortKey) / P`. A new store only
  has to render that one `CASE`. A store without the capability must leave the flag `false`;
  validation then rejects other zones with `ReportLimitError`.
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
the reference as a key). At most 20 filters, 100 `inArray` values; a text value (each `inArray`
value too) is at most 256 characters (`MAX_FILTER_TEXT`) and has no NUL — LIKE patterns become
regular expressions on MongoDB, and any `events:read` caller (a widget viewer, a cohort
definition, a webhook destination) can send them. Anything else is a `ValidationError`.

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
  serialized in-process, and across processes sharing the file by SQLite's own write lock: every
  transaction starts with `BEGIN IMMEDIATE`, and the store sets `PRAGMA busy_timeout` to
  `busyTimeoutMs` (default 5000) when the connection has none, so a second process waits instead
  of failing with `SQLITE_BUSY`. Use WAL (`PRAGMA journal_mode = WAL`) so readers don't block.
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

## MySQL / MariaDB

```ts
import { drizzle } from "drizzle-orm/mysql2";
import mysql from "mysql2/promise";
import { createMysqlEventStore } from "@xtandard/events/store/mysql";

const pool = mysql.createPool(process.env.MYSQL_URL!);
const store = createMysqlEventStore({ db: drizzle({ client: pool }) });
await store.migrate(); // CREATE TABLE IF NOT EXISTS, indexes inline — idempotent
```

- **Servers.** MySQL 8.0+ or MariaDB 10.6+ (CTEs, window functions and `JSON_TABLE` are required),
  InnoDB with the default `DYNAMIC` row format. Tested on `mysql:8` and `mariadb:11`; `mysql2` is
  an optional peer.
- **Pass a pool.** Transactions take a pooled connection; on a single connection the store
  serializes its own transactions in-process. Identity transactions of one project are serialized
  across processes by a row lock on the project's row in `<prefix>locks` (`migrate()` creates the
  table; `eventsMysqlSchema()` exports it as `locks`). They run at `READ COMMITTED` (what the shared SQL
  assumes, as on Postgres) and are retried when InnoDB picks them as a deadlock victim. With
  statement-based binary logging (`binlog_format=STATEMENT`) InnoDB refuses writes at
  `READ COMMITTED`: use `ROW` or `MIXED` (the defaults).
- **Text.** Every text column is utf8mb4 with a binary collation, so ids, event names and JSON text
  compare by code point and case-sensitively, as on Postgres (MySQL's default `utf8mb4_0900_ai_ci`
  would merge `Acme` and `acme`). Filter comparisons (`eq`, `ne`, `lt`…, `inArray`) and breakdown
  grouping of property text compare the bytes (`CAST(… AS BINARY)`), so `"pro"` and `"pro "` stay
  apart whatever the collation, as in the reference. The default column collation,
  `collation: "utf8mb4_bin"`, is PAD SPACE, so **ids and event names** that differ only by
  trailing spaces collide. For new tables pass a NO PAD one —
  `"utf8mb4_0900_bin"` (MySQL 8.0+) or `"utf8mb4_nopad_bin"` (MariaDB) — to the store and to
  `eventsMysqlSchema(prefix, { collation })`.
- **Lengths.** Ids and names are `varchar(255)` (ingest caps them at 200 characters); the widest
  index, `(project, group_id, person_id)`, is 3060 bytes of the 3072 InnoDB allows. JSON is `json`
  (MySQL's binary JSON; MariaDB's checked `LONGTEXT`), times are `bigint` epoch ms, booleans
  `boolean` (`tinyint(1)`).
- **SQL differences the dialect handles.** `JSON_EXTRACT` / `JSON_UNQUOTE` / `JSON_TYPE` for typed
  reads, `JSON_TABLE(JSON_KEYS(…))` for property keys, `LIKE … ESCAPE '!'` (independent of
  `NO_BACKSLASH_ESCAPES`), `DIV` for bucket arithmetic, `ON DUPLICATE KEY UPDATE` (a no-op update
  where Postgres has `DO NOTHING`, so other errors aren't hidden as `INSERT IGNORE` would), and no
  `RETURNING`: an insert is read back by its event id. Case-insensitive matching uses MySQL's
  `LOWER()` (full Unicode case mapping).
- `eventsMysqlSchema(prefix?, { collation? })` returns the tables as Drizzle `mysql-core` schema.
  MySQL index names are per table, so they are short (`ts_idx`, `person_idx`, …).
- `store.kv()` is the kit's Drizzle KV driver on `<prefix>kv`. **MariaDB:** its writes need a kit
  fix (the driver's collision guard uses `CAST(… AS json)`, which MariaDB lacks); reads work, and
  projects passed as `createEvents({ projects })` never write. Until then use another `storage` on
  MariaDB if you manage projects at runtime.
- **SQL access:** the Postgres queries below work with `JSON_UNQUOTE(JSON_EXTRACT(properties,
'$.plan'))` for `properties->>'plan'`, `bot = 0` for `bot = false`, unquoted `type` /
  `timestamp`, and `SUM(…)` / a join instead of `COUNT(*) FILTER (…)`.

Tests: `test/store-mysql.test.ts` runs the suite on `MYSQL_URL` (the kit CI's `mysql:8` service)
and `MARIADB_URL` (the `stores` workflow's `mariadb:11`). Locally:

```bash
docker run -d --name xtandard-events-mysql-test -e MYSQL_ROOT_PASSWORD=root -p 3306:3306 mysql:8
MYSQL_URL=mysql://root:root@127.0.0.1:3306/mysql bunx vp test run test/store-mysql.test.ts
docker rm -f xtandard-events-mysql-test
```

## TimescaleDB

```ts
import { drizzle } from "drizzle-orm/node-postgres";
import { createTimescaleEventStore } from "@xtandard/events/store/timescale";

const store = createTimescaleEventStore({ db: drizzle(process.env.TIMESCALE_URL!) });
await store.migrate(); // extension, tables, create_hypertable(… if_not_exists) — idempotent
```

The Postgres store (same dialect, same reports) with the events table as a **hypertable** on its
epoch-ms `timestamp`:

- **Chunks.** `create_hypertable(events, 'timestamp', chunk_time_interval => 604800000)` — 7 days
  (`chunkIntervalMs` to change it, at creation only). Time-range reports touch only the chunks in
  range. An integer `now` function (`<prefix>events_now_ms()`, epoch ms) is registered with
  `set_integer_now_func`, so the usual policies work on the integer time column:

  ```sql
  -- keep 400 days of raw events
  SELECT add_retention_policy('xtandard_events_events', drop_after => 400 * 86400000::bigint);
  -- compress chunks older than 30 days
  ALTER TABLE xtandard_events_events SET (timescaledb.compress, timescaledb.compress_segmentby = 'project');
  SELECT add_compression_policy('xtandard_events_events', compress_after => 30 * 86400000::bigint);
  ```

  Dropped chunks leave `daily_rollups` and persons alone: the rollup fast path (plain daily
  totals, `eventNames()`) keeps counting dropped days while the other reports no longer see them.
  They also leave the idempotency keys of the dropped events in `<prefix>message_ids` (a plain
  table, see below), which would grow forever: run `await store.pruneMessageIds()` after the
  policy (a weekly job; `{ project }` for one project). It deletes the keys whose events are gone
  and returns how many; a retry of such a message is stored again.
  Compressed chunks still serve every read; `deletePerson` on compressed chunks needs
  TimescaleDB 2.11+ (DML on compressed data).

- **Idempotency.** A hypertable's unique indexes must include the time column, and a retried
  message can carry another skew-corrected timestamp, so `(project, message_id)` keys live in a
  plain `<prefix>message_ids` table: the insert transaction claims them (`ON CONFLICT DO NOTHING
RETURNING`) and inserts only the claimed events. `deletePerson` and `deleteProject` remove the
  keys with the events. The events key is `(project, timestamp, id)`.
- **Rollups stay a table, not a continuous aggregate.** The trends fast path and `eventNames()`
  promise exact counts at every moment: `daily_rollups` is written in the insert transaction and
  decremented by `deletePerson` in the erase transaction. A continuous aggregate reflects inserts
  and deletes below its watermark only after a refresh, `refresh_continuous_aggregate()` cannot run
  inside a transaction, and refreshing the touched days after every batch would recompute whole
  days across every project. So the flags stay the Postgres ones (`rollups: true`, exact). For
  dashboards that tolerate lag, a continuous aggregate over the hypertable is yours to add:

  ```sql
  CREATE MATERIALIZED VIEW daily_activity WITH (timescaledb.continuous) AS
  SELECT project, time_bucket(86400000, "timestamp") AS day, event, COUNT(*) AS n
  FROM xtandard_events_events WHERE bot = false AND "type" IN ('track', 'page', 'screen')
  GROUP BY project, day, event;
  ```

- **Existing Postgres tables** can't be converted in place: the `store/postgres` events table has a
  primary key and a unique index without the time column. Create the Timescale layout (another
  `tablePrefix`) and copy with `INSERT … SELECT` plus the message ids.
- `eventsTimescaleSchema(prefix?)` returns the layout as Drizzle schema (drizzle-kit does not create
  hypertables: run `create_hypertable` in a custom migration). `store.tables.messageIds` names the
  key table.

Tests: `test/store-timescale.test.ts` runs the suite on PGlite with the same layout but no extension
(so the main CI covers the message-key path) and on `TIMESCALE_URL`
(`timescale/timescaledb:latest-pg16`, the `stores` workflow).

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
  (lightweight `DELETE`, `ReplacingMergeTree(version, is_deleted)`, window functions).
  `clickhouseSchema({ enginePrefix: "Replicated" })` emits `Replicated*` engines for a self-managed
  cluster with default replica macros.
- **Replicas: `consistency`.** The store's dedupe and identity steps read, then insert, over
  separate requests. On one server every read sees every finished insert, so the default
  (`consistency: "eventual"`, nothing extra sent) is right. With **replicas behind a load
  balancer** — ClickHouse Cloud (SharedMergeTree) or a `Replicated*` cluster — a read may land on a
  replica that hasn't got the last insert yet: a split person for one distinct id, a duplicate
  event from a retried batch. Set `consistency: "sequential"` there: every request carries
  `select_sequential_consistency=1`. On Cloud that is all it takes (inserts are already quorum
  writes; it adds some Keeper load per read; the store also disables insert block dedupe so
  repeated rollup deltas aren't dropped). On a self-managed `Replicated*` cluster it only covers
  quorum inserts: add `settings: { insert_quorum: "auto", insert_quorum_parallel: "0" }` (a pending
  quorum insert then refuses a concurrent one into the same table), or pin each process to one
  replica (session stickiness) instead.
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
- **Multi-writer caveat** (`identityLocks: false`, ADR 0015). Two processes writing the same
  project can race: both may insert the same `messageId` (a duplicate event), a link can race a
  merge (an identity pointing at a merged-away person), an erase can race an insert (an event
  left without a person). Run one writer per project (one ingest worker, or route by project), or
  run `reconcilePersons(project)` (`events.maintenance.reconcilePersons`, CLI `maintenance
reconcile`) on a schedule: it follows the `$merged_into` breadcrumb merge tombstones carry to
  re-point dangling identities (or re-creates the person), removes persons without identities
  older than `graceMs` (60 s) and counts events no person maps to. `ensurePerson` re-reads after
  claiming an id and hands its person over when another process won. Reads don't dedupe events.
- **Rollups** are inserted after the events (no transaction): a crash between the two leaves the
  trends fast path behind; `rebuildRollups(project)` (CLI `maintenance rebuild-rollups`) recounts
  and inserts correction rows.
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
- The ClickHouse-SQL builder (`src/store/clickhouse/sql.ts`) is shared with the Tinybird store:
  it renders with bound parameters (ClickHouse) or escaped literals (Tinybird's Query API), and
  both give identical reports (tested live).

### ClickHouse limits

- No `store.kv()`; config goes on another KV storage.
- Single-writer-per-project dedupe (above).
- `FINAL` reads merge the identity tables at query time; on very large identity tables, schedule
  `OPTIMIZE TABLE … FINAL` off-peak.
- Event lists sort by `(timestamp, id)` across the project's rows; the order key favours
  per-event-name reports, not the newest-first timeline.

## MongoDB

```ts
import { MongoClient } from "mongodb";
import { createEvents } from "@xtandard/events";
import { createMongoEventStore } from "@xtandard/events/store/mongodb";

const client = new MongoClient(process.env.MONGO_URL!);
const store = createMongoEventStore({ db: client.db("app") }); // or { client, dbName } / { url, dbName }
await store.migrate(); // createIndexes — idempotent

const events = createEvents({ store, storage: store.kv() }); // config in the same database
```

- **Driver.** The official `mongodb` driver (optional peer, 5.x or 6.x). Pass a `db`, a `client`
  plus `dbName`, or a `url` (the store then creates the client lazily and `store.close()` closes
  it; a borrowed client is never closed).
- **Versions.** MongoDB 6.0+ (`$setWindowFields` range windows, `$getField`, `$top`); CI and local
  tests run `mongo:7`. Standalone servers work: the store needs no replica set.
- **Capabilities.** Rollups, trends, funnels, retention, timelines, `exactUniques`. `sql` is
  `false`: BI tools and agents read the collections through aggregation pipelines instead
  ([MongoDB query access](#mongodb-query-access)).
- `collectionPrefix` (default `xtandard_events_`) names the collections; `store.collections` lists
  them. `store.kv()` is the kit MongoDB KV storage on the same database (`<prefix>kv`).

### MongoDB collections

| Collection (default prefix)     | Indexes                                                                                                                                                                                    | Documents                                                                                                                                      |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `xtandard_events_events`        | unique `(project, messageId)`; `(project, timestamp, id)`, `(project, event, timestamp)`, `(project, distinctId, timestamp)`, `(project, groupId, timestamp)`, `(project, receivedAt, id)` | the `StoredEvent` fields verbatim (camelCase, explicit `null`s); `properties` / `traits` / `context` as BSON documents; times epoch-ms numbers |
| `xtandard_events_identities`    | unique `(project, distinctId)`; `(project, personId)`                                                                                                                                      | `distinctId`, `personId`, `createdAt` — the merge table                                                                                        |
| `xtandard_events_persons`       | unique `(project, id)`; `(project, lastSeen, id)`, `(project, firstSeen)`                                                                                                                  | `id`, `traits`, `identified`, `firstSeen`, `lastSeen`, `createdAt`                                                                             |
| `xtandard_events_groups`        | unique `(project, id)`; `(project, lastSeen, id)`                                                                                                                                          | `id`, `traits`, `firstSeen`, `lastSeen`                                                                                                        |
| `xtandard_events_group_members` | unique `(project, groupId, personId)`; `(project, personId, lastSeen)`                                                                                                                     | `groupId`, `personId`, `firstSeen`, `lastSeen`                                                                                                 |
| `xtandard_events_daily_rollups` | unique `(project, day, event)`                                                                                                                                                             | `count` — non-bot track / page / screen events per UTC day (`$inc` upserts; `day` = epoch ms of midnight)                                      |

Every `_id` is an `ObjectId` the server assigns; the natural keys are the unique indexes.

### MongoDB writes and concurrency

No multi-document transactions (they need a replica set), so every write is a single-document
atomic operation, in an order that keeps the data consistent:

- **Idempotent inserts:** one unordered `insertMany`; duplicate-key errors (E11000 on the unique
  `(project, messageId)` index) are reported per document as duplicates, then the rollups of the
  inserted events are `$inc`ed. A crash between the two leaves rollups behind the events (the
  slow path still answers exactly: add a `where` to bypass the rollups).
- **`ensurePerson`** inserts the person, then claims the distinct id on the unique identities
  index; the loser of a race deletes its unclaimed person. Concurrent first sightings — in one
  process or many — agree on one person.
- **`updatePerson` / `upsertGroup`** are single pipeline updates (`$mergeObjects`, `$min`,
  `$max`), so concurrent trait updates don't lose keys. `mergePersons` and `deletePerson` are a
  few statements each; re-running one after a crash completes it.
- **Several writers** (ADR 0015): `identityLocks` is a lease document per project in
  `<prefix>locks` (`{ _id: project, owner, expiresAt }`, expiry on the server's clock). A writer
  takes it over once lapsed or inserts it; the holder renews it every third of `lockLeaseMs`
  (default 30 s) and deletes it when done; others retry with backoff up to `lockTimeoutMs`
  (default 60 s). It is mutual exclusion, not a transaction (`transactions: false`): a crash
  mid-batch can still leave a stale rollup or a person without identity — `rebuildRollups` and
  `reconcilePersons` repair both. A holder stalled longer than the lease loses it (a warning is
  logged; run the repairs).

### MongoDB query access

The data is plain documents, so a BI tool with a MongoDB connector (or an agent with the shell)
reads it directly. Same rules as the SQL stores: resolve people through `identities`, skip bots,
bucket epoch ms with integer arithmetic.

```js
// Daily unique persons doing anything, March 2026
db.xtandard_events_events.aggregate([
  {
    $match: {
      project: "default",
      bot: false,
      type: { $in: ["track", "page", "screen"] },
      timestamp: { $gte: 1772323200000, $lt: 1775001600000 },
    },
  },
  {
    $lookup: {
      from: "xtandard_events_identities",
      localField: "distinctId",
      foreignField: "distinctId",
      pipeline: [{ $match: { project: "default" } }],
      as: "i",
    },
  },
  {
    $group: {
      _id: {
        day: { $subtract: ["$timestamp", { $mod: ["$timestamp", 86400000] }] },
        person: { $ifNull: [{ $first: "$i.personId" }, "$distinctId"] },
      },
    },
  },
  { $group: { _id: "$_id.day", persons: { $sum: 1 } } },
  { $sort: { _id: 1 } },
]);

// Sign-ups by plan
db.xtandard_events_events.aggregate([
  { $match: { project: "default", event: "Signed Up", bot: false } },
  { $group: { _id: { $ifNull: ["$properties.plan", "(none)"] }, n: { $sum: 1 } } },
  { $sort: { n: -1 } },
]);

// Event volume per day from the rollups (cheap at any size)
db.xtandard_events_daily_rollups.find({ project: "default", count: { $gt: 0 } }).sort({ day: 1 });
```

### How the MongoDB reports run

- Filters render the `@xtandard/lib/filters` AST to an `$expr` with SQL three-valued logic over
  typed reads (`src/store/mongo/expr.ts`), so `ne`, `notInArray`, `notIlike` and `not` never match
  a missing value, and a text filter never sees a number — exactly like the reference.
  `@xtandard/lib/filters/mongo` is not used: its query-language output is two-valued (`$ne` and
  `$nin` match missing fields) and untyped. Values always go through `$literal`.
- Trends: `$group` by bucket (`t − t mod 86400000`, ISO weeks by day index), breakdown value and,
  for uniques, unit — distinct ids are resolved once each with a `$lookup` on `identities`, then
  deduplicated by person. The rollup fast path reads `daily_rollups`.
- Funnels reproduce the reference chain rule: first-step candidates and later-step events in one
  stream (`$unionWith`), and per step one `$setWindowFields` range window
  (`[key + 1, ∞)` per unit) giving each chain the earliest strictly later step event; `$top` picks
  each unit's deepest, earliest chain. Persons are resolved once per distinct id (a mapping row
  per id, joined back by a window).
- Retention: per person and bucket the latest return time, unioned with the entry rows (person
  `firstSeen`, or the first `startEvent`), grouped per person and counted in a `$facet`.
- Breakdown values print numbers exactly as `JSON.stringify` does (`$toString` uses exponents
  sooner; the store rewrites them).
- Unordered funnels: one `$setWindowFields` with a `[0, "unbounded"]` range window per step, the
  completed times sorted with `$sortArray`, `$top` for each unit's deepest anchor.
- Cohorts (ADR 0016): a pipeline can't hold a correlated subquery, so the member ids are computed
  first — each `did` / `didNot` an aggregation over events joined to `identities`, each `traits` a
  `find` on `persons`, `and` / `or` as set algebra in TypeScript — then reports filter distinct
  ids with `$in`.
- Paths: `$setWindowFields` finds each unit's anchor (`$min` of `{ t, id }`), numbers the
  sequence with `$documentNumber` and reads neighbours with `$shift`, sorted by an embedded
  `{ t, id }` document (one sort key); nodes and links come out of one `$facet`.

### MongoDB limits

- Range windows need integer-ms timestamps (the ingest pipeline only writes integers).
- A `$lookup` per distinct id is the cost of person resolution; on a 50k-event workload every
  report runs well under a second on `mongo:7` (funnel ~0.6 s, trends ~0.7 s, retention ~0.5 s).
- Collations: the store relies on the default binary (simple) collation; don't give its
  collections a case-insensitive default collation.
- A cohort filter's member list travels inside the report command, so it is bounded by MongoDB's
  16 MB command size: roughly 400 000 members per cohort-filtered report. Bigger cohorts belong
  on a SQL store.

## Companion identity

Tinybird and Analytics Engine are built for appending and scanning events, not for the small,
mutable, read-your-writes tables identity needs (the merge table, persons, accounts). Stores with
`capabilities.identity: "companion"` take a `companion: EventStore` (any store with native
identity: memory for a test, SQLite on D1, Postgres) and split the work
(`src/store/companion.ts`, `createCompanionEventStore(backend, { companion })` if you write one):

- **The companion** answers every identity primitive (`resolve`, `ensurePerson`, `linkIdentity`,
  `mergePersons`, persons and groups lists) and lends its `withProjectLock` (so a Postgres or
  SQLite companion makes `identityLocks: true`; `transactions` is always `false`: the events live
  elsewhere). `deletePerson` / `deleteProject` delete the backend's events first, then the
  companion's rows.
- **The backend** keeps events and runs reports. A report first reads the distinct ids it touches
  (`SELECT DISTINCT distinct_id` with the report's filters), resolves them through the companion
  (`resolve`, one call per id — batch-friendly companions make this cheap), then runs with the
  map. A person counts as the smallest of its distinct ids, so only **aliases** (the other ids of
  multi-id persons) travel with the query: on Tinybird they are inlined as a literal array joined
  to the events; on Analytics Engine they map rows in TypeScript.
- **The cost is bounded**: at most `maxDistinctIds` (default 10 000) ids per report, else a
  `ReportLimitError` (HTTP 413) asking for a narrower range or filter. Totals need no ids at all;
  retention's default cohort also loads the persons' `firstSeen` (`getPerson`, 16 at a time).
- A person filter on `events()` / `exportEvents()` becomes the person's distinct ids
  (`getPerson`), pushed to the backend as `distinct_id IN (…)`.

## Tinybird

```ts
import { createTinybirdEventStore, tinybirdDatasource } from "@xtandard/events/store/tinybird";
import { createPostgresEventStore } from "@xtandard/events/store/postgres";

// once: write the data source file into your Tinybird project and `tb deploy`
await Bun.write("datasources/xtandard_events.datasource", tinybirdDatasource());

const store = createTinybirdEventStore({
  token: process.env.TINYBIRD_TOKEN!, // can append to, read and delete from the data source
  host: "https://api.us-east.aws.tinybird.co", // your region; default https://api.tinybird.co
  datasource: "xtandard_events", // default
  companion: createPostgresEventStore({ db }),
});
await store.migrate(); // checks the data source exists (Classic workspaces: creates it)
```

- **Setup.** Tinybird Forward workspaces (and `tinybird-local`) create data sources only through
  deployments: `tinybirdDatasource({ ttl? })` returns the `.datasource` file (the ClickHouse store's
  events columns, `MergeTree`, sorting key `project, event, timestamp, id`); add it to your project
  and `tb deploy`. `migrate()` then only checks it exists, and says so when it doesn't. On Classic
  workspaces `migrate()` creates it through the Data Sources API.
- **No driver.** `fetch` only (pass `fetch` to inject one). `store.client` is the HTTP client:
  `sql(statement)` (the Query API), `append`, `deleteWhere`.
- **Capabilities.** trends, funnels (ordered and unordered), retention, paths, timelines,
  `exactUniques`, time zones; no rollups (Tinybird scans are the fast path), no Parquet, no
  cohort filters (membership reads person traits and events together, and they live in two
  stores). Full conformance on `tinybirdco/tinybird-local`.
- **Writes.** The Events API, NDJSON in 8 MB chunks, with `wait=true` (default): the call returns
  once rows are readable, which dedupe and read-your-writes need. Quarantined rows are an error
  (look at `<datasource>_quarantine`).
- **Dedupe by `message_id`**: a read-before-insert per batch (`has([…], message_id)`, 1 000 ids per
  query), serialized per project inside one process — the ClickHouse store's approach. Two
  processes ingesting one project at once can both insert a retried message; route a project to
  one ingest worker, or keep that risk (reports count the duplicate).
- **Deletes.** GDPR erase and `deleteProject` run the Data Source delete API (a job, polled until
  done) with `project = … AND has([…ids], distinct_id)`.
- **Reads.** Reports are the ClickHouse store's SQL (`chTrends` / `chFunnel` / `chRetention` /
  `chPaths`), with
  values inlined as escaped literals (the Query API has no bound parameters) and the identity map
  as `arrayJoin(CAST([…], 'Array(Tuple(String, Nullable(String)))'))`. Query size grows about 40
  bytes per alias (≈ 400 KB at the 10 000-id default, under `tinybird-local`'s 768 KB
  `max_query_size`); lower `maxDistinctIds` if your workspace's limit is smaller.

### Tinybird SQL access

The data source is ClickHouse: query it in a Tinybird pipe or `store.client.sql(…)` exactly like
the [ClickHouse events table](#clickhouse-sql-access), minus the `identities` join (identities are
in the companion). Counting persons needs the companion's map; counting events or distinct ids
doesn't:

```sql
SELECT intDiv(timestamp, 86400000) * 86400000 AS day_ms, count() AS events, uniqExact(distinct_id) AS ids
FROM xtandard_events
WHERE project = 'default' AND bot = 0 AND type IN ('track', 'page', 'screen')
GROUP BY day_ms ORDER BY day_ms
```

### Tinybird limits

- Person-level reports resolve at most `maxDistinctIds` distinct ids (above).
- Deletes are asynchronous jobs on Tinybird's side; the store waits for each one.
- `wait: false` makes writes faster but dedupe and read-your-writes best effort.

## Workers Analytics Engine

```ts
// wrangler.jsonc: "analytics_engine_datasets": [{ "binding": "EVENTS", "dataset": "xtandard_events" }]
import { createAnalyticsEngineEventStore } from "@xtandard/events/store/analytics-engine";
import { createSqliteEventStore } from "@xtandard/events/store/sqlite";

const store = createAnalyticsEngineEventStore({
  dataset: env.EVENTS, // writes (inside a Worker)
  datasetName: "xtandard_events",
  accountId: env.CF_ACCOUNT_ID, // reads: the SQL API
  apiToken: env.CF_ANALYTICS_TOKEN, // a token with Account Analytics: Read
  companion: createSqliteEventStore({ db: drizzle(env.DB) }), // D1 keeps identities
});
```

Analytics Engine is cheap, unbounded ingest with **sampling** and a deliberately small SQL. The store
is honest about it (`capabilities`):

| Capability              | Value   | Why                                                                                   |
| ----------------------- | ------- | ------------------------------------------------------------------------------------- |
| `trends`                | ✓       | totals and sums weight each row by `_sample_interval`                                 |
| `timelines`, `events()` | ✓       | rows newest first; at volume, sampled-out rows are missing                            |
| `funnels`, `retention`  | —       | sampling drops a person's steps and returns: the numbers would be wrong, not rough    |
| ADR 0016 flags          | —       | unordered funnels, paths and cohorts need whole sequences / persons: off              |
| `exactUniques`          | `false` | uniques count the units of the rows that survived sampling                            |
| `sampled`               | `true`  | the UI marks numbers as estimates                                                     |
| `dedupe`                | `false` | append-only: duplicates within one batch are dropped, a retried batch is not          |
| `deletes`               | `false` | no delete API: `deletePerson` throws `UnsupportedError`; data ages out (three months) |
| `rollups`, `parquet`    | —       | `sql` stays `true`: `store.sql(…)` runs your own statements                           |

**Data point layout.** `index1` = project (the sampling key; at most 96 bytes). Blobs: 1 id,
2 message id, 3 type, 4 event, 5 distinct id, 6 user id, 7 anonymous id, 8 group id, 9 ip,
10 country, 11 region, 12 city, 13 `properties` JSON, 14 `traits` JSON, 15 `context` JSON. Doubles:
1 timestamp, 2 received at, 3 sent at (0 when null), 4 bot (0/1), 5 a null mask (`NULL_BITS`: which
nullable blobs were `null` rather than `""`). Blobs share Analytics Engine's 16 KB per point: an
event over it is written with `context` emptied, and refused (an error) if still too large.
`toDataPoint` / `fromRow` are exported.

**Reads.** Analytics Engine SQL has one table, no joins, no JSON functions, no window functions,
so:

- Plain trend series (no `where`, no breakdown, `total` / `uniques`) aggregate in SQL:
  `SUM(_sample_interval)` (or distinct ids) per local day — the report zone's offset picked per row
  with `if(double1 < transition, offset, …)` — folded into the report's buckets; uniques map ids to
  persons through the companion. A zone costs no more rows than UTC (days × units).
- Anything that reads JSON (a `where`, a breakdown, a `sum`) fetches the matching rows and runs the
  reference implementation over them, each row counted `_sample_interval` times — at most
  `maxRows` (default 100 000) rows standing for at most `10 × maxRows` sampled events, else
  `ReportLimitError`.
- `events()` / timelines / export page by `(timestamp, id)` in SQL; JSON filters run on the rows
  (scanning at most `maxRows` per call).

**Literals.** The SQL API has no bound parameters, so every value (project, event names, group
and distinct ids, cursor ids) is inlined as a string literal by `aeString`. Analytics Engine's
parser is Cloudflare's own: ClickHouse-like, but its documentation says to escape a quote the
standard SQL way. The store doesn't depend on which reading is right: it **doubles quotes**
(`'` → `''`, never `\'`) and **escapes backslashes** (`\` → `\\`). Under ClickHouse rules that
decodes to the value exactly; under standard rules a backslash is a plain character, so a value
containing one would be compared with its backslashes doubled (no match), but in neither reading
can a quote end the literal early (`' OR 1=1 --` stays a string). Values with control characters
(NUL, newlines, tabs, ESC, DEL) have no escape both readings share and are refused with a
`ValidationError` before any request.

**Live use.** Writes happen in a Worker (the binding); reads go to
`https://api.cloudflare.com/client/v4/accounts/<accountId>/analytics_engine/sql` and work from
anywhere (the same Worker, a Node server, the CLI). Data points become queryable after a few
seconds, so a write is not readable at once. `store.sql(statement)` runs your own SQL:

```sql
SELECT floor(double1 / 86400000) * 86400000 AS day_ms, SUM(_sample_interval) AS events
FROM xtandard_events
WHERE index1 = 'default' AND double4 = 0
GROUP BY day_ms ORDER BY day_ms
```

**Tests.** No local Analytics Engine exists: `test/store-analytics-engine.test.ts` runs the
conformance suite on a fake SQL API that executes the store's statements on ClickHouse (the same
SQL dialect) against a table shaped like a dataset (`index1`, `blob1..20`, `double1..20`,
`_sample_interval`), plus unit tests of the generated SQL.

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

The TimescaleDB layout keys events by `(project, timestamp, id)` (a hypertable) and adds
`xtandard_events_message_ids` `(project, message_id)`; MySQL uses the same tables and columns with
per-table index names.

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
   bun:sqlite (`test/store-sqlite.bun.test.ts`), libsql (`test/store-libsql.test.ts`), DuckDB
   (`test/store-duckdb.test.ts`, `test/store-duckdb.bun.test.ts`), MySQL / MariaDB
   (`test/store-mysql.test.ts`, live), TimescaleDB (`test/store-timescale.test.ts`) and MongoDB
   (`test/store-mongodb.test.ts`, live; `src/store/mongodb.ts` is a separate implementation in
   aggregation pipelines).
   Dialect-specific SQL lives in the dialect (`src/store/sql/dialect-mysql.ts` for MySQL), not in
   the report SQL.

## Engine differences worth knowing

- **Case folding.** `ilike` / `contains` and person / group search fold Unicode case on Postgres and
  DuckDB, and ASCII only on SQLite; `like` is case-sensitive on Postgres and ASCII-insensitive on SQLite. The
  memory store follows Postgres.
- **Floats.** `sum` and averages can differ in the last bits between engines (summation order).
- **Large or exotic numbers** in breakdowns (`1e21`) print as each engine's JSON text.
- **MySQL / MariaDB** compare text by code point through a binary collation (ids and names PAD
  SPACE by default, see above; filter values and breakdowns byte-wise, trailing spaces
  significant) and fold case with `LOWER()` for `ilike` and search, like Postgres.
- **Concurrency.** `ensurePerson` is insert-if-absent on the identities key, so concurrent first
  sightings agree on one person. On stores with `identityLocks` the engine serializes a project's
  identity work across processes (ADR 0015); on ClickHouse trait updates are read-modify-write and
  the last writer wins (ADR 0004).

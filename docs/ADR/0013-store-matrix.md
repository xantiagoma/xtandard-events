# ADR 0013 — The 0.2+ event-store matrix

**Status:** Accepted (extends ADR 0003; the owner asked for every store that is realistic)

## Context

0.1 shipped memory, Drizzle Postgres and Drizzle SQLite/libsql behind the `EventStore` port, each
passing the conformance suite with hand-computed fixtures. The owner wants every realistic store.
A store only counts when it runs the **same** suite in CI (or locally with a documented service)
and its capability flags are honest.

## Decision

| Store                            | Shape                                                                                                                                                                           | How it is tested                                                                                                                                                      | Capabilities                                                                                                                  | Ships                                      |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| **Drizzle MySQL 8 / MariaDB 11** | the shared Drizzle SQL layer, a MySQL dialect (CTEs + window functions, `INSERT IGNORE`, `JSON_EXTRACT`)                                                                        | kit CI `mysql:8` service (`MYSQL_URL`); MariaDB via Docker locally + an `extra` CI job                                                                                | full                                                                                                                          | 0.2                                        |
| **Postgres + TimescaleDB**       | `store/timescale`: the Postgres store on a hypertable; `daily_rollups` stays a table (see Amendment)                                                                            | `timescale/timescaledb` Docker (`TIMESCALE_URL`), CI job                                                                                                              | full                                                                                                                          | 0.2                                        |
| **DuckDB**                       | in-process `@duckdb/node-api`; SQL built with Drizzle's `sql` (Postgres dialect) and executed natively; Parquet export/read; S3/R2 via `httpfs`                                 | in-process, always                                                                                                                                                    | full + `parquet`                                                                                                              | 0.2                                        |
| **ClickHouse**                   | `fetch` (HTTP interface, `JSONEachRow`), `ReplacingMergeTree` dedupe by `message_id`, `windowFunnel`, `uniqExact`; identity tables as `ReplacingMergeTree` joined at query time | kit CI `clickhouse-image` (`CLICKHOUSE_URL`)                                                                                                                          | full (`exactUniques` when `uniqExact`), eventual dedupe documented                                                            | 0.2                                        |
| **MongoDB**                      | aggregation pipelines (`$setWindowFields`, `$lookup` into identities); unique index on `(project, messageId)`                                                                   | kit CI `mongo:7` (`MONGO_URL`)                                                                                                                                        | full: the funnel fixtures pass with `$setWindowFields` (see Amendment)                                                        | 0.2                                        |
| **Tinybird**                     | Events API for writes, Pipes/SQL API for reads (ClickHouse SQL, shared with the ClickHouse store's builder); identity in a companion store                                      | `tinybird-local` Docker image                                                                                                                                         | write-optimized: `identity` delegated (a `companion` EventStore for persons/identities), reports via SQL                      | 0.3                                        |
| **Cloudflare Analytics Engine**  | `writeDataPoint` + the SQL API; sampled                                                                                                                                         | a fake SQL API in tests (no local SQL API exists); live only with a Cloudflare account                                                                                | partial: `exactUniques: false`, no funnels/retention (no window functions), trends + event lists only, identity via companion | 0.3                                        |
| BigQuery                         | —                                                                                                                                                                               | `goccy/bigquery-emulator` implements ZetaSQL on SQLite; window-function and JSON coverage is incomplete, so the fixtures cannot be trusted to mean BigQuery semantics | —                                                                                                                             | skipped (revisit with a real test project) |
| Snowflake                        | —                                                                                                                                                                               | no emulator; every test costs warehouse credits                                                                                                                       | —                                                                                                                             | skipped                                    |

Companion pattern: write-optimized stores (Tinybird, Analytics Engine) take `companion: EventStore`
(any full store, e.g. Postgres) for persons, identities and groups; the conformance suite runs their
reports with the companion attached. A new capability flag `identity: "native" | "companion"` says
which.

New flags: `parquet` (export/import Parquet), `identity`, `timeZones` (ADR 0014), `sampled`.

## Consequences

- Seven new stores; two skipped with reasons. Each store has docs (STORE.md section), an example and
  a CI job (Docker services through the kit's reusable CI where it has them, `extra` jobs otherwise).
- The shared SQL layer grows dialects (MySQL, DuckDB) without forking the report SQL; ClickHouse,
  Tinybird and Analytics Engine share a ClickHouse-SQL builder.

## Amendment (0.2, TimescaleDB)

- **Its own subpath.** `@xtandard/events/store/timescale` (`createTimescaleEventStore`), not an
  option on `store/postgres`: the layout differs. The hypertable's unique indexes must include
  the time column, so events are keyed `(project, timestamp, id)`. The `(project, message_id)`
  idempotency keys live in a plain `<prefix>message_ids` table, claimed in the insert
  transaction. The Drizzle schema is `eventsTimescaleSchema()`. Existing `store/postgres` tables
  can't become a hypertable in place.
- **Rollups stay the `daily_rollups` table, not a continuous aggregate.** The trends fast path and
  `eventNames()` promise exact counts at every moment. A continuous aggregate isn't exact until
  refreshed: inserts and deletes below its watermark are missing until then, and
  `refresh_continuous_aggregate()` can't run inside the insert or `deletePerson` transaction.
  Refreshing the touched days after every batch would recompute whole days across every project.
  The table is written in the insert transaction and decremented by `deletePerson`, so the flags
  are the Postgres ones (`rollups: true`, exact). `docs/STORE.md` documents a continuous aggregate
  for dashboards that can tolerate lag.

## Amendment (0.2, MongoDB)

- **Full capabilities, funnels included.** The hand-computed funnel fixtures pass: the chain rule
  runs as one `$setWindowFields` range window per step (`[key + 1, ∞)` over each unit's rows, so
  "strictly later" is exact on integer-ms timestamps) and `$top` picks each unit's chain. Needs
  MongoDB 6.0+; CI runs `mongo:7` through the kit's reusable workflow (`MONGO_URL`).
- **Filters are rendered by the store, not by `@xtandard/lib/filters/mongo`.** That renderer
  emits two-valued query language (`$ne` / `$nin` / `$nor` match missing fields; `contains` is a
  regex on any type), while the reports read JSON by type with SQL three-valued logic. The store
  renders the same compiled AST to an `$expr` that tracks TRUE / FALSE / UNKNOWN
  (`src/store/mongo/expr.ts`). A typed, three-valued mode in the lib would let both share it.
- **No transactions.** They need a replica set; every write is a single-document atomic operation
  ordered so a crash leaves at worst a stale rollup count (see `docs/STORE.md`).
- **`sql: false`.** The data is reachable for BI / agents through aggregation pipelines, not SQL;
  `docs/STORE.md` documents the pipelines.

## Amendment (0.3, Tinybird and Analytics Engine)

- **Companion identity is a wrapper.** `createCompanionEventStore(backend, { companion })`
  (`src/store/companion.ts`) delegates every identity primitive, persons / groups lists and
  `withProjectLock` to the companion; the backend keeps events and runs reports. A report reads the
  distinct ids it touches, resolves them through the companion (bounded by `maxDistinctIds`,
  default 10 000, else `ReportLimitError`) and counts a person as its smallest distinct id, so only
  aliases travel with the query. The conformance suite runs the wrapper with memory and Postgres
  companions (`test/store-companion.test.ts`) and both stores with a memory companion.
- **Two new capability flags, default `true`.** `dedupe: false` means `insertEvents` drops only
  duplicates within one batch (append-only backends); `deletes: false` means `deletePerson` throws
  `UnsupportedError` and `deleteProject` clears only the companion. The conformance suite skips by
  flag (also `trends`, `funnels`, `retention`, `timelines`), and checks that a store without
  funnels / retention throws `UnsupportedError`.
- **Tinybird Forward creates data sources only through deployments.** `migrate()` can't deploy (a
  deployment replaces the whole project), so it checks the data source exists, creates it on
  Classic workspaces, and otherwise points at `tinybirdDatasource()` + `tb deploy`. Dedupe is the
  ClickHouse store's read-before-insert, so writes use `wait=true`. The Query API resolves a CTE
  named in a later `UNION ALL` branch as a data source: the shared retention SQL wraps its union in
  a subquery (same result on ClickHouse).
- **Analytics Engine reports run partly in TypeScript.** Its SQL has no JSON functions, joins or
  window functions. Plain trends aggregate `SUM(_sample_interval)` in SQL; everything reading JSON
  fetches rows (at most `maxRows`, default 100 000) and runs the reference, weighting each row by
  `_sample_interval`. Funnels and retention stay off: sampling drops steps of single persons, so
  the numbers would be wrong rather than approximate. No local SQL API exists, so CI runs the
  conformance suite on a fake that executes the store's SQL on ClickHouse.

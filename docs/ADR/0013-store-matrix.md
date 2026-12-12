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
| **Postgres + TimescaleDB**       | the Postgres store on a hypertable; continuous aggregates replace `daily_rollups`                                                                                               | `timescale/timescaledb` Docker (`TIMESCALE_URL`), CI job                                                                                                              | full                                                                                                                          | 0.2                                        |
| **DuckDB**                       | in-process `@duckdb/node-api`; SQL built with Drizzle's `sql` (Postgres dialect) and executed natively; Parquet export/read; S3/R2 via `httpfs`                                 | in-process, always                                                                                                                                                    | full + `parquet`                                                                                                              | 0.2                                        |
| **ClickHouse**                   | `fetch` (HTTP interface, `JSONEachRow`), `ReplacingMergeTree` dedupe by `message_id`, `windowFunnel`, `uniqExact`; identity tables as `ReplacingMergeTree` joined at query time | kit CI `clickhouse-image` (`CLICKHOUSE_URL`)                                                                                                                          | full (`exactUniques` when `uniqExact`), eventual dedupe documented                                                            | 0.2                                        |
| **MongoDB**                      | aggregation pipelines (`$setWindowFields`, `$lookup` into identities); unique index on `(project, messageId)`                                                                   | kit CI `mongo:7` (`MONGO_URL`)                                                                                                                                        | trends, timelines, retention; funnels via `$setWindowFields` if the fixtures pass, else `funnels: false`                      | 0.2                                        |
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

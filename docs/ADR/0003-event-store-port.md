# ADR 0003 — The event-store port

**Status:** Accepted (★ adapts `@xtandard/links` ADR 0006, the `AnalyticsSink` port)

## Context

Reports need SQL-shaped storage (ADR 0002). The host app already runs Postgres or SQLite; at volume,
an in-process DuckDB or a ClickHouse cluster is better. The code that computes funnels must not care
which, and every engine must give the same numbers.

## Decision

1. **A port, `EventStore`** (`src/store/contract.ts`), with writes (`insertEvents`, idempotent by
   `(project, messageId)`), identity primitives (`resolve`, `ensurePerson`, `linkIdentity`,
   `mergePersons`, `updatePerson`, groups), reads (`events`, `trends`, `funnel`, `retention`,
   `eventNames`, `propertyKeys`), data rights (`deletePerson`, `exportEvents`) and `migrate()`.
   The engine owns the _rules_ (who merges into whom, ADR 0004); stores own the _mechanics_.
2. **Capability flags** (`capabilities`): `rollups`, `trends`, `funnels`, `retention`, `timelines`,
   `exactUniques`, `sql`, `maxFunnelSteps`, `maxRangeDays`. The API and UI adapt (a store without
   `funnels` hides the funnel view; the API answers `501`).
3. **The memory store is the specification.** `src/reports/reference.ts` computes every report from
   a plain array; `store/memory` is that, plus the identity tables. SQL stores must reproduce it.
4. **Conformance suite** at `@xtandard/events/testing`:
   `runEventStoreConformance({ describe, test, expect }, makeStore, options)` (the kit's injected
   test API, so vitest and `bun:test` both run it). It covers idempotent inserts, identity
   primitives, keyset paging, GDPR delete / export, rollup consistency (`trends` with and without
   the fast path agree), and the **report fixtures**: a hand-written event set (`test/fixtures`,
   exported as `reportFixtures`) with hand-computed expected trends, funnels and retention, so a
   store can't pass by agreeing with a buggy reference.
5. **0.1 stores:** `store/memory`, `store/postgres` (Drizzle `pg-core`; node-postgres, postgres.js,
   PGlite, Bun SQL — anything Drizzle wraps), `store/sqlite` (Drizzle `sqlite-core`; `bun:sqlite`,
   better-sqlite3, libsql/Turso — sync and async drivers alike). Tables are exported as Drizzle
   schema (`eventsSchema(...)`) so hosts can put them in their own migrations, and `migrate()`
   creates them when missing. Timestamps are epoch-ms integers so day/week bucketing is the same
   integer arithmetic on both engines.
6. **0.2 stores:** `store/duckdb` (in-process, `@duckdb/node-api`, Parquet export) and
   `store/clickhouse` (`fetch`-based, like links' sink), behind the same flags; they run the same
   suite (ClickHouse via the kit CI's `clickhouse-image`).

## Consequences

- Day one: zero extra infrastructure. At volume: swap the store, keep config.
- Adding a report means: reference implementation, fixtures with hand-computed numbers, then SQL.

# WORKLOG — `@xtandard/events`

## 2026-12-11

- Kickoff. Read MISSION, the lead rules and the research (`docs/research/landscape.md`, copied).
- drizzle-cube re-check (v0.17.2, commits to 2026-12-11): no events / identity / ingest module
  added since the research → the gap is unchanged; BUILD stands. Reported to t1r.
- Design: PLAN.md + ADRs 0001–0012. Scaffold on permissions' tooling; `src/schema.ts` and the
  `EventStore` port (`src/store/contract.ts`).
- t1r: design OK. Kit proposal approved: bot UA / client IP / IP hashing stay in `src/ingest/` for
  0.1 with links-compatible signatures; after the 0.1 release, file the kit PR
  (`server/request-meta`) and switch events + links in follow-ups, then tell t1r.
- Workers: `events-store` (t123), `events-engine` (t124), `events-ui` (t125).
- Merged `feat/engine` (engine, identity with a shared-device refinement, ingest pipeline, 10 KV
  wrappers, projects/keys, catalog, hooks) and `feat/store` (conformance suite with 16
  hand-computed report fixtures; Drizzle Postgres + SQLite/libsql stores; perf 50k events on
  SQLite: funnel ~170 ms). Gate on main: 531 vitest + 96 bun tests green.
- Brand: the X as a trend line with a data point (`docs/assets/`, `docs/BRAND.md`).
- Workers now: `events-ui` (t125), `events-server` (t126), `events-docs` (t127).
- `feat/server` (events-server): Segment ingest routes (batch/import/b, six calls + short routes,
  settings, gzip, 413, CORS `*`), query + admin API on the kit router with OpenAPI, viewer tokens
  (`evt_`, group force-scoping), auth/authorization entries (roles viewer/analyst/admin), adapters
  (bun, hono, express, next, elysia 1/2), CLI (`serve`, `import` Segment/Jitsu, `export`,
  `projects`, `keys`, `migrate`), standalone Docker app, real analytics-node + analytics-next e2e,
  e2e server on the real handler with `scripts/seed-demo.ts`, docs (HTTP_API, ADAPTERS,
  AUTHORIZATION, CLI, DEPLOYMENT, INGEST/WIDGET server halves).
- Merged `feat/ui` (SPA, SVG charts, viewer mode, `/react`, `/react/embed`, 28 screenshots) and
  `feat/server` (Segment ingest, API, viewer tokens, adapters, CLI, Docker, real analytics-node +
  analytics-next e2e). Fixed the flaky batched-timer engine test. Gate: 615 vitest, 101 bun,
  23 playwright, build green.
- t1r: kit gap (socket IP not passed to the handler by kit `startServer`/adapters) approved as a
  post-0.1 kit PR alongside `server/request-meta`; for 0.1, `TRUST_PROXY` is documented (CLI,
  DEPLOYMENT, standalone README).
- Workers: `events-docs` (t127), `events-review` (t128, read-only).
- PR #1 (docs, site, examples, bridges, CI/pages/release) and PR #2 (pre-release review fixes:
  1 critical, 4 important, 10 minor; each with a regression test) merged with CI green, including
  live Postgres conformance and browser e2e. Site live at https://me.xantiagoma.com/xtandard-events/.
- Release prep: build, publint and `npm pack --dry-run` clean (359 files, 4.4 MB); every example
  demo exits 0. `chore(release): v0.1.0` (version + CHANGELOG), untagged — the first publish is by
  hand (t1r, 2FA), then the tag runs `release.yml`.

## 2026-12-11 (after 0.1.0)

- t1r: 0.1.0 is on npm, GitHub Release out, ecosystem rows merged in 14 repos. Follow-ups: kit
  `server/request-meta` + socket-IP forwarding (worker `events-kit`, t12f; the kit lead t12c
  confirmed no file overlap), then switch events and open the links PR (agent t3k).
- Known gap closed: the Next example runs under real `next dev` (Next 16.5.1, Turbopack): ingest
  `POST /events/v1/batch` → 200, `/api/checkout` in-process track, panel and `/config` 200.

## 2026-12-11 — store/mongodb (worker events-mongo)

- `store/mongodb` on the `mongodb` driver (MongoDB 6.0+, tested on `mongo:7`): every report an
  aggregation pipeline; funnels via one `$setWindowFields` range window per step; filters to
  `$expr` with SQL three-valued logic (not `@xtandard/lib/filters/mongo`, two-valued — ADR 0013
  amendment); breakdown numbers rewritten to `JSON.stringify` text. Full conformance plus a seeded
  differential test against the memory store. Persons resolve once per distinct id (a per-row
  `$lookup` costs ~30 µs on Mongo 7); 50k-event perf workload: funnel ~0.6 s, trends ~0.7 s,
  retention ~0.5 s. `store.kv()` = the kit Mongo KV on the same db.

## 2026-12-11 — store/duckdb (worker events-duckdb)

- `store/duckdb` on `@duckdb/node-api` (Node and Bun; conformance green on DuckDB 2.0.1 and 1.4.5
  LTS): the shared SQL layer gains a `duckdb` engine (DDL branch) and a DuckDB JSON dialect; SQL is
  rendered by Drizzle's Postgres dialect and bound natively. Parquet export / import on the port
  (optional methods, gated conformance cases), the engine (`exportParquet` / `importParquet`) and
  the CLI (`--store duckdb:<file>`, `export --format parquet` for any store, `import --format
parquet`). No `kv()` on DuckDB (no kit DuckDB KV driver): the CLI keeps config in the file driver.
- Kit 0.1.3 (`server/request-meta`, socket IP as `info.ip`) and 0.1.4 (MariaDB Drizzle KV, truncateIp
  fail-closed) released from CI by `events-kit`. Events 0.1.1 switched to request-meta (byte-identical
  IP hashes pinned). Links PR #25 (request-meta) merged by t3k.
- 0.2.0 released from CI: MySQL/MariaDB, TimescaleDB, DuckDB (+ Parquet), ClickHouse stores — full
  conformance on each, live in CI. ADR 0013 (store matrix) + Timescale amendment.
- In progress: MongoDB store (t12m), time zones (t12n, ADR 0014).

## 2026-12-11 — time-zone buckets (worker events-tz, ADR 0014)

- Trends and retention bucket by local days / ISO weeks of an IANA zone: the query's `timeZone`,
  else `Project.timezone` (now any IANA name, default UTC; editable in the panel).
  `src/reports/zone.ts` builds the grid from `Intl` (boundaries, `at` labels with offsets, offset
  spans); the reference uses the boundaries, SQL stores group by `bucketExpr(t + CASE offset)` — no tz
  database anywhere. Rollups answer UTC grids only. `capabilities.timeZones: true` on memory,
  Postgres, SQLite/libsql, DuckDB, MySQL, Timescale, ClickHouse, MongoDB.
- Hand-computed `zoneFixtures` (New York spring/fall DST days and weeks, Kolkata +05:30, retention
  day + week) in the conformance suite; a property test checks key == boundary bucket for every
  `Intl` zone.

## 2026-12-11 — multi-writer identity (worker events-mw, ADR 0015)

- `capabilities.identityLocks` / `transactions` + optional `withProjectLock(project, fn(view))`:
  Postgres / Timescale advisory xact lock, MySQL / MariaDB lock row (`<prefix>locks`), SQLite
  `BEGIN IMMEDIATE` + busy timeout, MongoDB lease document. The engine runs identity + insert,
  erases, project deletes and maintenance in it (in-process mutex kept as the fast path);
  after-merge hooks fire after commit.
- ClickHouse / MongoDB: `reconcilePersons` (dangling identities via `$merged_into` breadcrumbs or a
  re-created person, empty persons, unresolved-event count) and `rebuildRollups`;
  `events.maintenance.*`, CLI `maintenance rebuild-rollups|reconcile`.
- Parallel-writer harness: 4 Bun processes per run, determined + chaos scenarios; green on SQLite,
  Postgres, Timescale, MySQL, MariaDB, MongoDB. With locks off the same workload breaks invariants.
- 0.3.0 (MongoDB store, time-zone buckets ADR 0014, CLI store specs) and 0.4.0 (multi-writer
  identity ADR 0015 + maintenance; bridges: experiment report with stats, webhooks destinations,
  entitlements metering, links sink) released from CI.
- In progress: cohorts / paths / unordered funnels (t12r, ADR 0016), Tinybird + Analytics Engine
  (t12s, companion identity).

## 2026-12-11 — cohorts, paths, unordered funnels (worker events-reports, ADR 0016)

- Hand-computed fixtures (28 conformance cases) → reference → every store: memory, Postgres,
  SQLite / libsql, DuckDB, MySQL / MariaDB, Timescale (shared Drizzle layer,
  `src/store/sql/reports2.ts`), ClickHouse (string SQL, `lagInFrame` / `leadInFrame`) and MongoDB
  (`$setWindowFields`; cohort members as set algebra, then `$in`). Flags `unorderedFunnels`,
  `cohorts`, `paths`.
- Saved cohorts on kit KV (`evt/cohorts/{project}/{id}`), `events.cohorts.*`, hooks
  `cohort.create|update|delete` (bridges: event names, audit, webhooks without the filter),
  `cohorts:write` (analyst, admin), routes + OpenAPI, `usePaths` / `useCohorts` /
  `useCohortMembers`.
- Panel: Paths (hand-written SVG Sankey), Cohorts (builder, live size, members), a cohort picker in
  Insights / Funnels / Retention / Paths, an any-order switch on Funnels.

## 2026-12-12

- 0.5.0 released from CI: cohorts / paths / unordered funnels (ADR 0016), Tinybird + Analytics
  Engine stores (companion identity), review-2 fixes (16 findings), audit-bridge catalog
  (`EVENTS_AUDIT_ACTIONS`, `SYSTEM_ACTOR`, typed cores and recorders accepted), declaration fixes
  (one copy of each type in `/react/embed` and `/elysia2`, nameable schema/storage types, a
  consumer type-check of the packed tarball in CI), links sink assignable to links 0.4,
  `@xtandard/lib` `>=0.9.0 <1` with a `Compat` workflow against the latest lib/kit.
- 0.6.0: Parquet export over HTTP (`export?format=parquet`). The 0.2+ scope
  (`.briefs/0.2-scope.md`) is complete: every store in ADR 0013 except the two skipped with
  reasons (BigQuery, Snowflake).

## 2026-12-21

- t12c: adopt kit 0.1.7. PR #28 bumps to `^0.1.7`, adds the `csrf` panel option (forwarded to
  `createPanelHandler`, on by default; ingest `/v1/*` is answered before the panel and stays
  public by design), wires `setRequestContext` into our own Hono / Express / Elysia adapters for
  `delegatedAuth`'s framework context, and sends `X-Xtandard-Csrf` from the `/react` client on
  bodyless POSTs. Docs: HTTP_API#csrf, AUTHORIZATION (context), STORAGE (`run`). Tests:
  `test/csrf.test.ts` (10), Elysia 2 context, React header. Released **v0.6.1** from CI (#29, tag);
  docker.yml re-run with `refresh-kit: true` green.

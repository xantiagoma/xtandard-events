# Changelog

All notable changes to `@xtandard/events`. Versions follow ZeroVer (`0.x`); entries are generated
from conventional commits with `changelogen` (see [Releases](./docs/RELEASES.md)).

## v0.6.1

[compare changes](https://github.com/xantiagoma/xtandard-events/compare/v0.6.0...v0.6.1)

### 🔒 Security

- **server:** adopt `@xtandard/kit` 0.1.7: the panel's CSRF check is **on by default**. A
  cross-site form-style mutation of `/api/*` (a form post, a bodyless `POST`, `text/plain`) without
  a bearer token answers `403 { code: "CSRF" }`; JSON, `PUT` / `PATCH` / `DELETE`, bearer and
  viewer tokens, same-origin and non-browser clients pass. New `csrf` panel option
  (`{ allowedOrigins }` or `false`). Segment ingest (`/v1/*`) stays public by design.

### 🚀 Enhancements

- **adapters:** the Hono, Express and Elysia adapters attach the framework context (`c`, `req`,
  Elysia's handler context): `delegatedAuth`'s `authenticate(request, ctx, context)` reuses the user
  your app resolved.
- **react:** the client sends `X-Xtandard-Csrf` on bodyless `POST`s; the panel UI and the React
  embed are rebuilt with the kit client that does the same.

### 📖 Documentation

- CSRF (HTTP API), the framework context (authorization), `createDrizzleStorage({ run })` for a
  tenant transaction / RLS (storage).

## v0.6.0

[compare changes](https://github.com/xantiagoma/xtandard-events/compare/v0.5.0...v0.6.0)

### 🚀 Enhancements

- **server:** `GET /api/projects/:p/export?format=parquet` streams a Parquet file on stores with
  `capabilities.parquet` (DuckDB; `501` otherwise), through a private temporary file removed once
  sent; `format` defaults to `ndjson`.

## v0.5.0

[compare changes](https://github.com/xantiagoma/xtandard-events/compare/v0.4.0...v0.5.0)

### 🚀 Enhancements

- **reports:** unordered funnels (`order: "unordered"`: steps in any order within the window),
  saved cohorts (`did` / `didNot` with counts and windows, trait filters, `and` / `or`; stored on the
  config storage; `cohort` on trends, funnels and retention; `events.cohorts.*`, HTTP routes, a
  `cohorts:write` action) and paths / flows (`query.paths`: nodes, links with average times,
  drop-off, top-N per step) — ADR 0016, hand-computed fixtures, on every store that can (flags
  otherwise). Panel: Cohorts and Paths (SVG Sankey) views, a cohort picker, an any-order switch;
  React `usePaths`, `useCohorts`, `useCohortMembers`.
- **store/tinybird:** Tinybird event store (Events API writes, Query API reads with the shared
  ClickHouse-SQL builder), identity through a companion store (`src/store/companion.ts`); live
  conformance on `tinybird-local` in CI.
- **store/analytics-engine:** Cloudflare Workers Analytics Engine store (sampled; trends, event
  lists and timelines; no funnels / retention), identity through a companion; tested through a fake
  SQL API on ClickHouse.
- **store:** capability flags `dedupe` and `deletes`; the conformance suite skips by flag.
- **bridges/audit:** `EVENTS_AUDIT_ACTIONS` (and `eventsAuditActions(prefix)`) — the bridge's
  action catalog, shaped like `@xtandard/audit`'s action specs, for
  `defineActions({ ...mine, ...EVENTS_AUDIT_ACTIONS })`; a test checks every emitted action is in
  it. Cohort changes are now audited by default.
- **bridges/audit:** changes without an operator (identity merges during ingest, calls without
  `{ actor }`) are recorded with `SYSTEM_ACTOR` (`{ id: "system:events", type: "system" }`) —
  `@xtandard/audit` rejects actor-less events; `systemActor` overrides it, `false` omits it.
- **bridges/audit:** `AuditRecorderLike.record` takes `never` and may return anything, so a typed
  `AuditCore<typeof actions>` and a buffered `createRecorder(core)` (sync `void`) are both accepted
  with no adapter — type-tested against `@xtandard/audit` 0.3.

### 🩹 Fixes

- **bridges/links:** `linksAnalyticsSink()` is assignable to the real `@xtandard/links` 0.4
  `AnalyticsSink` with no cast (`createLinksCore({ analytics: linksAnalyticsSink(events) })`): clicks'
  `device` is links' `DeviceType` union (`LinksDeviceType`; an unexpected stored value reads back as
  `"unknown"`) and lead / sale `metadata` is links' JSON object (`LinksJsonObject`). A type test
  checks it against the real package (test-only dependency).
- **react/embed, elysia2:** one copy of each type. The `tsc`-emitted declarations of these two
  entries carried their own copy of the engine, schema and store types, so a root-created engine
  (for example one typed by a catalog) was not assignable to the `/elysia2` API ("Two different
  types with this name exist"). A post-build step (`scripts/link-declarations.ts`) now points
  every publicly exported type at its entry (`@xtandard/events`, `@xtandard/events/catalog`, …)
  and drops the copies; the build fails if one is left.
- **store/postgres, store/sqlite, store/mysql, store/timescale:** `events*Schema()` return named
  interfaces (`EventsPgSchema`, `EventsSqliteSchema`, `EventsMysqlSchema`, `EventsTimescaleSchema`),
  exported with `DrizzleKvTable` and `DrizzleEventsStorage` from each store entry; `store.kv()`
  returns `DrizzleEventsStorage`. `DrizzleKvTable` is declared by events (structurally the kit's).
  A consumer emitting declarations (`export const schema = eventsPgSchema("app_")`) with an
  isolated install no longer hits TS2742 / TS2883 (an inferred type naming the kit's internals).
- **storage/\*:** the same for every storage: `MemoryEventsStorage`, `FileEventsStorage`,
  `PostgresEventsStorage`, `RedisEventsStorage`, `MongoEventsStorage`, `LibsqlEventsStorage`,
  `SqliteEventsStorage`, `DrizzleEventsStorage` and `CloudflareKvEventsStorage` are interfaces
  extending the kit's, and `createUnstorageStorage` returns the new `UnstorageEventsStorage`.
- **deps:** `@xtandard/lib` is now `>=0.9.0 <1` (was `^0.9.0`, which excludes 0.10 under ZeroVer):
  an app on a newer 0.x lib gets one copy, not two with clashing types. A `Compat` workflow
  type-checks and tests against the latest lib and kit (on every push and weekly).
- **deps:** `@xtandard/kit` `^0.1.5` (its `fix-elysia2-types` re-exports the pack's declarations;
  `scripts/link-declarations.ts` composes with it).
- **ci:** `bun run test:consumer` (a job after `build`) type-checks a consumer of the packed tarball
  in an isolated install: root-created engines into every adapter's `eventsPanel({ events })` and
  `/elysia2`, the React embed beside root types, and declaration emit per entry.
- **store/analytics-engine:** string literals are safe whether the SQL API parses them the
  ClickHouse or the standard SQL way: quotes are doubled (`''`, never `\'`), backslashes escaped,
  and control characters refused with a `ValidationError` (`aeString`, exported).
- **bridges/flags:** experiment readouts make no significance claim on tiny samples: when an
  expected cell count is below 5 the comparison's `test` is `"insufficient"`, `pValue` `null` and
  `significant` `false` (0/2 vs 2/2 was "significant" at p = 0.046). The interval of the lift is
  Newcombe's score interval (from the two Wilson intervals) instead of Wald's, so it is never
  zero-width at 0 % / 100 % and stays inside [-1, 1].
- **bridges/links:** the sink queries trends in UTC, so a links project with a time zone no longer
  returns all-zero timeseries next to correct totals.
- **bridges/entitlements:** `entitlementsMeter` meters **server events only** by default: batches
  sent with a (public) write key — every HTTP ingest route — no longer consume meters, so a browser
  can't bill or exhaust another account's quota. `serverWriteKeys` trusts keys only your backend
  holds; `source: "any"` restores the old behavior. `after("ingest")` events now carry `source`
  (`"server"` / `"write-key"`) and `writeKey`; the log hook masks write keys.
- **identity:** `before("person.merge")` hooks run outside the store's project lock (ADR 0015
  amendment): a hook writing to another project no longer hangs forever on SQLite, PGlite or a
  single MySQL connection, and a MySQL deadlock retry no longer runs the hook twice. A locked scope
  commits its identity steps so far, asks the hook, and re-runs with the decision cached.
- **store/clickhouse:** `consistency: "sequential"` sends `select_sequential_consistency=1` with
  every request, so dedupe and identity reads see the last insert on ClickHouse Cloud and behind
  load balancers (default `"eventual"`: nothing extra, right for one server). STORE.md no longer
  claims Cloud works as is and gives the `insert_quorum` settings for self-managed replicas.
- **store/duckdb:** Parquet `credentials.type` / `urlStyle` are validated before any SQL is
  built, and a DuckDB error from the temporary secret statement has every credential value
  redacted (it used to echo the S3 secret).
- **store/mysql:** property filters (`eq`, `ne`, `lt`…, `inArray`) and breakdowns compare text
  byte-wise, so `"pro"` and `"pro "` no longer match each other or share a breakdown line under the
  default PAD SPACE collation (new conformance case: trailing spaces are significant). The SQL
  dialect gains an optional `compareText`.
- **store/analytics-engine:** plain trend series in a non-UTC zone group by local day in SQL (the
  offset per row with `if()`) instead of by 15-minute slot, so uniques read days × units rows as in
  UTC instead of hitting `maxRows` about 4× sooner.
- **reports:** text filter values (in reports, event lists, cohorts and bridge filters) are capped
  at 256 characters and may not contain NUL (`ValidationError`), on every store; MongoDB collapses
  runs of `%` in LIKE patterns, bounding regex backtracking.
- **store/timescale:** `store.pruneMessageIds({ project? })` deletes the idempotency keys whose
  events a retention policy dropped (they grew forever); STORE.md documents it with the policy.
- **bridges/entitlements:** meter idempotency keys are length-prefixed
  (`events:<len>:<project>:<len>:<messageId>:<meter>`): `(m.api, "calls")` and `(m, "api.calls")`
  no longer share a key (the second consume was dropped as a duplicate). Keys change on upgrade: a
  replay within entitlements' `idempotencyTtl` of an event metered before it is metered again.
- **bridges/webhooks:** an idempotency key that isn't already key-safe (spaces, non-ASCII, over
  256 characters) gets a hash of the raw key after its sanitized prefix, so `"a b"` and `"a_b"` (or
  two non-ASCII ids of one length) are no longer delivered once between them. Safe keys are
  unchanged.
- **reports:** a skipped calendar day (Pacific/Apia and Pacific/Fakaofo, 2011-12-30) keeps its own
  date in its (empty) bucket's label (`2011-12-30T00:00:00.000-10:00`) instead of repeating the
  next day's.
- **bridges/flags:** `experimentReport` no longer compares `"$other"` (the variants past
  `maxVariants`) with the control, never picks it as the control, and leaves it out of
  `sampleSize.sufficient`.

### 📖 Documentation

- Sibling API names in the README, ECOSYSTEM.md and snippets match their current exports:
  `createAuditCore`, `createLinksCore`, `createOpenFeatureProvider` from `@xtandard/flags/openfeature`,
  `webhooks.publish`.

## v0.4.0

[compare changes](https://github.com/xantiagoma/xtandard-events/compare/v0.3.0...v0.4.0)

### 🚀 Enhancements

- **identity:** multi-writer-safe identity (ADR 0015): `withProjectLock(project, fn)` on stores
  that can lock — Postgres / TimescaleDB advisory transaction locks, MySQL / MariaDB a row lock in
  `<prefix>locks`, SQLite `BEGIN IMMEDIATE` with a busy timeout, MongoDB a lease document — so a
  batch's identity steps and insert, person erases and project deletes are atomic across processes
  (`capabilities.identityLocks`, `capabilities.transactions`). Tested with 4 parallel Bun processes
  per store: with locks off the invariants break, with locks on they hold.
- **maintenance:** `events.maintenance.reconcilePersons()` and `rebuildRollups()` (ClickHouse and
  MongoDB, which can't lock) and the CLI `maintenance reconcile | rebuild-rollups`.
- **bridges/flags:** `experimentReport()` — per variant the rate with its Wilson interval, and
  against a control the absolute / relative lift, the interval of the lift, the two-sided
  two-proportion z-test p-value and `significant` at α, plus sample-size guidance
  (`minSampleSize`); the stats (`normalCdf`, `normalQuantile`, `wilsonInterval`,
  `twoProportionTest`) are exported, pure TypeScript.
- **server:** `POST /api/projects/:p/experiments` (`events:read`, group-scoped for viewer tokens)
  and its OpenAPI schemas.
- **ui:** an Experiments tab — flags seen in `Experiment Viewed`, the variant table, rate bars with
  intervals, sample-size guidance.
- **bridges/webhooks:** destinations — per destination filters (names, call types, `where`,
  deterministic sampling), `transform`, Segment-format payloads (`toSegmentMessage`) and batching
  (`events.batch`). Without `destinations` the 0.1 behavior and keys are unchanged.
- **bridges/entitlements:** `entitlementsMeter()` — an `after("ingest")` hook consuming
  `@xtandard/entitlements` meters from stored events, idempotent per event × meter.
- **bridges/links:** `linksAnalyticsSink()` — an `@xtandard/links` `AnalyticsSink` writing clicks,
  leads and sales as `Link Clicked` / `Lead` / `Sale` events and answering links' analytics
  queries through trends and event lists; links' sink conformance cases ported.

### ⚠️ Upgrade notes

- MySQL / MariaDB: run `store.migrate()` (or `xtandard-events migrate`) once after upgrading: the
  identity lock table is new.

### 📖 Documentation

- ADR 0015 (multi-writer identity); IDENTITY.md, DEPLOYMENT.md and STORE.md capability tables.
- ECOSYSTEM.md: destinations, significance, metering, the links sink; ADR 0010 amendment.

## v0.3.0

[compare changes](https://github.com/xantiagoma/xtandard-events/compare/v0.2.0...v0.3.0)

### 🚀 Enhancements

- **store/mongodb:** MongoDB 6.0+ event store with aggregation-pipeline reports — trends, funnels
  (`$setWindowFields`), retention, timelines — passing the full conformance suite live in CI;
  `store.kv()` on the kit's Mongo KV.
- **reports:** time-zone buckets (ADR 0014): trends and retention bucket by local days / ISO weeks of
  any IANA zone (`timeZone` on the query, else the project's `timezone`, default `UTC`), DST-correct;
  bucket labels carry the offset (`2026-03-08T00:00:00.000-05:00`; UTC output is unchanged). Every
  store implements it (`capabilities.timeZones`), with no time-zone database in SQL; hand-computed
  New York DST and Kolkata fixtures in the conformance suite. Rollups still answer UTC queries only.
- **ui:** the project's time zone in project settings and a per-report override; React hooks pass
  `timeZone` through.
- **cli:** `--store timescale:<url> | mysql:<url> | mariadb:<url> | clickhouse:<url> | mongodb:<url>`
  (also through `EVENTS_STORE` in Docker).

### 📖 Documentation

- ADR 0014 (time zones); STORE.md MongoDB section and ADR 0013 amendment; REPORTS, HTTP_API, UI and
  CLI docs.

## v0.2.0

[compare changes](https://github.com/xantiagoma/xtandard-events/compare/v0.1.1...v0.2.0)

Four new event stores (ADR 0013), each passing the full conformance suite with the same
hand-computed fixtures in CI, and Parquet export / import.

### 🚀 Enhancements

- **store/mysql:** Drizzle MySQL 8 / MariaDB 10.6+ event store (`createMysqlEventStore`), with
  `store.kv()` on the kit's Drizzle MySQL KV (MariaDB supported since kit 0.1.4).
- **store/timescale:** TimescaleDB event store — events as a hypertable; rollups stay a table
  (continuous aggregates aren't exact until refreshed; ADR 0013 amendment).
- **store/duckdb:** in-process DuckDB event store on `@duckdb/node-api` (Bun and Node), with
  `exportParquet` / `importParquet` (local paths, or S3 / R2 / GCS through `httpfs`).
- **store/clickhouse:** ClickHouse event store over `fetch` (no dependency): bound parameters,
  `uniqExact` uniques, window-function funnels matching the reference, synchronous GDPR deletes; the
  ClickHouse-SQL builder is shared for the coming Tinybird / Analytics Engine stores.
- **store:** optional `exportParquet` / `importParquet` on the `EventStore` port
  (`capabilities.parquet`); `events.exportParquet()` / `importParquet()`; CLI
  `export --format parquet` and the `duckdb:<file>` store.
- **store/sql:** an optional message-key table for idempotency without a unique events index; dialect
  hooks for upserts, `RETURNING`, CTE hints and integer division.
- **deps:** `@xtandard/kit` `^0.1.4`.

### 📖 Documentation

- STORE.md sections, examples and CI jobs for MySQL / MariaDB, TimescaleDB, DuckDB and ClickHouse;
  EXPORT.md Parquet; ADR 0013 (the store matrix) and its TimescaleDB amendment.

## v0.1.1

[compare changes](https://github.com/xantiagoma/xtandard-events/compare/v0.1.0...v0.1.1)

### 🚀 Enhancements

- **store:** optional capability flags for the 0.2 stores: `parquet`, `identity`
  (`"native" | "companion"`), `timeZones`, `sampled`. All default to today's behaviour; see ADR 0013.

### 🩹 Fixes

- **ingest:** the socket IP now reaches events under `xtandard-events serve`, the Docker image and
  the standalone app. `@xtandard/kit` 0.1.3's `startServer` passes it to the handler as `info.ip`,
  so events carry the client IP (hashed by default) without `TRUST_PROXY`. Behind a proxy, still
  set `TRUST_PROXY`.
- **ingest:** `truncateIp` truncates compressed IPv6 correctly (`2001:db8::1` → `2001:db8:0::`, not
  `2001:db8:1::`), and IPv4-mapped addresses as IPv4. `clientIp` no longer stops at an empty
  forwarding header. Both come from the kit.

### 💅 Refactors

- **deps:** `@xtandard/kit` `^0.1.3`. The bot, client-IP, IP-hash and geo helpers are now
  `@xtandard/kit/server/request-meta`'s, and `@xtandard/events` re-exports them under the same
  names. Stored IP hashes are byte-identical, and a test pins them. `clientIp` gains `socketIp`;
  `fallback` keeps working. `GeoInfo` / `HeaderGeoOptions` gain optional `continent`, `latitude`
  and `longitude`, which events doesn't store. The Hono adapter also reads Deno's socket address,
  and `honoConnection` is deprecated in favour of the kit's `honoConnectionInfo`.

## v0.1.0

The first release: embeddable event tracking and product analytics as a library, built on
[`@xtandard/kit`](https://me.xantiagoma.com/xtandard-kit/) and
[`@xtandard/lib`](https://me.xantiagoma.com/xtandard/) (`^0.9.0`).

### 🚀 Enhancements

- **engine:** `createEvents()` — the six Segment calls in-process (`track`, `identify`, `page`,
  `screen`, `group`, `alias`), optionally batched; `ingest()` as the one write path; `query.*`
  (trends, funnels, retention, event lists, live stream, pickers); `persons.*` and `groups.*`
  (timelines, GDPR export and erase); `projects.*` and `keys.*`; `export()` + `toNdjson()`;
  `readonly`; typed errors with distinct names for the kit's HTTP mapping.
- **ingest:** the Segment spec as is — normalization, deterministic `messageId`s for idempotent
  retries, clock-skew correction from `sentAt`, 500 KB / 32 KB limits, per-message rejections
  that never fail a batch, bot detection (drop or keep-and-flag), client IP extraction, IP modes
  (daily-salted hash by default, drop, keep), a geo port with Cloudflare / Vercel header lookups.
- **identity:** immutable events with a distinct-id merge table resolved at query time (ADR 0004):
  anonymous → identified merges on `identify` / `alias`, identified persons never merged
  implicitly (`person.merge_refused`), traits with `$set` / `$set_once`, accounts (Segment groups)
  with memberships and each event's `groupId`.
- **store:** the `EventStore` port with capabilities; the memory store (the reference
  implementation, ADR 0003) and Drizzle Postgres (node-postgres, postgres.js, PGlite, Bun SQL) and
  SQLite (bun:sqlite, better-sqlite3, libsql / Turso) stores; daily rollups written at ingest;
  `migrate()` or the Drizzle schemas for drizzle-kit; `store.kv()` for config on the same database.
- **reports:** trends (`total` / `uniques` / `sum`, per person or account, breakdowns with
  `$other`, the rollup fast path), funnels (2–6 steps, conversion window, chain rule, per-step
  timing, breakdowns), retention (first-seen or start-event cohorts, day / week periods) and
  timelines — identical results on every store, checked by a conformance suite with hand-computed
  fixtures (`@xtandard/events/testing`).
- **catalog:** `defineCatalog()` — a tracking plan over any Standard Schema: typed `track()`,
  unknown events and violations allowed, flagged or rejected at ingest.
- **storage:** the kit's ten KV drivers for projects and write keys (key root `evt`); projects and
  write keys declared in code.
- **server:** one fetch handler for the Segment ingest routes (`/v1/batch`, per-call routes,
  analytics.js short routes, the beacon, the settings endpoint for `cdnURL`), the query and admin
  API with OpenAPI, and the panel; adapters for Bun, Elysia 1 and 2, Express, Hono and Next.js;
  kit auth and authorization; tested end to end with the real `@segment/analytics-node`.
- **viewer:** `createViewerToken()` — `evt_` tokens scoped to a project and optionally an account;
  a viewer's queries are force-scoped server-side.
- **ui:** the admin SPA on the kit shell — Insights, Funnels, Retention, People, Accounts, Live,
  Projects and write keys — with hand-written SVG charts, light and dark.
- **react:** `@xtandard/events/react` data hooks (`useTrends`, `useFunnel`, `useRetention`,
  `useTimeline`, `usePerson`, `useGroup`, `useEventNames`) and `@xtandard/events/react/embed`
  (`<EventsDashboard>`, `<EventsWidget>`).
- **hooks:** `before` (veto) / `after` around ingest, merges, data rights and config writes;
  `hooks/log`.
- **bridges:** `bridges/audit` (`auditHooks`: merges, erase / access, project and key changes as
  `events.*` audit events, keys masked), `bridges/webhooks` (`webhooksHooks`: stored events fanned
  out as `events.tracked` — destinations — plus engine changes) and `bridges/flags`
  (`flagsExposureTracker`: flag evaluations → `Experiment Viewed`, deduped; `experimentFunnel`:
  the readout by variant). Entitlements metering and links clicks are designed for 0.2.
- **cli:** `xtandard-events serve | import (Segment / Jitsu) | export (NDJSON) | projects | keys |
  migrate` over `--store memory | sqlite:<file> | postgres:<url>`.
- **projects:** `clientGroups: "trust" | "ignore"` (default `"trust"`). With `"ignore"`, messages
  ingested with a write key (the HTTP routes) can't name an account: `context.groupId` is ignored
  and `group` calls are dropped, so a public browser key can't put events or members into another
  tenant's account. In-process calls stay trusted. Shown on the project settings card.
- **authorization:** new `projects:delete` action for `DELETE /api/projects/:project` (only `admin`
  in the default roles); `projects:write` now covers create and update only. The panel's delete
  button is gated on it.
- **server:** `viewer.maxExpiresIn` (default `"30d"`): `POST …/viewer-tokens` answers `400` above it.
- **engine:** `personExportJson(exported)` writes a person export as one JSON document, streamed.
- **docs:** README, guides, ADRs 0001–0012, runnable examples and the documentation site.

### 🩹 Hardening (pre-release review)

An independent correctness and security review of `src/**` before the first release found no
tenant-isolation issue; these were fixed, each with a regression test:

- **ingest:** two identical messages without a `messageId` were collapsed into one, including every
  repeated in-process `track()`. In-process calls are now stamped with a ULID `messageId` and a
  `timestamp` at call (enqueue) time; a message without `messageId` is content-hashed only when it
  carries a client timestamp, else it gets a random id (Segment's HTTP API doesn't dedupe without a
  `messageId` either).
- **ingest:** the derived `h_` messageId no longer hashes `context.ip` (the IP could be
  brute-forced back although `ipMode` dropped or hashed it).
- **engine:** a batch's identity step and its insert run under the same per-project lock, so a
  GDPR erase can't slip between them and leave an orphaned event behind.
- **ingest:** a time outside the `Date` range rejects that message (`invalid`) instead of failing
  the whole batch with a 500; `normalizeMessage` never throws; skew-corrected timestamps before
  1970 or more than 10 years before `receivedAt` are clamped to `receivedAt`.
- **store:** `eventNames()` no longer scans the whole project: activity names come from the daily
  rollups (`lastSeen` per day), `$identify` / `$group` / `$alias` from the 90 days up to the latest
  event; the engine caches the answer for 10 s.
- **server:** per-message write keys are all resolved before anything is stored: bad keys reject
  their messages (`invalid_write_key`), the rest are stored, `401` only when no key is valid.
- **reports:** times and cursors must be integer epoch ms within ±8.64e15 (`ValidationError`,
  not a Postgres 500).
- **reports:** all-digit JSON path segments are refused (Postgres read them as array indexes).
- **store:** the SQLite `like` filter is case-sensitive like Postgres (rendered as `GLOB`); the
  ASCII-only case folding of `ilike` / search on SQLite is documented.
- **server:** a group-scoped viewer sees only its account in a person's `groups`, and
  `property-keys` samples only its account's events (`propertyKeys(project, event?, groupId?)`).
- **ingest:** stored `alias` events keep `properties.previousId`; `fromSegment` reads it back, so
  an export re-imports with its person merges.
- **store:** `linkIdentity` deletes a person left without any identity (multi-writer races);
  single-writer ingest per project is documented.
- **engine:** `persons.export()` streams events (`events` is an `AsyncIterable`) instead of
  buffering them; the HTTP route streams the same JSON document. The `after("person.export")`
  hook fires once the events are read.
- **hooks:** the log hook never logs the client IP or user agent of ingest events.

### 📖 Documentation

- DEPLOYMENT.md: a caution about the open default (no auth = everyone is admin) and single-writer
  ingest per project.

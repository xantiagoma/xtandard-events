# PLAN — `@xtandard/events`

> Embeddable event tracking and product analytics as a library: a Segment-compatible ingest API,
> identity resolution for users and accounts, trends / funnels / retention / timelines on the
> database you already run, an embeddable React dashboard and a per-tenant widget.

Single source of truth for _what we are building and in what order_. Status lives in
[WORKLOG.md](./WORKLOG.md). The brief is [MISSION.md](./MISSION.md); the market research is
[docs/research/landscape.md](./docs/research/landscape.md); decisions are in [docs/ADR](./docs/ADR).

## North star

- **Accept the Segment protocol, don't invent one.** `/v1/batch`, the six per-call routes, the
  analytics.js short routes, the beacon `/v1/b` and `/v1/projects/:writeKey/settings`. The real
  `@segment/analytics-next` and `@segment/analytics-node` SDKs are tested end to end (ADR 0006).
- **Events are immutable; identity is resolved at query time.** Each event row keeps the
  `distinct_id` it arrived with. A merge table maps distinct ids to persons; `identify` / `alias`
  only move rows of that table (ADR 0004).
- **One process, one database.** Reports run as bounded SQL on Postgres and SQLite (window
  functions + CTE chains), with ingest-time daily rollups for the default charts. Columnar engines
  are a later port, behind capability flags (ADR 0003, 0005).
- **The memory store is the specification.** Every report has a reference implementation over an
  in-memory list; the event-store conformance suite runs the same fixtures with hand-computed
  expected results on every store (ADR 0003).
- **Built on the family.** Projects and write keys live on kit KV storage; panel, router, OpenAPI,
  adapters, auth, authorization, scoped viewer tokens, hooks, CLI plumbing, UI shell, build and site
  tooling and CI/release workflows are `@xtandard/kit`. Property filters are the
  `@xtandard/lib/filters` AST. Nothing is copied.

## Reference repos and how closely we mirror them

`xtandard-permissions` (newest; release workflow, site) and `xtandard-flags` / `xtandard-webhooks`
(structure) are the references; `xtandard-links` is the source of the analytics-sink pattern, the
viewer-token widget and the IP handling approach. Deviations go in ADRs.

| Area               | Mirrors                                                   | Notes                                                                                 |
| ------------------ | --------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Package layout     | `src/entry-*.ts` + `exports` + `vp pack` dual ESM/CJS     | ADR 0001                                                                              |
| Config storage     | the kit's 10 KV drivers via thin wrappers (`evt` root)    | projects and write keys only (ADR 0002)                                               |
| ★ Event store      | links' `AnalyticsSink` (port + capability flags)          | `EventStore` port, own conformance suite, memory / Drizzle PG / Drizzle SQLite (0003) |
| Engine             | `createX({ store, storage, hooks, … })`                   | `createEvents()`: in-process calls + `query.*` (ADR 0004, 0005)                       |
| ★ Ingest           | Jitsu's route table, Segment HTTP API                     | `/v1/*` on the same panel handler; write keys (ADR 0006)                              |
| Server             | kit `createPanelHandler` + declarative `createRouter`     | query API + admin API + OpenAPI (ADR 0007)                                            |
| Auth/authorization | kit `auth/*`, `authorization/*` re-exported               | actions in ADR 0007                                                                   |
| Widget             | links' viewer tokens on kit `tokens`                      | `evt_` tokens scoped to a project (+ account) (ADR 0008)                              |
| UI                 | kit UI shell + embed, same SPA stack                      | insights, funnels, retention, people, accounts, live, projects (ADR 0009)             |
| React              | `/react` hooks + `/react/embed`                           | `useTrends`, `useFunnel`, … + `<EventsDashboard>`, `<EventsWidget>`                   |
| Hooks              | kit `hooks` `before` (veto) / `after`                     | `ingest`, `person.merge`, `person.delete`, `project.*`                                |
| Bridges            | permissions `bridges/{audit,webhooks}`, structural types  | + flags exposures, entitlements metering, links clicks (ADR 0010)                     |
| Adapters           | `{bun,elysia,elysia2,hono,express,next}`                  | panel + ingest                                                                        |
| CLI                | `bin/xtandard-events.mjs` → `dist/cli`                    | `serve`, `import` (Segment / Jitsu JSON), `export` (NDJSON), `projects`               |
| Tests              | vitest projects, `*.bun.test.ts`, kit storage conformance | + event-store conformance, report fixtures, real Segment SDKs, playwright, `test-d`   |
| Docs / site        | README, `docs/*.md`, ADRs, CHANGELOG, Starlight `site/`   | kit `site` tooling                                                                    |
| Examples, Docker   | `examples/*` + runner, `apps/standalone`                  | identical flow                                                                        |
| Release            | `release.yml` on the kit's `release-prepare.yml`          | npm trusted publishing, changelogen `--no-github --no-open`                           |

## Domain model (summary — `src/schema.ts` and `src/store/contract.ts` are authoritative)

### Stored event (one row per Segment message, never updated)

```ts
type EventType = "track" | "page" | "screen" | "identify" | "group" | "alias";

interface StoredEvent {
  id: string; // ulid, assigned at ingest (sortable by receive order)
  project: string;
  messageId: string; // Segment messageId; unique per project → idempotent ingest
  type: EventType;
  /** track: the event name; page/screen/identify/group/alias: "$page" "$screen" "$identify" "$group" "$alias". */
  event: string;
  distinctId: string; // userId ?? anonymousId (what identity resolves)
  userId: string | null;
  anonymousId: string | null;
  groupId: string | null; // context.groupId, else group call's groupId, else the person's current account at ingest
  timestamp: number; // epoch ms, clock-skew corrected
  receivedAt: number; // epoch ms (server clock)
  sentAt: number | null;
  properties: Record<string, unknown>; // track/page/screen properties (page/screen name in properties.name)
  traits: Record<string, unknown> | null; // identify/group traits
  context: Record<string, unknown>; // Segment context minus the raw IP (ADR 0006)
  ip: string | null; // per project ipMode: hashed, raw, or null
  country: string | null;
  region: string | null;
  city: string | null; // geo port
}
```

### Identity (in the event store, because reports join it — ADR 0002, 0004)

| Table           | Row                                                                                |
| --------------- | ---------------------------------------------------------------------------------- |
| `identities`    | `(project, distinct_id) → person_id` — the merge table                             |
| `persons`       | `(project, id)`, `traits`, `identified`, `first_seen`, `last_seen`, `created_at`   |
| `groups`        | `(project, id)`, `traits`, `first_seen`, `last_seen` (Segment groups = accounts)   |
| `group_members` | `(project, group_id, person_id)`, `first_seen`, `last_seen`                        |
| `daily_rollups` | `(project, day, event) → count` written at ingest (non-bot track/page/screen rows) |

### Config (kit KV storage, key root `evt` — ADR 0002)

| Key                   | Value                                                                                      |
| --------------------- | ------------------------------------------------------------------------------------------ |
| `evt/projects/{id}`   | `Project { id, name, ipMode, botMode, timezone, settings, createdAt, updatedAt }`          |
| `evt/keys/{writeKey}` | `WriteKey { key, project, label, createdAt, revokedAt? }` (lookup on every ingest; cached) |

Projects can also be declared in code (`projects: [{ id, writeKeys }]`), which needs no storage.

## The event-store port (ADR 0003)

```ts
interface EventStoreCapabilities {
  rollups: boolean; // daily rollups maintained at ingest (trends fast path)
  funnels: boolean;
  retention: boolean;
  trends: boolean;
  timelines: boolean;
  exactUniques: boolean; // uniques are exact (false for sampling/approximate stores, 0.2)
  sql: boolean; // the store can document raw SQL access (BI / agents)
  maxFunnelSteps: number; // 0.1: 6
  maxRangeDays: number; // 0.1: 366
}

interface EventStore {
  readonly capabilities: EventStoreCapabilities;
  /** Create tables / indexes when missing (idempotent). Stores that need nothing no-op. */
  migrate(): Promise<void>;
  // ── write ──
  /** Idempotent by (project, messageId): duplicates are skipped and counted. Updates rollups. */
  insertEvents(
    events: readonly StoredEvent[],
  ): Promise<{ inserted: string[]; duplicates: string[] }>; // messageIds
  // ── identity primitives (the engine owns the merge rules; see ADR 0004) ──
  resolve(project: string, distinctIds: readonly string[]): Promise<Map<string, string>>; // → personId
  /** Insert-if-absent: returns the person the id maps to (creating person + identity when new). */
  ensurePerson(
    project: string,
    distinctId: string,
    seenAt: number,
  ): Promise<{ personId: string; created: boolean }>;
  linkIdentity(project: string, distinctId: string, personId: string): Promise<void>; // upsert
  /** Re-point every identity of `from` to `into`, merge traits (into wins), min first_seen, delete `from`. */
  mergePersons(project: string, from: string, into: string): Promise<void>;
  updatePerson(project: string, personId: string, patch: PersonPatch): Promise<void>; // $set / $setOnce / seen / identified
  getPerson(project: string, personId: string): Promise<Person | null>;
  listPersons(query: PersonListQuery): Promise<Page<PersonSummary>>; // search, keyset by last_seen
  upsertGroup(project: string, groupId: string, patch: GroupPatch): Promise<void>;
  addGroupMember(project: string, groupId: string, personId: string, seenAt: number): Promise<void>;
  currentGroup(project: string, personId: string): Promise<string | null>; // most recent membership
  getGroup(project: string, groupId: string): Promise<Group | null>;
  listGroups(query: GroupListQuery): Promise<Page<GroupSummary>>;
  // ── reads ──
  events(query: EventListQuery): Promise<Page<StoredEvent>>; // newest first, keyset (timestamp, id); by person / group / event / since (live stream)
  trends(query: TrendsQuery): Promise<TrendsResult>;
  funnel(query: FunnelQuery): Promise<FunnelResult>;
  retention(query: RetentionQuery): Promise<RetentionResult>;
  eventNames(project: string): Promise<EventNameStat[]>; // for pickers: name, count, lastSeen
  propertyKeys(project: string, event?: string): Promise<string[]>; // sampled
  // ── data rights / export ──
  deletePerson(project: string, personId: string): Promise<{ events: number; identities: number }>; // GDPR erase (rollups decremented)
  exportEvents(query: ExportQuery): AsyncIterable<StoredEvent>; // project, from/to, personId?
  deleteProject?(project: string): Promise<void>;
  close?(): Promise<void>;
}
```

`@xtandard/events/testing` exports `runEventStoreConformance({ describe, test, expect }, makeStore)`
(the kit's injected-test-API pattern) with the shared fixtures.

## Report semantics (ADR 0005; the memory store's reference implementation is the spec)

Common: always one `project`; `from` inclusive, `to` exclusive (ISO strings or epoch ms); buckets
(`day`, or ISO `week` starting Monday) in UTC in 0.1, in the query's / project's IANA time zone from
0.2 (ADR 0014); range ≤ `maxRangeDays`. Rows with `bot` are never
stored when `botMode: "drop"` (default). "Any event" means `type ∈ {track, page, screen}`.
`where` is a lib filters `FiltersRequest` (`ColumnFilter[]`, AND) over fields `event`, `type`,
`userId`, `anonymousId`, `groupId`, `country`, `properties.<path>`, `context.<path>`; unknown fields
are a `ValidationError`.

- **Trends.** `series: [{ event, math: "total" | "uniques" | "sum", property?, unit?: "person" | "group", where? }]`
  (≤ 5), `interval: "day" | "week"`, optional `breakdown: { field }` (one field, top 10 by total + `"$other"`;
  missing → `"(none)"`). `uniques` counts distinct resolved persons (`unit: "group"`: distinct
  `groupId`). `sum` adds a numeric property (non-numbers ignored). Result: per series (per breakdown
  value) a contiguous, zero-filled bucket list + total. `total` uniques over the whole range are
  distinct over the range, not a sum of buckets. Rollup fast path: `math: "total"`, no `where`, no
  breakdown.
- **Funnels.** `steps: [{ event, where? }]` (2–6), `window` (ms, default 14 days, max 90 days),
  `from`/`to` bound the **first step**, counted per resolved person (`unit: "group"` per account).
  For each first-step event at `t1`, the chain takes greedily the earliest step k+1 event with
  `t > t_k` and `t <= t1 + window`; a person's depth is the max over its first-step events; ties
  pick the earliest `t1`. Result per step: `count`, `conversion` (from step 1), `stepConversion`
  (from the previous), `avgSecondsFromPrevious` (over persons that reached the step, using the
  chosen chain). Optional `breakdown: { field }` on the chosen first-step event (flags variants).
- **Retention.** Cohort = persons whose `first_seen` (or first `startEvent` occurrence, over all
  history) falls in `[from, to)`, bucketed by `interval`; `returnEvent` (default any event);
  `periods` (default 8, ≤ 26). Cell k = cohort persons with ≥ 1 return event in period k after the
  cohort period start (period 0 = the cohort period itself). Result: cohorts × `[size, counts[]]`.
- **Timelines.** `events({ project, personId | groupId | distinctId, before?, limit })`, newest first,
  keyset on `(timestamp, id)`: a person's timeline spans every distinct id currently mapped to it.

## Engine API (ADR 0004, 0005)

```ts
const events = createEvents({
  store, // EventStore — memory | drizzle pg | drizzle sqlite (libsql)
  storage, // kit KvStorage for projects + write keys (default: memory; drizzle stores offer .kv())
  projects, // optional static projects: [{ id, name?, writeKeys: ["wk_…"] }]
  catalog, // optional tracking plan: defineCatalog({ events: { "Signed Up": schema }, unknown: "allow" | "reject" })
  hooks, // kit hooks: before/after "ingest", "person.merge", "person.delete", "project.create", …
  ip: { mode: "hash" | "drop" | "keep", salt }, // default hash with a per-project daily salt
  geo, // GeoLookup port: (ip) => { country, region, city } | null
  bots: { mode: "drop" | "keep", patterns? },
  defaultProject: "default",
  now,
});

await events.track({ userId, anonymousId, event, properties, context, timestamp, project? });
await events.identify({ userId, anonymousId, traits }); await events.page(…); await events.screen(…);
await events.group({ userId, groupId, traits }); await events.alias({ previousId, userId });
await events.ingest(messages, { project, receivedAt, ip, userAgent }); // the HTTP ingest core → IngestResult
await events.flush(); // in-process calls are batched (default immediate); close() flushes

events.query.trends(q) / funnel(q) / retention(q) / events(q) / eventNames(p) / propertyKeys(p, e)
events.persons.get(p, id) / list(q) / timeline(q) / delete(p, id) / export(p, id) // GDPR
events.groups.get(p, id) / list(q) / timeline(q)
events.projects.create / get / list / update / delete; events.keys.create / list / revoke
events.export({ project, from, to }) // AsyncIterable<StoredEvent>; toNdjson() helper
events.close()
```

Typed errors (`src/errors.ts`, distinct `name`s for the kit's HTTP mapping): `ValidationError`,
`UnknownProjectError`, `InvalidWriteKeyError`, `CatalogViolationError`, `NotFoundError`,
`ReportLimitError` (range / steps / periods), `ViewerTokenError`, `ReadonlyError`.

## HTTP (ADR 0006, 0007)

One `createFetchHandler({ events, basePath, auth, authorization, viewer, cors })` serves:

- **Ingest** (public, write key, CORS `*`, always `200 { success: true }` for accepted batches like
  Segment; `400` malformed, `401` bad key, `413` > 500 KB batch / 32 KB message):
  `POST /v1/batch`, `/v1/import`, `/v1/{track,identify,page,screen,group,alias}`,
  `/v1/{t,i,p,s,g,a}` (analytics.js), `/v1/b` (beacon / analytics.js batching, write key in body),
  `GET /v1/projects/:writeKey/settings` (+ `/v1/projects/:writeKey/settings` under any `cdnURL`).
- **Query + admin API** (`/api/*`, kit router + OpenAPI at `/api/openapi.json`): `GET /config`,
  `POST /api/projects/:project/{trends,funnel,retention}`, `GET /api/projects/:project/events`
  (live stream: `?after=` cursor), `/persons`, `/persons/:id`, `/persons/:id/events`,
  `DELETE /persons/:id`, `GET /persons/:id/export`, `/groups`, `/groups/:id`, `/groups/:id/events`,
  `/event-names`, `/property-keys`, `GET /api/projects/:project/export` (NDJSON stream),
  projects + write keys CRUD, `POST /api/projects/:project/viewer-tokens`.
- **Actions:** `events:read`, `persons:read`, `persons:write` (delete), `persons:export`,
  `export:run`, `projects:read`, `projects:write`, `keys:read`, `keys:write`,
  `viewer-token:create`. Readonly blocks the mutating ones with 423.
- **Viewer tokens** (`evt_`, kit `tokens`): `{ project, group?, allow? }`, default allow
  `["events:read"]`; a viewer's queries are force-scoped (`where groupId = group` added server side).

## Phases

| Phase | Scope                                                                                                                                        | Owner               |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| 0     | Research copy, drizzle-cube re-check, PLAN, ADRs, scaffold (tooling from permissions), `schema.ts` + `store/contract.ts`                     | lead                |
| 1a    | Memory store (reference reports), conformance suite + fixtures, Drizzle PG + SQLite (+ libsql) stores, rollups, kit KV wrappers              | worker `store`      |
| 1b    | Engine: identity rules, ingest pipeline (normalize, clock skew, bots, IP + geo port, catalog), projects + write keys, hooks, errors          | worker `engine`     |
| 2a    | Ingest HTTP + query/admin API on the kit router, OpenAPI, adapters, viewer tokens, real Segment SDK e2e, CLI (`serve/import/export`), Docker | worker `server`     |
| 2b    | Admin SPA + embed + widget on the kit shell, React hooks, playwright e2e                                                                     | worker `ui`         |
| 3     | Bridges (audit, webhooks, flags; entitlements + links designed), examples, docs set, README, site, CI/Pages/release, ecosystem rows          | worker `docs`, lead |
| 4     | Review, full gate, `npm pack --dry-run`, publint, READY TO PUBLISH                                                                           | lead                |

At most 3 workers at a time. Heavy jobs go through `/Users/santi/Projects/xtandard-missions/heavy.sh`.

## Risks

- **SQL parity across Postgres and SQLite** for funnels / retention: every report is defined by the
  memory reference and checked by fixtures on all stores; Postgres runs in-process (PGlite) locally
  and live (`POSTGRES_URL`) in CI.
- **Identity merges under concurrent ingest** (two processes): `ensurePerson` is insert-if-absent
  on a unique key; merges are idempotent re-points. Documented: last writer wins on traits.
- **Bot detection, IP hashing / truncation, client-IP extraction are generic** (links has them too):
  implemented here under `src/ingest/` behind small functions, and proposed to t1r as a kit
  `http/request-meta` addition; switching is internal.
- **Segment SDK drift:** the SDK e2e pins versions and runs analytics-node in-process and
  analytics-next in a browser (Playwright) against the real handler.

## ADR index

| #    | Decision                                                                                       |
| ---- | ---------------------------------------------------------------------------------------------- |
| 0001 | Single package, subpath exports (mirrors the family)                                           |
| 0002 | Where state lives: events + identity in the event store, projects + write keys on kit KV       |
| 0003 | The event-store port: capabilities, conformance suite, memory as the reference, 0.1/0.2 stores |
| 0004 | Identity: immutable events, distinct-id merge table, persons, groups as accounts               |
| 0005 | Reports: semantics, limits, UTC buckets, rollups                                               |
| 0006 | Segment-compatible ingest: routes, write keys, idempotency, clock skew, bots, IP and geo       |
| 0007 | HTTP query/admin API on the kit router; actions; OpenAPI                                       |
| 0008 | Per-tenant widget: `evt_` viewer tokens scoped to a project and account                        |
| 0009 | Admin panel, embed and React hooks                                                             |
| 0010 | Ecosystem bridges                                                                              |
| 0011 | Tracking plan (typed event catalog)                                                            |
| 0012 | Non-goals for 0.1                                                                              |
| 0013 | The 0.2+ event-store matrix (built, partial, skipped)                                          |
| 0014 | Time-zone buckets: local days / ISO weeks, boundaries computed in TS, UTC-only rollups         |
| 0015 | Multi-writer identity: per-store project locks, `reconcilePersons` / `rebuildRollups` repairs  |
| 0016 | Saved cohorts, paths and unordered funnels                                                     |

## 0.2+ scope (owner, via t1r — `.briefs/0.2-scope.md`)

Order: kit follow-ups first (`server/request-meta` + socket IP in kit 0.1.3; events 0.1.1 switches
to them; links follow-up PR), then waves of at most 3 workers. Each wave lands as a minor released
from CI.

| Wave | Scope                                                                                                                                                                                                   | Release |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| A    | Stores: Drizzle MySQL/MariaDB + Timescale; DuckDB (+ Parquet export/read); ClickHouse (ADR 0013)                                                                                                        | 0.2.0   |
| B    | MongoDB store; time-zone buckets per project / per query (ADR 0014); multi-writer-safe identity (ADR 0015: per-store transactions / advisory locks, tested with parallel writers)                       | 0.3.0   |
| C    | Reports: saved cohorts, paths / flows, unordered funnels (ADR 0016); Parquet export over HTTP/CLI                                                                                                       | 0.4.0   |
| D    | Bridges: flags experiment report (variant funnels + significance), webhooks destinations, entitlements metering, links clicks into the store; Tinybird and Analytics Engine stores (companion identity) | 0.5.0   |

Every store runs `runEventStoreConformance` with the same hand-computed fixtures; new report types
add hand-computed fixtures first, then the reference, then each store.

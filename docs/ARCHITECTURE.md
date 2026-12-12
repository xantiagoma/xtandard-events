# Architecture

`@xtandard/events` is a library: ingest, identity resolution and reports run inside your process,
against a database you already operate. This page shows how the pieces fit; the decisions behind
them are in the [ADRs](./ADR/README.md).

```mermaid
flowchart LR
  subgraph clients[Clients]
    SDK[Segment SDKs<br/>analytics.js · analytics-node · mobile]
    CODE[Your server code<br/>events.track / identify / …]
    IMP[CLI import<br/>Segment · Jitsu dumps]
  end

  subgraph engine[Engine — createEvents]
    ING[Ingest pipeline<br/>write key · normalize · tracking plan<br/>bots · geo · IP mode]
    BH{{before 'ingest'<br/>hooks may veto}}
    ID[Identity<br/>merge rules, per-project mutex]
    AH{{after hooks<br/>audit · webhooks · metering}}
    Q[Reports<br/>trends · funnels · retention · timelines]
  end

  subgraph store[Event store — your database]
    EV[(events<br/>immutable)]
    IDT[(identities<br/>distinct id → person)]
    PG[(persons · groups<br/>group_members)]
    RU[(daily_rollups)]
  end

  KV[(Kit KV storage<br/>projects · write keys)]

  SDK -->|/v1/batch · /v1/t · beacon| ING
  CODE --> ING
  IMP --> ING
  ING -->|write key → project| KV
  ING --> BH --> ID
  ID -->|ensurePerson · linkIdentity · mergePersons| IDT
  ID --> PG
  ID -->|insertEvents, idempotent by messageId| EV
  EV -. same transaction .-> RU
  ID --> AH
  Q -->|SQL: window functions, CTE chains| EV
  Q -->|resolve at query time| IDT
  Q -->|fast path| RU
  Q --> API[HTTP API · panel · widget · React hooks]
```

## The write path

Everything that writes events — the HTTP routes, the in-process `track()` / `identify()` / … calls,
the CLI importer — goes through one function, `events.ingest(messages, meta)`
([Ingest](./INGEST.md)):

1. **Write key → project** (cached 30 s), size limits (500 KB per batch, 32 KB per message).
2. **Normalize** each Segment message: type, required ids, `distinctId = userId ?? anonymousId`,
   a deterministic `messageId` when absent, clock-skew correction from `sentAt`, the raw IP taken
   out of `context`.
3. **Tracking plan** (optional, [ADR 0011](./ADR/0011-tracking-plan.md)): unknown events and
   schema violations are allowed, flagged or rejected per message.
4. **Bots** dropped (or kept and flagged), **geo** looked up, the **IP** hashed with a daily salt,
   dropped or kept per project.
5. **`before("ingest")`** hooks see the batch and may veto it.
6. **Identity** (serialized per project): each message's ids are mapped to a person; `identify`
   and `alias` may tie an anonymous person to a user ([Identity](./IDENTITY.md)). `group` upserts
   the account; each event gets its `groupId`.
7. **`insertEvents`**: one row per message, idempotent by `(project, messageId)`; the daily rollups
   are updated in the same transaction.
8. **`after("ingest")`** hooks get the stored events — the bridges fan them out
   ([Ecosystem](./ECOSYSTEM.md)).

One bad message never fails a batch (it is listed in `rejected`), as with Segment.

## Events are immutable; identity is resolved at query time

An event row keeps the `distinct_id` it arrived with, forever. Who that id **is** lives in a merge
table, `identities (project, distinct_id) → person_id`. When an anonymous visitor signs up,
`identify` re-points the visitor's row to the user's person; it does not rewrite a single event.
Every report joins through `identities`, so a merge changes every past report at once, and a GDPR
erase is a delete by person ([ADR 0004](./ADR/0004-identity.md)).

The engine owns the **rules** (who merges into whom, when a merge is refused); a store owns the
**mechanics** (`ensurePerson` is insert-if-absent on a unique key, a merge is an idempotent
re-point).

## The read path

`events.query.*` validates a query (limits → `ReportLimitError`, malformed → `ValidationError`) and
hands it to the store. The memory store computes reports with the **reference implementation**
(`src/reports/reference.ts`) — the specification. The Postgres and SQLite stores compile the same
semantics to bounded SQL: window functions for funnel chains, CTE chains for retention, a
`COUNT(DISTINCT …)` over the identity join for uniques, and the rollup table for the default
"events per day" charts. A conformance suite with hand-computed fixtures runs on every store
([Reports](./REPORTS.md), [Event stores](./STORE.md)).

## Two stores ([ADR 0002](./ADR/0002-where-state-lives.md))

| Where                          | What                                                  | Why                                                  |
| ------------------------------ | ----------------------------------------------------- | ---------------------------------------------------- |
| **Event store** (`EventStore`) | events, identities, persons, groups, members, rollups | reports join them in SQL: they must share a database |
| **Kit KV storage** (`evt/…`)   | projects, write keys                                  | small config, any of the family's ten drivers        |
| **Code**                       | static projects, the tracking plan, hooks             | versioned with your app                              |

`store.kv()` puts the config on the same database as the events, so one connection string is
enough ([Storage](./STORAGE.md)).

## Who sees what

| Caller                         | Authenticated by                                  | Can                                                                     |
| ------------------------------ | ------------------------------------------------- | ----------------------------------------------------------------------- |
| A Segment SDK                  | a **write key** (public, per project)             | ingest into that project — nothing else                                 |
| An operator in the panel / API | your `auth` provider + `authorization` (kit)      | the actions their role allows ([Authorization](./AUTHORIZATION.md))     |
| A customer in the widget       | a **viewer token** (`evt_…`, HMAC, minted by you) | read one project, force-scoped to their account ([Widget](./WIDGET.md)) |
| Your code                      | it is your process                                | everything (`readonly: true` to forbid writes)                          |

## Built on the family

Nothing here is reimplemented:

- **`@xtandard/kit`** owns the KV storage drivers and their conformance suite, the hooks runner,
  the panel handler, router and OpenAPI, the framework adapters' plumbing, auth / authorization,
  scoped tokens (viewer tokens), the admin UI shell, the CLI plumbing and the build, site and CI
  tooling.
- **`@xtandard/lib`** owns the property-filter AST (`/filters`), ULIDs and pagination helpers.

## Package layout

One package, subpath exports ([ADR 0001](./ADR/0001-single-package-subpath-exports.md)):

| Subpath                                                                                                                                                                                       | Contents                                                                                     |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `@xtandard/events`                                                                                                                                                                            | `createEvents`, the data model, the store port, ingest helpers, hooks, errors, viewer tokens |
| `/catalog`                                                                                                                                                                                    | `defineCatalog` — the tracking plan, browser-safe ([Tracking plan](./TRACKING_PLAN.md))      |
| `/store/memory`, `/store/postgres`, `/store/sqlite`, `/store/duckdb`, `/store/mysql`, `/store/timescale`, `/store/clickhouse`, `/store/mongodb`, `/store/tinybird`, `/store/analytics-engine` | event stores ([Event stores](./STORE.md))                                                    |
| `/storage/*`, `/drizzle/*`                                                                                                                                                                    | config storage drivers and Drizzle KV tables ([Storage](./STORAGE.md))                       |
| `/bun`, `/elysia`, `/elysia2`, `/express`, `/hono`, `/next`                                                                                                                                   | ingest + API + panel adapters ([Adapters](./ADAPTERS.md))                                    |
| `/auth/*`, `/authorization/*`                                                                                                                                                                 | panel auth and authorization ([Authorization](./AUTHORIZATION.md))                           |
| `/react`, `/react/embed`, `/react/styles.css`                                                                                                                                                 | data hooks ([React](./REACT.md)); the embedded dashboard and widget ([UI](./UI.md))          |
| `/ui/*`                                                                                                                                                                                       | the built admin SPA the adapters serve                                                       |
| `/bridges/audit`, `/bridges/webhooks`, `/bridges/flags`                                                                                                                                       | sibling bridges ([Ecosystem](./ECOSYSTEM.md))                                                |
| `/hooks/log`                                                                                                                                                                                  | a logging hook ([Hooks](./HOOKS.md))                                                         |
| `/testing`                                                                                                                                                                                    | the event-store conformance suite and report fixtures ([Testing](./TESTING.md))              |

The `xtandard-events` CLI and the Docker image run the same handler ([Deployment](./DEPLOYMENT.md)).

<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/xantiagoma/xtandard-events/main/docs/assets/lockup-horizontal-dark.svg" />
  <img src="https://raw.githubusercontent.com/xantiagoma/xtandard-events/main/docs/assets/lockup-horizontal-light.svg" alt="xtandard-events" width="560" />
</picture>

**Event tracking and product analytics for TypeScript apps — as a library.**

Accept the Segment protocol from the SDKs you already use, resolve anonymous visitors into users and
accounts, and answer trends, funnels, retention and timelines with SQL on the Postgres or SQLite you
already run. An admin panel, React hooks and a per-tenant widget included. Your database, your
process — no analytics service to run or pay per event.

[![CI](https://github.com/xantiagoma/xtandard-events/actions/workflows/ci.yml/badge.svg)](https://github.com/xantiagoma/xtandard-events/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/%40xtandard%2Fevents)](https://www.npmjs.com/package/@xtandard/events)
[![license](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)
[![docs](https://img.shields.io/badge/docs-me.xantiagoma.com-a3e635)](https://me.xantiagoma.com/xtandard-events/)

**Documentation: [me.xantiagoma.com/xtandard-events](https://me.xantiagoma.com/xtandard-events/)** — guides and the full API reference.

</div>

> Events are immutable; identity is resolved at query time. When an anonymous visitor signs up,
> one row of a merge table moves — and every past report counts their earlier visits for them.

## Contents

- [Why another analytics tool?](#why-another-analytics-tool)
- [Quick start](#quick-start)
- [Features](#features)
- [Reports](#reports)
- [Identity](#identity)
- [Event stores](#event-stores)
- [Admin panel and widget](#admin-panel-and-widget)
- [React](#react)
- [Ecosystem bridges](#ecosystem-bridges)
- [CLI and Docker](#cli-and-docker)
- [Subpath exports](#subpath-exports)
- [Documentation](#documentation)
- [Project status](#project-status)
- [The xtandard ecosystem](#the-xtandard-ecosystem)
- [License](#license)

## Why another analytics tool?

Mixpanel and Amplitude are hosted-only and priced per event; Segment is a pipeline, not a place to
ask questions. The open-source platforms are services to operate — usually with Kafka and
ClickHouse — and the complete ones are open-core, ELv2, source-available or AGPL. Umami is a great
website-analytics app but has no Segment ingest and no accounts; Jitsu speaks Segment but has no
reports; drizzle-cube computes funnels over your Drizzle tables but has no ingest, identity or
timelines ([research](./docs/research/landscape.md)).

`@xtandard/events` is the missing piece: **Segment-compatible ingest inside your own process**,
**identity resolution for users and accounts**, and **trends, funnels, retention and timelines as
bounded SQL on your own database** — with an admin panel, React hooks and a widget that shows each of
your customers their own usage. It is a product-analytics core for apps that already have a
database, not a warehouse: session replay, autocapture and columnar engines stay out of scope
([non-goals](./docs/ADR/0012-non-goals.md)).

## Quick start

```sh
bun add @xtandard/events drizzle-orm   # or npm i / pnpm add
```

```ts
// server.ts — Bun, SQLite, the panel and the ingest API on one port
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { createEvents } from "@xtandard/events";
import { eventsPanel } from "@xtandard/events/bun";
import { createSqliteEventStore } from "@xtandard/events/store/sqlite";

const store = createSqliteEventStore({ db: drizzle(new Database("events.db")) });
await store.migrate();

export const events = createEvents({
  store,
  storage: store.kv(), // projects and write keys in the same database
  projects: [{ id: "default", writeKeys: ["wk_dev"] }],
});

const panel = eventsPanel({ events, basePath: "/events" }); // add `auth` before you deploy
Bun.serve({ port: 3000, routes: { "/events": panel.fetch, "/events/*": panel.fetch } });

// Track from the server …
await events.track({ userId: "u1", event: "Signed Up", properties: { plan: "pro" } });
```

```ts
// … or from anything that speaks Segment: the official SDKs, pointed at your host
import { Analytics } from "@segment/analytics-node";

const analytics = new Analytics({
  writeKey: "wk_dev",
  host: "http://localhost:3000",
  path: "/events/v1/batch",
});
analytics.identify({ userId: "u1", traits: { email: "ana@example.com" } });
analytics.track({ userId: "u1", event: "Order Completed", properties: { total: 42 } });
await analytics.closeAndFlush();
```

```html
<!-- analytics.js in the browser: the settings endpoint tells it where to send -->
<script type="module">
  import { AnalyticsBrowser } from "https://esm.sh/@segment/analytics-next";
  const analytics = AnalyticsBrowser.load({
    writeKey: "wk_dev",
    cdnURL: "http://localhost:3000/events",
  });
  analytics.page();
</script>
```

Open `http://localhost:3000/events`, or ask in code:

```ts
const funnel = await events.query.funnel({
  project: "default",
  from: "2026-12-01",
  to: "2026-12-15",
  steps: [{ event: "Signed Up" }, { event: "Order Completed" }],
});
funnel.overall.steps; // [{ label: "Signed Up", count, conversion: 1, … }, { label: "Order Completed", count, conversion, avgSecondsFromPrevious }]
```

Full walkthrough: [Getting started](./docs/GETTING_STARTED.md).

## Features

- **Segment-compatible ingest** — `/v1/batch`, the six per-call routes, analytics.js' short routes,
  the beacon and the settings endpoint; write keys per project; the real `@segment/analytics-node`
  and `@segment/analytics-next` work unchanged. Idempotent by `messageId`, clock-skew corrected,
  one bad message never fails a batch. → [Ingest](./docs/INGEST.md)
- **Identity** — anonymous ids, users and accounts (Segment groups) resolved through a merge table at
  query time; identified people are never merged by accident. → [Identity](./docs/IDENTITY.md)
- **Reports** — trends (`total`, `uniques`, `sum`, breakdowns), funnels (2–6 steps, in order or
  any order, conversion window, time to convert), retention cohorts, paths (what happens after or
  before an event, as a Sankey) and per-person / per-account timelines, per person or per account;
  every report narrows to a saved cohort ("did X 3 times in 30 days", traits).
  → [Reports](./docs/REPORTS.md)
- **Your database** — Postgres (node-postgres, postgres.js, PGlite, Bun SQL) or SQLite (bun:sqlite,
  better-sqlite3, libsql / Turso) through Drizzle; plain tables you can query with SQL, BI tools or
  agents. → [Event stores](./docs/STORE.md) · [Export](./docs/EXPORT.md)
- **Privacy by default** — IPs hashed with a daily salt (or dropped, or kept, per project), bots
  dropped, geo from your edge's headers, GDPR export and erase per person (rollups included).
- **Tracking plan** — event names and properties typed from any Standard Schema; unknown events and
  violations allowed, flagged or rejected at ingest. → [Tracking plan](./docs/TRACKING_PLAN.md)
- **Admin panel** — Insights, Funnels, Retention, Experiments, People, Accounts, Live and Projects, on the
  family's admin shell, mounted with one line per framework. → [UI](./docs/UI.md)
- **Per-tenant widget** — show each customer their own usage with a scoped viewer token, no panel
  accounts for them. → [Widget](./docs/WIDGET.md)
- **Hooks and bridges** — `before` (veto) / `after` around ingest, merges, erasure and config; audit
  logs, webhooks destinations and flag experiments. → [Hooks](./docs/HOOKS.md) ·
  [Ecosystem](./docs/ECOSYSTEM.md)
- **The memory store is the spec** — every report has a reference implementation; every store passes
  a conformance suite with hand-computed expected results, exported for your own stores.
  → [Testing](./docs/TESTING.md)

## Reports

```ts
// Daily unique users by plan
await events.query.trends({
  project: "default",
  from: "2026-12-01",
  to: "2026-12-15",
  interval: "day",
  series: [{ event: "$any", math: "uniques" }],
  breakdown: { field: "properties.plan" },
});

// Weekly retention of December's sign-ups
await events.query.retention({
  project: "default",
  from: "2026-12-01",
  to: "2027-01-01",
  interval: "week",
  startEvent: "Signed Up",
});

// Everything one account did, newest first
await events.groups.timeline({ project: "default", groupId: "acme" });
```

Day / ISO week buckets in any IANA time zone (per project or per query, DST-aware; UTC by
default); `uniques` totals are distinct over the range; funnels pick each person's
deepest chain within the window; retention cohorts by first seen or first occurrence of an event.
The default "events per day" charts come from rollups written at ingest. → [Reports](./docs/REPORTS.md)

## Identity

```ts
await events.page({ anonymousId: "a1", name: "Pricing" }); // an anonymous visitor
await events.identify({ anonymousId: "a1", userId: "u1", traits: { email: "ana@example.com" } });
await events.group({ userId: "u1", groupId: "acme", traits: { name: "Acme Inc." } });
// u1's timeline now starts with the anonymous Pricing view, and acme's reports include it.
```

Each event keeps the id it arrived with; the `identities` table maps ids to persons. `identify` and
`alias` tie an anonymous person to a user by re-pointing rows of that table — never by rewriting
events — and two identified people are never merged implicitly (a shared laptop stays two people).
Accounts are Segment groups: each event carries its account, so any report can count accounts
instead of people. → [Identity](./docs/IDENTITY.md)

## Event stores

| Subpath                                   | Factory                                                       | Runs on                                                                  |
| ----------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `@xtandard/events/store/postgres`         | `createPostgresEventStore({ db })`                            | any Drizzle `pg-core` db: node-postgres, postgres.js, PGlite, Bun SQL    |
| `@xtandard/events/store/sqlite`           | `createSqliteEventStore({ db })`                              | any Drizzle `sqlite-core` db: bun:sqlite, better-sqlite3, libsql / Turso |
| `@xtandard/events/store/mysql`            | `createMysqlEventStore({ db })`                               | a Drizzle `mysql-core` db (mysql2) on MySQL 8.0+ or MariaDB 10.6+        |
| `@xtandard/events/store/timescale`        | `createTimescaleEventStore({ db })`                           | TimescaleDB: the Postgres store with events as a hypertable              |
| `@xtandard/events/store/duckdb`           | `createDuckdbEventStore({ path })`                            | in-process DuckDB (`@duckdb/node-api`), Parquet export / import          |
| `@xtandard/events/store/clickhouse`       | `createClickhouseEventStore({ url })`                         | ClickHouse over its HTTP interface (`fetch`, no driver), 23.3+ / Cloud   |
| `@xtandard/events/store/mongodb`          | `createMongoEventStore({ db })`                               | MongoDB 6.0+ (`mongodb` driver), every report an aggregation pipeline    |
| `@xtandard/events/store/memory`           | `createMemoryEventStore()`                                    | tests, demos — the reference implementation                              |
| `@xtandard/events/store/tinybird`         | `createTinybirdEventStore({ token, companion })`              | Tinybird (Events + Query APIs); identities in a companion store          |
| `@xtandard/events/store/analytics-engine` | `createAnalyticsEngineEventStore({ datasetName, companion })` | Workers Analytics Engine: sampled, trends + timelines only               |

`migrate()` creates the tables (or take the Drizzle schemas into drizzle-kit; MongoDB: the
indexes); `store.kv()` keeps project config on the same database. Projects and write keys can also live on any of the family's
ten KV drivers (`@xtandard/events/storage/*`). → [Event stores](./docs/STORE.md) ·
[Storage](./docs/STORAGE.md)

## Admin panel and widget

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/xantiagoma/xtandard-events/main/docs/assets/screenshots/ui-insights-dark.png" />
  <img src="https://raw.githubusercontent.com/xantiagoma/xtandard-events/main/docs/assets/screenshots/ui-insights-light.png" alt="Admin panel, Insights: daily events of several series as a line chart with a breakdown table" width="800" />
</picture>

Insights, Funnels, Retention, People (with timelines), Accounts, a Live stream, and Projects with
their write keys. Mount it with one line per framework (Bun, Elysia 1 and 2, Express, Hono,
Next.js) — the same handler serves the Segment ingest routes and the query API — or embed it in your
React app with `<EventsDashboard>`.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/xantiagoma/xtandard-events/main/docs/assets/screenshots/ui-widget-dark.png" />
  <img src="https://raw.githubusercontent.com/xantiagoma/xtandard-events/main/docs/assets/screenshots/ui-widget-light.png" alt="The per-tenant widget: one customer's own usage, scoped by a viewer token" width="800" />
</picture>

The **widget** shows each of your customers their own usage inside your product: mint a viewer
token for their account on your server, render `<EventsWidget token={token} />`. The scoping is the
server's — every query a viewer makes is filtered to their account. → [UI](./docs/UI.md) ·
[Widget](./docs/WIDGET.md) · [HTTP API](./docs/HTTP_API.md) · [Authorization](./docs/AUTHORIZATION.md)

## React

```tsx
import { EventsProvider, useTrends } from "@xtandard/events/react";

function SignupsChart() {
  const { data, loading } = useTrends({
    from: "2026-12-01",
    to: "2026-12-15",
    interval: "day",
    series: [{ event: "Signed Up", math: "total" }],
  });
  return loading ? <Spinner /> : <MyChart lines={data!.lines} />;
}

<EventsProvider apiBaseUrl="/events" project="default">
  <SignupsChart />
</EventsProvider>;
```

`useTrends`, `useFunnel`, `useRetention`, `useTimeline`, `usePerson`, `useGroup`, `useEventNames`:
plain React, no data-fetching library, SSR-safe, and they take a viewer token for per-tenant
charts. → [React](./docs/REACT.md)

## Ecosystem bridges

```ts
import { auditHooks } from "@xtandard/events/bridges/audit";
import { webhooksHooks } from "@xtandard/events/bridges/webhooks";
import { flagsExposureTracker, experimentReport } from "@xtandard/events/bridges/flags";
import { entitlementsMeter } from "@xtandard/events/bridges/entitlements";
import { linksAnalyticsSink } from "@xtandard/events/bridges/links";

createEvents({
  store,
  hooks: [
    auditHooks(audit), // GDPR erase / export, merges, key changes → @xtandard/audit
    webhooksHooks(webhooks, {
      application: "my-app",
      destinations: [{ name: "crm", events: ["Signed Up"], format: "segment", batch: true }],
    }),
    entitlementsMeter(entitlements, {
      meters: { "api.calls": { event: "API Called", subject: (e) => e.groupId } },
    }),
  ],
});
createOpenFeatureProvider({ storage, onEvaluation: flagsExposureTracker(events) }); // exposures
const report = await experimentReport(events, {
  flag: "new-checkout",
  conversion: "Order Completed",
  from,
  to,
}); // lift, intervals, p-values, sample size
createLinksCore({ storage, analytics: linksAnalyticsSink(events) }); // link clicks in the same store
```

Structural types only — events never imports a sibling at runtime. → [Ecosystem](./docs/ECOSYSTEM.md)

## CLI and Docker

```sh
npx @xtandard/events serve --port 3000 --store sqlite:./events.db   # ingest + API + panel, no code
xtandard-events import --format segment ./segment-export.ndjson --project app   # move a Segment export in
xtandard-events export --project app --from 2026-11-01 --to 2026-12-01 --out nov.ndjson
xtandard-events keys create --project app --label web
```

`serve`, `import` (Segment and Jitsu dumps), `export` (NDJSON), `projects`, `keys` and `migrate` work
on the same database as your app (`--store memory | sqlite:<file> | postgres:<url>`); the Docker
image serves the panel, the API and ingest. → [CLI](./docs/CLI.md) · [Deployment](./docs/DEPLOYMENT.md)

## Subpath exports

| Import                                                               | What                                                                                         |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `@xtandard/events`                                                   | `createEvents`, the data model, the store port, ingest helpers, hooks, errors, viewer tokens |
| `@xtandard/events/catalog`                                           | `defineCatalog` — the tracking plan (browser-safe)                                           |
| `@xtandard/events/store/{memory,postgres,sqlite}`                    | event stores                                                                                 |
| `@xtandard/events/storage/*` · `/drizzle/*`                          | config storage drivers and Drizzle KV tables                                                 |
| `@xtandard/events/{bun,elysia,elysia2,express,hono,next}`            | ingest + query API + admin panel                                                             |
| `@xtandard/events/auth/{none,basic,delegated}` · `/authorization/*`  | panel auth and authorization                                                                 |
| `@xtandard/events/react` · `/react/embed` · `/react/styles.css`      | data hooks; `<EventsDashboard>` and `<EventsWidget>`                                         |
| `@xtandard/events/bridges/{audit,webhooks,flags,entitlements,links}` | bridges to `@xtandard/audit`, `/webhooks`, `/flags`, `/entitlements` and `/links`            |
| `@xtandard/events/hooks/log`                                         | a logging hook                                                                               |
| `@xtandard/events/testing`                                           | the event-store conformance suite and hand-computed report fixtures                          |

The `xtandard-events` bin is the CLI.

## Documentation

[Getting started](./docs/GETTING_STARTED.md) · [Ingest](./docs/INGEST.md) ·
[Identity](./docs/IDENTITY.md) · [Reports](./docs/REPORTS.md) · [Event stores](./docs/STORE.md) ·
[Export](./docs/EXPORT.md) · [Tracking plan](./docs/TRACKING_PLAN.md) · [Storage](./docs/STORAGE.md) ·
[Hooks](./docs/HOOKS.md) · [Ecosystem](./docs/ECOSYSTEM.md) · [HTTP API](./docs/HTTP_API.md) ·
[Adapters](./docs/ADAPTERS.md) · [Authorization](./docs/AUTHORIZATION.md) · [UI](./docs/UI.md) ·
[Widget](./docs/WIDGET.md) · [React](./docs/REACT.md) · [CLI](./docs/CLI.md) ·
[Deployment](./docs/DEPLOYMENT.md) · [Architecture](./docs/ARCHITECTURE.md) ·
[Examples](./examples/README.md) · [Testing](./docs/TESTING.md) · [Releases](./docs/RELEASES.md) · [Brand](./docs/BRAND.md) ·
[Decisions (ADRs)](./docs/ADR/README.md)

## Project status

`0.x` (ZeroVer): the API is stabilizing; minor versions may break, patches don't. See the
[CHANGELOG](./CHANGELOG.md).

## The xtandard ecosystem

`@xtandard/events` is one of a family of open-source, MIT-licensed projects that share the xtandard name. They are independent of each other: use any of them on its own. The products share their building blocks through `@xtandard/kit`, a regular dependency you never install or configure yourself.

| Project                               | What it is                                                                                                                                                                                                                                                          | Links                                                                                                                                                                                  |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`@xtandard/events`** (this package) | Event tracking and product analytics for TypeScript apps as a library: a Segment-compatible ingest API, identity resolution for users and accounts, trends, funnels, retention and timelines on your own Postgres or SQLite, an admin panel and a per-tenant widget | [Docs](https://me.xantiagoma.com/xtandard-events/) · [GitHub](https://github.com/xantiagoma/xtandard-events) · [npm](https://www.npmjs.com/package/@xtandard/events)                   |
| **`@xtandard/lib`**                   | Lightweight, type-safe TypeScript utilities with a zero-dependency core                                                                                                                                                                                             | [Docs](https://me.xantiagoma.com/xtandard/) · [GitHub](https://github.com/xantiagoma/xtandard) · [npm](https://www.npmjs.com/package/@xtandard/lib)                                    |
| **`@xtandard/kit`**                   | The shared building blocks of the xtandard products: storage drivers and conformance suite, auth, HTTP plumbing, adapters, admin shell and tooling                                                                                                                  | [Docs](https://me.xantiagoma.com/xtandard-kit/) · [GitHub](https://github.com/xantiagoma/xtandard-kit) · [npm](https://www.npmjs.com/package/@xtandard/kit)                            |
| **`@xtandard/flags`**                 | A self-hosted, embeddable, OpenFeature-compatible feature-flag control plane with pluggable storage                                                                                                                                                                 | [Docs](https://me.xantiagoma.com/xtandard-flags/) · [GitHub](https://github.com/xantiagoma/xtandard-flags) · [npm](https://www.npmjs.com/package/@xtandard/flags)                      |
| **`@xtandard/webhooks`**              | A self-hosted, embeddable, Standard Webhooks-compliant outbound-webhooks control plane: a Svix alternative as a library                                                                                                                                             | [Docs](https://me.xantiagoma.com/xtandard-webhooks/) · [GitHub](https://github.com/xantiagoma/xtandard-webhooks) · [npm](https://www.npmjs.com/package/@xtandard/webhooks)             |
| **`@xtandard/audit`**                 | A self-hosted, embeddable, tamper-evident audit-log control plane for B2B SaaS: a WorkOS Audit Logs alternative as a library                                                                                                                                        | [Docs](https://me.xantiagoma.com/xtandard-audit/) · [GitHub](https://github.com/xantiagoma/xtandard-audit) · [npm](https://www.npmjs.com/package/@xtandard/audit)                      |
| **`@xtandard/links`**                 | Self-hosted, embeddable branded short links with click analytics, conversion attribution and deep links: a Dub / Bitly alternative as a library                                                                                                                     | [Docs](https://me.xantiagoma.com/xtandard-links/) · [GitHub](https://github.com/xantiagoma/xtandard-links) · [npm](https://www.npmjs.com/package/@xtandard/links)                      |
| **`@xtandard/entitlements`**          | Plans, entitlements and usage metering for TypeScript apps as a library: pricing in code, feature gates, atomic usage counters, billing-provider sync, an admin UI and a customer usage portal                                                                      | [Docs](https://me.xantiagoma.com/xtandard-entitlements/) · [GitHub](https://github.com/xantiagoma/xtandard-entitlements) · [npm](https://www.npmjs.com/package/@xtandard/entitlements) |
| **`@xtandard/permissions`**           | Roles, per-user permission grants and relationships (ReBAC) for TypeScript apps as a library: a typed catalog in code, checks with `@xtandard/lib/policy`, any storage, an admin panel and a better-auth plugin                                                     | [Docs](https://me.xantiagoma.com/xtandard-permissions/) · [GitHub](https://github.com/xantiagoma/xtandard-permissions) · [npm](https://www.npmjs.com/package/@xtandard/permissions)    |
| **`@xtandard/xyte`**                  | A Zyte API-compatible `/v1/extract` client and server that runs on any proxy provider, or none                                                                                                                                                                      | [Docs](https://me.xantiagoma.com/xyte/) · [GitHub](https://github.com/xantiagoma/xyte) · [npm](https://www.npmjs.com/package/@xtandard/xyte)                                           |
| **xtandard-image**                    | A self-hosted image and video processing server in Go and libvips: imgproxy-compatible URLs plus the imgix, Cloudinary, ImageKit, Cloudflare and Thumbor dialects, with a TypeScript client (`@xtandard/image`)                                                     | [Docs](https://me.xantiagoma.com/xtandard-image/) · [GitHub](https://github.com/xantiagoma/xtandard-image) · [npm](https://www.npmjs.com/package/@xtandard/image)                      |

### Related

- [drizzle-cursor](https://github.com/xantiagoma/drizzle-cursor): cursor-based pagination for Drizzle ORM
- [drizzle-audit](https://github.com/xantiagoma/drizzle-audit): configurable audit logging for Drizzle ORM

## License

[MIT](./LICENSE)

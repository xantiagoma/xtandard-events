# Changelog

All notable changes to `@xtandard/events`. Versions follow ZeroVer (`0.x`); entries are generated
from conventional commits with `changelogen` (see [Releases](./docs/RELEASES.md)).

## Unreleased — v0.1.0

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
- **docs:** README, guides, ADRs 0001–0012, runnable examples and the documentation site.

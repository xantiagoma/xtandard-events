# Mission: `@xtandard/events`

You are the **lead** for a new product in the xtandard ecosystem: **embeddable event tracking and
product analytics as a library**. It is a Segment / Mixpanel / Amplitude-style product that a
TypeScript app runs inside its own process and database:

- Segment-compatible ingest;
- identity resolution for users and accounts;
- reports: trends, funnels, retention, timelines;
- an embeddable React dashboard and a per-tenant widget.

It has the shape of its siblings `@xtandard/flags`, `@xtandard/webhooks`, `@xtandard/audit`,
`@xtandard/links`, `@xtandard/entitlements` and `@xtandard/permissions`.

You own it end to end: design, implementation, tests, docs, docs site, CI/CD and release prep.
**Do not stop until the Definition of Done is met.**

Your coordinator is the hc terminal **`t1r`**:

- Report with `hc send t1r "…"`. Its messages arrive tagged `<hc from="t1r …">`.
- Keep this file unedited. Your plan goes in `PLAN.md`, progress in `WORKLOG.md`.

**Read first, fully:** `/Users/santi/Projects/xtandard-missions/ecosystem-lead-rules.md`. It covers how
to work: team, rules, reporting and the Definition of Done. In it, use these names:

- `<name>` = `events`;
- package `@xtandard/events`;
- repo `xantiagoma/xtandard-events`;
- docs at `https://me.xantiagoma.com/xtandard-events/`.

Where this mission differs from that file, the mission wins.

`/Users/santi/Projects/xtandard-permissions` is the newest sibling and the best reference for how a
product is built on the kit today, including its release workflow (trusted publishing, `--no-github`)
and site.

## Research gate: already passed

The verdict is BUILD. Read it in full: `/Users/santi/Projects/xtandard-missions/research/analytics.md`.
It has the landscape, feasibility per report, takeaways to borrow, and the 0.1 scope.

- Copy it to `docs/research/landscape.md` (adjust headings if needed) and commit it.
- **Before kickoff, re-check drizzle-cube** (`cliftonc/drizzle-cube`). If it has added an events or
  identity module since the research, report to t1r before designing.

## Privacy (hard rule)

The repo is public. Never name, describe or link the user's private apps in code, docs, commits, PRs,
issues, changelog or the site.

## Building blocks

- **`@xtandard/kit`** (`/Users/santi/Projects/xtandard-kit`, on npm `^0.1`) is how products are built.
  It provides:
  - storage drivers and the conformance suite;
  - auth and authorization providers;
  - hooks and tokens (scoped viewer tokens for the widget);
  - panel, router and OpenAPI;
  - framework adapters;
  - CLI and the admin-UI shell/embed;
  - build and site tooling, and reusable workflows.

  Read its `CLAUDE.md` and `docs/REPORT.md`. Build on it the way the siblings do; never copy kit code.
  If the kit lacks something generic, propose a kit PR to t1r instead of forking it.
- **`@xtandard/lib`** (npm `^0.9`): use what fits.
  - Pagination and keyset helpers for event lists.
  - `/filters` for property filters (the portable AST renders to Drizzle, SQL and memory).
  - `/temporal` for periods.
  - `/policy` if useful.
- **An event-store port, separate from the kit KV contract.** KV can't answer funnels.
  - It needs its own conformance suite.
  - Follow the `AnalyticsSink` pattern from `@xtandard/links`: a port with capability flags.
  - **0.1 stores:** Drizzle Postgres, Drizzle SQLite (plus libsql if cheap) and memory, with ingest-time
    daily rollups.
  - Keep simple state (projects, write keys, persons, groups) on kit storage where it fits; decide in
    an ADR.
  - **0.2 stores:** DuckDB (in-process) and ClickHouse, behind capability flags.

## What to build (0.1 scope; refine in PLAN.md + ADRs)

- **Core:** `createEvents({ store, … })` with in-process `track`, `identify`, `page`, `screen`,
  `group` and `alias`, plus `query.*` for reports. An optional typed event catalog / tracking plan with
  schema validation.
- **Ingest:** a mountable Segment-compatible HTTP API on the kit adapters.
  - Routes: `/v1/batch`, the per-call routes, beacon `/v1/b`, and `/v1/projects/:writeKey/settings`
    (so analytics.js loads settings from it).
  - The write key goes in HTTP Basic auth, as Segment does. Write keys are per project or tenant.
  - Idempotent by `messageId`.
  - Clock-skew correction (`sentAt` vs `receivedAt`).
  - Bot filtering.
  - IP handling: a geo port, and modes to hash or drop the IP (reuse the approach in links).
  - **Verify that the real `@segment/analytics-next` / `analytics-node` SDKs work against it**, in a
    test.
- **Identity:**
  - persons;
  - a distinct-id merge table (`identify` / `alias`, anonymousId → userId);
  - groups and accounts with traits;
  - GDPR delete and export by person.
  - Events are stored immutably; `person_id` is resolved through the merge table at query time.
- **Reports (on Postgres and SQLite):**
  - trends (count, uniques, sum of a property; day or week; one breakdown);
  - funnels (ordered steps, conversion window);
  - retention (first-seen cohort);
  - person and account timelines.

  Bound them by date range and step count. Saved cohorts and paths are later.
- **HTTP query API + OpenAPI** through the kit router.
- **UI:**
  - an embeddable React dashboard on the kit admin shell: insights, funnel, retention, people and
    accounts, a live event stream, projects and write keys;
  - a per-tenant **widget** with scoped viewer tokens, so a SaaS can show its customers their own usage;
  - React hooks for apps.
- **Raw events stay exportable:** NDJSON export (Parquet later). Document SQL access for BI and agents.
- **Bridges and ecosystem:** design them, and document them in docs even where they ship in 0.2.
  - destinations fan-out via `@xtandard/webhooks`;
  - `@xtandard/flags` exposures (`Experiment Viewed`) → a variant funnel for A/B results;
  - `@xtandard/entitlements` metering fed from events;
  - `@xtandard/links` clicks written to the same store;
  - admin actions (deletes, merges) into `@xtandard/audit`.
- **CLI** (`serve`, `import` from Segment or Jitsu JSON, `export`), a **Docker image** and
  **examples**, like the siblings.
- **Non-goals:** session replay, heatmaps, our own autocapture SDK (use the existing Segment, RudderStack
  or Jitsu clients), a warehouse ELT product, a hosted service.

## Machine load (the machine has been overloaded before)

- At most 3 workers at a time.
- Run heavy jobs (full test suites, builds, docs builds, Docker-backed conformance) through
  `/Users/santi/Projects/xtandard-missions/heavy.sh <command…>`.
- Never run `find /` or other whole-disk scans. Stop Docker containers you start.
- After the local gate has passed, push with `--no-verify`.

## Release (differs from the shared rules)

The release workflow uses npm trusted publishing, like permissions:

- `repository.url` set;
- changelogen with `--no-github --no-open`;
- the GitHub release created by the workflow from the CHANGELOG.

The first npm publish of a new package needs the user's 2FA. **t1r does it.** When everything is ready,
send `READY TO PUBLISH` with the version and the exact workflow file name. Do not publish yourself.

## Definition of Done

As in `ecosystem-lead-rules.md`, plus all of these:

- built on `@xtandard/kit` (no copied infrastructure);
- event-store conformance green on every 0.1 store;
- a real Segment SDK tested end to end against the ingest API;
- funnels, retention and trends tested against known fixtures on Postgres and SQLite;
- the ecosystem-table additions listed for the siblings: xtandard, flags, webhooks, audit, links,
  entitlements, permissions, xyte, xtandard-image, drizzle-audit and drizzle-cursor, plus the user's
  profile README and personal site.

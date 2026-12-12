# Examples

Each example is a small, standalone project with a README and a `src/demo.ts` that exercises it end
to end and exits 0. They share one dataset — [`shared/data.ts`](./shared/data.ts): a fortnight of
Segment messages from three people in two accounts —

| Person | Account  | What they do                                                                       |
| ------ | -------- | ---------------------------------------------------------------------------------- |
| Ana    | `acme`   | Lands anonymously (`anon-ana`), identifies, signs up on **pro**, orders twice (50) |
| Ben    | `acme`   | Signs up on **free**, comes back a week later                                      |
| Cleo   | `globex` | Signs up on **free**, orders once (50)                                             |

— so every report has a hand-checkable answer (3 sign-ups, a 3 → 2 funnel, 100 in revenue, a
week-1 cohort of 3 → 2). The server examples share the engine and panel options
([`shared/app.ts`](./shared/app.ts): one project, one write key, operators `admin` / `admin` and
`viewer` / `viewer` with the default roles, a viewer-token secret).

| Example                                   | What it shows                                                                                                         |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| [`bun/`](./bun)                           | No framework: `Bun.serve` routes → `eventsPanel(…).fetch` at `/events`.                                               |
| [`hono/`](./hono)                         | `app.route("/events", eventsPanel(…))`.                                                                               |
| [`express/`](./express)                   | `app.use("/events", eventsPanel(…))`, mounted **before** the body parser.                                             |
| [`elysia/`](./elysia)                     | The `eventsElysia` plugin; your own route tracking through the decorated engine.                                      |
| [`next/`](./next)                         | Next.js App Router: a `toNextHandler` catch-all, tracking from a route handler, a server component reading data.      |
| [`segment-node/`](./segment-node)         | The official `@segment/analytics-node` SDK against your server: identify, group, track, read back.                    |
| [`browser/`](./browser)                   | The official analytics.js in a page: settings and events from your server.                                            |
| [`widget/`](./widget)                     | A host page with `<EventsWidget>` and a per-account viewer token minted by the host's own route.                      |
| [`postgres/`](./postgres)                 | The Drizzle Postgres store on PGlite: migrations, every report, the same numbers in plain SQL, a GDPR erase.          |
| [`mysql/`](./mysql)                       | The Drizzle MySQL / MariaDB store on `MYSQL_URL`: every report, plain SQL with `JSON_EXTRACT`, a GDPR erase.          |
| [`timescale/`](./timescale)               | The TimescaleDB store (events hypertable) on `TIMESCALE_URL`: every report, `time_bucket` SQL, a GDPR erase.          |
| [`duckdb/`](./duckdb)                     | The DuckDB store on a file: every report, plain SQL, a Parquet export queried directly and loaded back.               |
| [`clickhouse/`](./clickhouse)             | The ClickHouse store over `fetch`: migrations, every report, plain SQL, a GDPR erase (needs `CLICKHOUSE_URL`).        |
| [`mongodb/`](./mongodb)                   | The MongoDB store on `MONGO_URL`: every report as aggregation pipelines, a plain pipeline, a GDPR erase.              |
| [`tinybird/`](./tinybird)                 | The Tinybird store with a companion for identities: every report, Query API SQL, a GDPR erase (needs `TINYBIRD_URL`). |
| [`analytics-engine/`](./analytics-engine) | The Workers Analytics Engine store, emulated on `CLICKHOUSE_URL` (or read-only live): sampled trends, timelines.      |
| [`ecosystem/`](./ecosystem)               | Webhooks destinations, usage metering, an audited GDPR erase and an A/B test read out from flag exposures.            |

The HTTP examples (`bun`, `hono`, `express`, `elysia`, `next`) run the same scenario
([`shared/scenario.ts`](./shared/scenario.ts)): a Segment batch with the write key (`401` for an
unknown key), the analytics.js settings pointing back at the mount, a funnel as the admin (`401`
without a login, `403` when the viewer tries to erase someone), then a viewer token for Acme that
reads Acme's sign-ups only and no other project.

## Run from the repo root

```bash
bun install                            # once, at the repo root
bun run examples:hono                  # a server on a free port → http://localhost:3000/events
bun run examples:hono --demo           # its non-interactive demo; exits 0 on success
bun run examples:demos                 # every demo, one after another
```

Names: `bun` (`bun run examples:bun`), `hono` (`examples:hono`), `express` (`examples:express`),
`elysia` (`examples:elysia`), `next` (`examples:next`), `segment-node` (`examples:segment-node`),
`browser` (`examples:browser`), `widget` (`examples:widget`), `postgres` (`examples:postgres`),
`mysql` (`examples:mysql`, needs `MYSQL_URL`), `timescale` (`examples:timescale`, needs
`TIMESCALE_URL`), `duckdb` (`examples:duckdb`), `clickhouse` (`examples:clickhouse`), `mongodb` (`examples:mongodb`, needs `MONGO_URL`), `tinybird` (`examples:tinybird`, needs `TINYBIRD_URL`), `analytics-engine` (`examples:analytics-engine`, needs `CLICKHOUSE_URL` or Cloudflare credentials), `ecosystem` (`examples:ecosystem`). `bun run test` runs every demo too (`test/examples.test.ts`).

In this repo the examples run **from source** — no build, no per-example install:
[`tsconfig.json`](./tsconfig.json) maps every `@xtandard/events/*` import to `src/` (Bun honors
tsconfig `paths` at runtime, and `bun run typecheck:examples` checks them), and framework packages
and the Segment SDKs resolve from the root `node_modules`. Exceptions: `next` installs Next.js into
the example on first run, and `widget` bundles the **built** embed and stylesheet (its own
`tsconfig.json` maps those two to `dist/`; run `bun run build` first — its demo skips the page
without it). The admin UI is a built bundle too: run `bun run build` once to see it; the APIs and
demos work without it.

## Copying an example out

Each example's `package.json` depends on `"@xtandard/events": "file:../.."` plus its framework.
Copy the folder and [`shared/`](./shared) next to it, swap the dependency for the published version
(`"@xtandard/events": "^0.1.0"`), `bun install`, then `bun run start` / `bun run demo`. For `next`,
also drop the in-repo `paths` from its `tsconfig.json` and `turbopack.root` from `next.config.mjs`;
for `widget`, delete its `tsconfig.json`.

[`docs-snippets/`](./docs-snippets) is not an example: it holds the docs' code samples, typechecked
by `bun run typecheck`.

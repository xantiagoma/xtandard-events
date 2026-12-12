/**
 * Run a bundled example — its server on a free port, or its non-interactive demo.
 *
 *   bun run examples:hono              # the server, on a free PORT (or: elysia | express | …)
 *   bun run examples:hono --demo       # the end-to-end demo script; exits 0 on success
 *   bun run examples:demos             # every demo, one after another
 *
 * In this repo the examples run **from source**: examples/tsconfig.json maps every
 * `@xtandard/events/*` import to src/ (Bun honors tsconfig `paths` at runtime) and framework
 * packages resolve from the root node_modules — no build, no install. Only examples that need
 * packages the root doesn't have (`next`) are installed, on first use. Server examples get a free
 * PORT; the admin UI they serve comes from dist/ui (build it once with `bun run build` to see the
 * panel). The runner is `@xtandard/kit/build`'s `createExampleRunner`; this file is the table.
 *
 * @module
 */

import { createExampleRunner, type ExampleConfig } from "@xtandard/kit/build";

export type { ExampleConfig };

/** A server example on Bun: `src/index.ts` serves, `src/demo.ts` is the demo. */
const server = (dir: string, extra: Partial<ExampleConfig> = {}): ExampleConfig => ({
  dir: `examples/${dir}`,
  kind: "server",
  run: ["bun", "src/index.ts"],
  demo: ["bun", "src/demo.ts"],
  preferredPort: 3000,
  panelPath: "/events",
  ...extra,
});

/** A script example: the interactive run is the demo. */
const script = (dir: string, note: string): ExampleConfig => ({
  dir: `examples/${dir}`,
  kind: "script",
  run: ["bun", "src/demo.ts"],
  demo: ["bun", "src/demo.ts"],
  note,
});

export const EXAMPLES: Record<string, ExampleConfig> = {
  bun: server("bun", { note: "Bun.serve routes: ingest, API and panel at /events" }),
  hono: server("hono", { note: 'app.route("/events", eventsPanel(…))' }),
  express: server("express", { note: "app.use before the body parser" }),
  elysia: server("elysia", { note: "the eventsElysia plugin; the engine decorated as `events`" }),
  next: server("next", {
    run: ["bun", "run", "dev"],
    install: "run",
    note: "Next.js App Router (next dev, installed on first run) — --demo calls the route handlers under Bun",
  }),
  "segment-node": script(
    "segment-node",
    "the official @segment/analytics-node SDK against your server: identify, group, track, read back",
  ),
  browser: server("browser", {
    note: "the official analytics.js in a page, settings and events from your server",
  }),
  widget: server("widget", {
    note: "a host page with <EventsWidget> and a per-account viewer token (bun run build first)",
  }),
  postgres: script(
    "postgres",
    "the Drizzle Postgres store on PGlite: migrate, ingest, every report, plain SQL, a GDPR erase",
  ),
  mysql: script(
    "mysql",
    "the Drizzle MySQL / MariaDB store on MYSQL_URL: migrate, ingest, every report, plain SQL, a GDPR erase (skips without it)",
  ),
  timescale: script(
    "timescale",
    "the TimescaleDB store (events hypertable) on TIMESCALE_URL: reports, time_bucket SQL, a GDPR erase (skips without it)",
  ),
  duckdb: script(
    "duckdb",
    "the DuckDB store: every report on a DuckDB file, plain SQL, a Parquet export queried directly and re-imported",
  ),
  clickhouse: script(
    "clickhouse",
    "the ClickHouse store over fetch: migrate, ingest, every report, plain SQL, a GDPR erase (needs CLICKHOUSE_URL)",
  ),
  mongodb: script(
    "mongodb",
    "the MongoDB store on MONGO_URL: migrate, ingest, every report, an aggregation pipeline, a GDPR erase (skips without it)",
  ),
  tinybird: script(
    "tinybird",
    "the Tinybird store (Events + Query APIs) with a companion for identities: every report, plain SQL, a GDPR erase (skips without TINYBIRD_URL)",
  ),
  "analytics-engine": script(
    "analytics-engine",
    "the Workers Analytics Engine store, emulated on CLICKHOUSE_URL (or read-only on a live dataset): sampled trends, timelines (skips without either)",
  ),
  ecosystem: script(
    "ecosystem",
    "webhooks destinations, usage metering, audit of a GDPR erase, an A/B test with significance, link clicks as events (in-memory fakes)",
  ),
};

const runner = createExampleRunner(EXAMPLES);

/** Run one example (`demo` = the non-interactive demo). Resolves with the exit code. */
export const runExample = runner.runExample;

if (import.meta.main) process.exit(await runner.main(process.argv.slice(2)));

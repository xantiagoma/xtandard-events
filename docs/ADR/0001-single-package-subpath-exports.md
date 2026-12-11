# ADR 0001 — Single package with subpath exports

**Status:** Accepted (mirrors `@xtandard/flags`, `@xtandard/webhooks` and `@xtandard/permissions` ADR 0001)

## Context

`@xtandard/events` ships an engine, an event-store port with three stores, ingest, a query API,
kit storage wrappers for project config, framework adapters, React hooks and embeds, a bundled admin
SPA, bridges, a CLI and test helpers. Many of these pull optional peers (`drizzle-orm`, `pg`,
`@libsql/client`, `react`, frameworks).

## Decision

One npm package with explicit subpath exports mapping to thin `src/entry-*.ts` entrypoints, built by
vite-plus (`vp pack`, through `@xtandard/kit/build`) into dual ESM/CJS with `.d.mts`/`.d.cts`. A new
subpath is four edits: `src/entry-*.ts`, `vite.config.ts` entries, `package.json` `exports`,
`examples/docs-snippets/tsconfig.json` `paths`. Each entry starts with a `@module <subpath>` doc
comment.

Event stores live under `@xtandard/events/store/<name>` (`memory`, `postgres`, `sqlite`); kit KV
wrappers for project config under `@xtandard/events/storage/<driver>`, as in every sibling.
`@xtandard/events/catalog` (the tracking plan) depends on nothing but Standard Schema types, so a
browser can import the same plan.

## Consequences

- One version, one release pipeline, one README, one docs site.
- Missing optional peers fail with the kit's actionable `requirePeer` message.
- `publint` and `npm pack --dry-run` guard the exports map in CI.

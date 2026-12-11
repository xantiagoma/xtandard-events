# @xtandard/events

Embeddable event tracking and product analytics as a library: a Segment-compatible ingest API,
identity resolution (persons, distinct-id merge table, accounts), trends / funnels / retention /
timelines on the host's Postgres or SQLite, an admin panel, a per-tenant widget and React hooks. One
npm package with subpath exports (`src/entry-*.ts`, mapped in `package.json` `exports`). Bun for
tooling (Bun 1.4 lockfile; CI runs 1.4.4); `vp` (vite-plus) for build, test, lint and format. Before
committing: `bun run format` and `bun run check` (lint + format check + typecheck); `bun run test`
and `bun run test:bun` are the gate. Run heavy jobs (full suites, builds, `docs:build`,
Docker-backed tests) through `/Users/santi/Projects/xtandard-missions/heavy.sh`.

- Plan, phases and ADR index: `PLAN.md`; decisions: `docs/ADR/`; progress: `WORKLOG.md`.
  `MISSION.md` is the brief — never edit it.
- Mirrors `xtandard-permissions` / `xtandard-flags` (layout, naming, tooling, docs, site). Record
  any deviation in an ADR.
- Shared infrastructure (KV storage drivers for project config, hooks, panel/router/OpenAPI,
  adapters, scoped tokens, CLI plumbing, UI shell, build/site tooling, workflows) is
  `@xtandard/kit`; never copy kit code. Generic gaps → propose a kit PR (through t1r).
- **Two stores (ADR 0002):** the `EventStore` port (`src/store/contract.ts`) holds events,
  identities, persons, groups and rollups; kit KV storage (key root `evt`) holds projects and
  write keys.
- **The memory store is the spec (ADR 0003):** every report has a reference implementation in
  `src/reports/reference.ts`; SQL stores must match it, checked by the conformance suite
  (`src/testing/`, exported at `@xtandard/events/testing`) with hand-computed fixtures.
- Events are immutable; identity resolves at query time through `identities` (ADR 0004). The
  engine owns merge rules (`src/identity.ts`); stores own mechanics.
- Timestamps are epoch-ms integers everywhere in storage; buckets are UTC day / ISO week.
- Error classes keep distinct `name`s: the kit maps errors to HTTP by name.
- Bridges (`src/bridges/`) use structural types: never import a sibling at runtime.
- New subpath = four edits: `src/entry-*.ts`, `vite.config.ts` entries, `package.json` `exports`,
  `examples/docs-snippets/tsconfig.json` `paths`. Each entry file starts with a `@module` comment.
- Tests: `test/*.test.ts` (vitest), `test/*.bun.test.ts` (bun:sqlite), `test/*.test-d.ts` (types),
  `e2e/` (playwright). Postgres runs on PGlite locally and live when `POSTGRES_URL` is set.
- Docs: `README.md` and `docs/*.md` are the source of truth; compiled samples live in
  `examples/docs-snippets/`. Site: `site/` (Astro Starlight via `@xtandard/kit/site`), published to
  https://me.xantiagoma.com/xtandard-events/.
- **Privacy:** the repo is public. Never name, describe or link the owner's private apps anywhere.

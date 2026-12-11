# ADR 0002 — Where state lives

**Status:** Accepted (★ deviation: the siblings keep everything on kit KV storage)

## Context

The siblings store all their data through the kit's `KvStorage` contract (ten drivers, one
conformance suite). Analytics can't: a funnel or a retention grid is a scan + group-by + window over
millions of rows, and identity resolution is a join between events and a merge table. KV can't answer
either. The mission asks to keep simple state on kit storage "where it fits".

## Decision

Two stores, each for what it is good at:

1. **The event store** (ADR 0003) holds everything a report reads: events, `identities` (the merge
   table), `persons`, `groups`, `group_members` and `daily_rollups`. Identity lives here, not on KV,
   because every person-level report joins it.
2. **Kit KV storage** (`storage` option, key root `evt`, the usual ten driver wrappers under
   `@xtandard/events/storage/*`) holds the low-volume config the ingest path reads on every request
   and the panel edits: projects (`evt/projects/{id}`) and write keys (`evt/keys/{writeKey}`, so a
   key lookup is one `get`). Keys are cached in-process for 30 s; revocation takes effect within
   that window (documented).
3. **Projects in code.** `createEvents({ projects: [{ id, writeKeys }] })` declares static projects
   that need no storage at all (read-only in the panel), for apps that have one or two sources.
4. **Convenience.** The Drizzle event stores expose `store.kv()`, the kit Drizzle KV driver on the
   same database (table `xtandard_events_kv`), so one database holds everything. The default
   `storage` is memory, with a one-time warning when managed projects are created on it.

## Consequences

- Config gets every kit driver for free and the kit's conformance; reports get real SQL.
- An event store is a second contract to keep honest: it has its own conformance suite (ADR 0003).
- Moving events to a columnar store later (0.2) does not move config.

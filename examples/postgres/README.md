# Postgres × @xtandard/events

The Drizzle Postgres event store on [PGlite](https://pglite.dev) — Postgres compiled to WASM,
in-process — so it runs with no database server. Against a real database the only change is the
Drizzle client:

```ts
import { drizzle } from "drizzle-orm/node-postgres";

const store = createPostgresEventStore({ db: drizzle(process.env.DATABASE_URL!) });
```

## What it shows

1. `store.migrate()` creating the `xtandard_events_*` tables (idempotent).
2. `createEvents({ store, storage: store.kv() })`: events and config in one database.
3. A week of Segment messages ingested, then trends, a funnel, weekly retention, accounts and a
   person's timeline checked against fixed numbers ([`../shared/data.ts`](../shared/data.ts)).
4. The same answer in plain SQL — what a BI tool or an agent would run
   ([SQL access](../../docs/STORE.md#sql-access-bi-tools-agents)).
5. A GDPR erase.

## Run it

```bash
bun run examples:postgres --demo   # from the repo root; exits 0
```

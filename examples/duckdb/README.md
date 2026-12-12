# DuckDB × @xtandard/events

The DuckDB event store: in-process analytics on [`@duckdb/node-api`](https://duckdb.org/docs/stable/clients/node_neo/overview)
(Node and Bun), on a database file or in memory, with Parquet export and import. No server.

```ts
import { createDuckdbEventStore } from "@xtandard/events/store/duckdb";

const store = createDuckdbEventStore({ path: "./events.duckdb" });
await store.migrate();
```

## What it shows

1. `store.migrate()` creating the `xtandard_events_*` tables in a DuckDB file.
2. A week of Segment messages ingested, then trends, a funnel, weekly retention, accounts and a
   person's timeline checked against fixed numbers ([`../shared/data.ts`](../shared/data.ts)).
3. The same answer in plain SQL through `store.query()`
   ([SQL access](../../docs/STORE.md#duckdb)).
4. `events.exportParquet()` to a file, then queried directly with `read_parquet` — what a
   notebook, a BI tool or an agent reads ([Parquet](../../docs/EXPORT.md#parquet)).
5. `importParquet()` into a fresh store: same numbers, and idempotent.

The store has no KV table, so projects and write keys live in any kit storage (memory here).

## Run it

```bash
bun run examples:duckdb --demo   # from the repo root; exits 0
```

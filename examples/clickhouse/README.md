# ClickHouse × @xtandard/events

The ClickHouse event store over the HTTP interface — `fetch` only, no driver, so it runs on Node,
Bun, Deno and edge runtimes. Every value travels as a server-side query parameter.

```ts
import { createClickhouseEventStore } from "@xtandard/events/store/clickhouse";

const store = createClickhouseEventStore({
  url: process.env.CLICKHOUSE_URL!, // http://localhost:8123, https://xyz.clickhouse.cloud:8443
  username: process.env.CLICKHOUSE_USER,
  password: process.env.CLICKHOUSE_PASSWORD,
});
await store.migrate();
```

## What it shows

1. `store.migrate()` creating the `*_events`, identity and rollup tables (idempotent).
2. A week of Segment messages ingested, then trends, a funnel, weekly retention, accounts and a
   person's timeline checked against fixed numbers ([`../shared/data.ts`](../shared/data.ts)).
3. The same answer in plain ClickHouse SQL — what a BI tool or an agent would run
   ([SQL access](../../docs/STORE.md#clickhouse-sql-access)).
4. A GDPR erase (lightweight `DELETE`).

The demo uses a fresh table prefix and drops its tables at the end.

## Run it

It needs a ClickHouse server; without `CLICKHOUSE_URL` the demo prints a note and exits 0.

```bash
docker run -d --name clickhouse -p 8123:8123 -e CLICKHOUSE_PASSWORD=clickhouse \
  clickhouse/clickhouse-server:24
CLICKHOUSE_URL=http://localhost:8123 CLICKHOUSE_PASSWORD=clickhouse \
  bun run examples:clickhouse --demo   # from the repo root; exits 0
docker rm -f clickhouse
```

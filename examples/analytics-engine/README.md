# Workers Analytics Engine × @xtandard/events

Events as Analytics Engine data points — written through a Worker's dataset binding, read through
the Analytics Engine SQL API — with persons and identities in a companion store (D1 / SQLite,
Postgres…). Cheap, unbounded ingest; **sampled**, append-only, trends and timelines only
(no funnels, no retention, no GDPR delete: data ages out after three months).

```ts
// wrangler.jsonc: "analytics_engine_datasets": [{ "binding": "EVENTS", "dataset": "xtandard_events" }]
import { createAnalyticsEngineEventStore } from "@xtandard/events/store/analytics-engine";

const store = createAnalyticsEngineEventStore({
  dataset: env.EVENTS, // writes, inside the Worker
  datasetName: "xtandard_events",
  accountId: env.CF_ACCOUNT_ID, // reads, from anywhere
  apiToken: env.CF_ANALYTICS_TOKEN, // Account Analytics: Read
  companion: createSqliteEventStore({ db: drizzle(env.DB) }),
});
```

## What it shows

Analytics Engine only runs on Cloudflare, so the demo has two modes.

**Emulated** (`CLICKHOUSE_URL`): the binding and the SQL API are faked on ClickHouse — a table
shaped like a dataset (`index1`, `blob1..20`, `double1..20`, `_sample_interval`), the store's SQL
run as is (the same fake the test suite uses):

1. A week of Segment messages ingested as data points.
2. Trends — sign-ups aggregated in SQL, revenue summed from rows (JSON lives in a blob), active
   persons resolved through the companion — checked against fixed numbers
   ([`../shared/data.ts`](../shared/data.ts)); a funnel refused (`UnsupportedError`).
3. Accounts and a person's timeline.
4. The same count in Analytics Engine SQL
   ([layout](../../docs/STORE.md#workers-analytics-engine)).

**Live, read-only** (`CF_ACCOUNT_ID`, `CF_API_TOKEN`, `AE_DATASET`, optional `AE_PROJECT`): the
event names and a 30-day trend of a dataset your Worker already writes.

## Run it

Without either set of variables the demo prints a note and exits 0.

```bash
docker run -d --name clickhouse -p 8123:8123 -e CLICKHOUSE_PASSWORD=clickhouse \
  clickhouse/clickhouse-server:24
CLICKHOUSE_URL=http://localhost:8123 CLICKHOUSE_PASSWORD=clickhouse \
  bun run examples:analytics-engine --demo   # from the repo root; exits 0
docker rm -f clickhouse
```

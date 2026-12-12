# Tinybird × @xtandard/events

Events in a Tinybird data source — written through the Events API, read through the Query API
with the ClickHouse store's SQL — and persons / identities in a companion store. `fetch` only, no
dependency.

```ts
import { createTinybirdEventStore, tinybirdDatasource } from "@xtandard/events/store/tinybird";

// once: put tinybirdDatasource() in datasources/xtandard_events.datasource and `tb deploy`
const store = createTinybirdEventStore({
  token: process.env.TINYBIRD_TOKEN!,
  host: "https://api.us-east.aws.tinybird.co",
  companion: createPostgresEventStore({ db }), // persons, identities, accounts
});
await store.migrate(); // checks the data source exists
```

## What it shows

1. `store.migrate()` checking the data source (the demo deploys it on `tinybird-local`).
2. A week of Segment messages ingested, then trends, a funnel, weekly retention, accounts and a
   person's timeline checked against fixed numbers ([`../shared/data.ts`](../shared/data.ts)).
3. The same answer in plain SQL through the Query API
   ([Tinybird SQL access](../../docs/STORE.md#tinybird-sql-access)).
4. A GDPR erase (a Data Source delete job), then the demo's events deleted.

## Run it

It needs a Tinybird workspace; without `TINYBIRD_URL` the demo prints a note and exits 0. On
`tinybird-local` it fetches the workspace token and deploys the data source
`xtandard_events` when missing (a deployment replaces the workspace's project: use a throwaway
container). It deletes its project's events at the end.

```bash
docker run -d --name tinybird-local -p 7181:7181 tinybirdco/tinybird-local:latest
# wait ~1 minute for it to start
TINYBIRD_URL=http://localhost:7181 bun run examples:tinybird --demo   # from the repo root; exits 0
docker rm -f tinybird-local
```

On Tinybird Cloud set `TINYBIRD_URL` (your region's API host), `TINYBIRD_TOKEN` and, if you
deployed it under another name, `TINYBIRD_DATASOURCE`.

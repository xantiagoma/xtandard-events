# Export

Your events are rows in your database, so "export" mostly means "read them". Five ways out, from
the most structured to the most open:

| Need                                           | Use                                                                         |
| ---------------------------------------------- | --------------------------------------------------------------------------- |
| Every event of a range, as a stream            | `events.export()` + `toNdjson()`; the HTTP / CLI export                     |
| A columnar archive for warehouses, notebooks   | [Parquet](#parquet): `events.exportParquet()`, `export --format parquet`    |
| One person's data (GDPR access)                | `events.persons.export()`                                                   |
| Events pushed to another system as they arrive | the [webhooks bridge](./ECOSYSTEM.md#webhooks--bridgeswebhooks)             |
| Ad-hoc questions, BI dashboards, agents        | plain SQL on the tables ([STORE.md](./STORE.md#sql-access-bi-tools-agents)) |

## NDJSON

`events.export({ project, from?, to?, personId? })` is an `AsyncIterable<StoredEvent>`: every event
of the project in range — **bots included** (an export is a backup, not a report) — oldest first,
read in pages so memory stays flat. `toNdjson(iterable)` encodes it as a `ReadableStream` of one
JSON object per line:

```ts
import { toNdjson } from "@xtandard/events";

// Stream a month to a file (Bun) …
const stream = toNdjson(
  events.export({ project: "default", from: "2026-11-01", to: "2026-12-01" }),
);
await Bun.write("nov.ndjson", new Response(stream));

// … or iterate.
for await (const event of events.export({ project: "default" })) {
  if (event.type === "track") warehouse.push(event);
}
```

Each line is a `StoredEvent`:

```json
{
  "id": "01KN35E00053PASMJYY9SG7EDJ",
  "project": "default",
  "messageId": "m-123",
  "type": "track",
  "event": "Purchased",
  "distinctId": "ana",
  "userId": "ana",
  "anonymousId": null,
  "groupId": "acme",
  "timestamp": 1772532000000,
  "receivedAt": 1772532000412,
  "sentAt": 1772532000398,
  "properties": { "amount": 30 },
  "traits": null,
  "context": { "library": { "name": "analytics-node" } },
  "ip": "9b1c…",
  "country": "DE",
  "region": null,
  "city": null,
  "bot": false
}
```

Times are epoch ms (UTC). `ip` is what the project's `ipMode` stored — a daily-salted hash by
default, `null` with `"drop"` ([Ingest](./INGEST.md#ip-modes)). An event's `distinctId` is the id
it arrived with; to attribute it to a person, resolve through the identities table (below) or read
persons with `events.persons.byDistinctId()`.

**Over HTTP**, `GET /api/projects/:project/export?from=…&to=…` streams the same NDJSON (action
`export:run`). **From the shell**:

```sh
xtandard-events export --project default --from 2026-11-01 --to 2026-12-01 --out nov.ndjson
```

**Back in.** `xtandard-events import --format segment <file> --project <id>` re-ingests NDJSON or
JSON messages (Segment exports, or this export: the stored `messageId`s make it idempotent). See
the [CLI](./CLI.md).

## Parquet

[Parquet](https://parquet.apache.org) is the columnar file every warehouse, dataframe library and
query engine reads — DuckDB, ClickHouse, BigQuery, Snowflake, Spark, pandas / Polars, Athena. A
month of events is a single compressed file you can drop in a bucket and query in place.

**With the DuckDB store** (`capabilities.parquet`), export and import are native — and over HTTP, `GET /api/projects/:p/export?format=parquet&from&to` (action
`export:run`) streams the file (a temporary file, removed once sent):

```ts
// A month to a local file (zstd), or straight to a bucket.
await events.exportParquet({
  project: "default",
  from: "2026-11-01",
  to: "2026-12-01",
  path: "./nov.parquet",
});
await events.exportParquet({
  project: "default",
  path: "s3://archive/events/2026-11.parquet",
  credentials: { type: "s3", keyId: "…", secret: "…", region: "eu-west-1" },
});

// … and back: idempotent by messageId, rollups follow; `project` re-targets every row.
await events.importParquet("./nov.parquet", { project: "staging" });
```

`exportParquet` takes the `export()` query (`project`, `from?`, `to?`, `personId?`) plus `path`
(a file, or `s3://`, `r2://`, `gs://`), `credentials?` and `compression?` (`zstd` by default,
`snappy`, `gzip`, `uncompressed`), and resolves with `{ rows, path }`. Credentials become a
temporary DuckDB secret for the call (`type: "s3"` for AWS and S3-compatible servers — `endpoint`,
`urlStyle: "path"`, `useSsl` — `"r2"` with `accountId`, `"gcs"` with HMAC keys). On a store without
the capability both methods throw `UnsupportedError` (501 over HTTP); `importParquet` also respects
readonly mode. Over HTTP the NDJSON export remains the streaming format.

**From any store** — Postgres, SQLite, memory — the same file comes out of the CLI, or of
`writeEventsParquet` in code, through a temporary in-memory DuckDB (`@duckdb/node-api` installed):

```sh
xtandard-events export --project default --format parquet --out all.parquet --store postgres:$DATABASE_URL
xtandard-events import --format parquet all.parquet --project default --store sqlite:./events.db
```

```ts
import { readEventsParquet, writeEventsParquet } from "@xtandard/events/store/duckdb";

await writeEventsParquet(events.export({ project: "default" }), { path: "./all.parquet" });
for await (const event of readEventsParquet("./all.parquet")) batch.push(event); // StoredEvent
```

An import puts **events** back, as stored (no re-ingest: no hooks, tracking plan or identity calls).
Persons and identities are not in the file; to rebuild them, re-ingest the NDJSON export instead
(`import --format segment`), whose `identify` / `alias` events replay the merges.

### The file

One row per event, the events table's columns (snake_case), oldest first:

| Column                                                                   | Type      | Notes                                                         |
| ------------------------------------------------------------------------ | --------- | ------------------------------------------------------------- |
| `id`, `project`, `message_id`, `type`, `event`, `distinct_id`            | `VARCHAR` | never null                                                    |
| `user_id`, `anonymous_id`, `group_id`, `ip`, `country`, `region`, `city` | `VARCHAR` | nullable                                                      |
| `timestamp`, `received_at`, `sent_at`                                    | `BIGINT`  | epoch ms (UTC); `sent_at` nullable                            |
| `properties`, `context`, `traits`                                        | `JSON`    | Parquet strings with the JSON logical type; `traits` nullable |
| `bot`                                                                    | `BOOLEAN` | bots are included — filter them out in reports                |

### Querying it (people and agents)

Any Parquet reader works; DuckDB reads the file (or a whole folder, or a bucket) without loading it:

```sql
-- Daily active persons-by-distinct-id, straight from the file(s)
SELECT CAST(epoch_ms("timestamp") AS DATE) AS day, COUNT(DISTINCT distinct_id) AS active
FROM read_parquet('archive/2026-*.parquet')
WHERE NOT bot AND "type" IN ('track', 'page', 'screen')
GROUP BY 1 ORDER BY 1;

-- Revenue by plan
SELECT json_extract_string(properties, '$.plan') AS plan,
       SUM(CAST(json_extract_string(properties, '$.total') AS DOUBLE)) AS revenue
FROM 's3://archive/events/2026-11.parquet'
WHERE event = 'Order Completed' AND NOT bot
GROUP BY 1 ORDER BY 2 DESC;
```

For an agent, hand over the column table above and the [SQL rules](#sql-bi-tools-agents) below:
times are epoch ms (`epoch_ms(...)` makes a timestamp), bots are rows with `bot = true`, activity is
`type IN ('track', 'page', 'screen')`, JSON is read with `json_extract_string`. One caveat: the
file has `distinct_id`, not persons — to count people across a login, join the store's
`identities` table (or export from a DuckDB store and query the store itself, `store.query()`).

## One person (GDPR access)

```ts
const data = await events.persons.export("default", personId, { actor: { id: "admin_1" } });
// { exportedAt, person: { id, distinctIds, traits, firstSeen, lastSeen, groups, … }, groups: [...], events: AsyncIterable }
for await (const event of data.events) archive.push(event); // streamed, never buffered
// or one JSON document, streamed: new Response(personExportJson(data))
```

Everything stored about the person: the person record with every distinct id mapped to it, their
accounts, and all their events (across every mapped id), streamed. It fires the `person.export`
`after` hook once the events have been read, so the
[audit bridge](./ECOSYSTEM.md#audit--bridgesaudit) records who exported whom. Over HTTP:
`GET /api/projects/:project/persons/:id/export` (action `persons:export`). Its counterpart, the
erase, is `events.persons.delete()` ([Identity](./IDENTITY.md#data-rights-gdpr)).

## SQL (BI tools, agents)

The Postgres and SQLite stores (and DuckDB, without `_kv`) keep everything in seven plain tables (`xtandard_events_events`,
`_identities`, `_persons`, `_groups`, `_group_members`, `_daily_rollups`, `_kv`), documented
column by column in [Table layout](./STORE.md#table-layout), with worked queries — daily unique
persons, a breakdown, a funnel by hand — in [SQL access](./STORE.md#sql-access-bi-tools-agents).

Rules of thumb for anyone (or anything) writing SQL against them:

1. **Filter on `project` first** — every table and index starts with it.
2. **Resolve people through `identities`**:
   `COALESCE(i.person_id, e.distinct_id)` with
   `LEFT JOIN xtandard_events_identities i ON i.project = e.project AND i.distinct_id = e.distinct_id`.
   Events are never rewritten when people merge; the merge table is.
3. **Skip bots**: `bot = false` (SQLite: `bot = 0`).
4. **"Activity"** is `type IN ('track', 'page', 'screen')`; page views are `event = '$page'`.
5. **Times are epoch ms**; a UTC day bucket is `timestamp - timestamp % 86400000`.
6. **JSON**: Postgres `properties->>'plan'` (jsonb); SQLite `json_extract(properties, '$.plan')`;
   DuckDB `json_extract_string(properties, '$.plan')`.

Point a BI tool at a read replica or a read-only role, and give an agent the table layout above
plus these rules: that is enough for it to answer most product questions in one query. Prefer the
built-in reports when they fit — they encode the funnel and retention rules exactly
([Reports](./REPORTS.md)).

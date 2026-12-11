# Export

Your events are rows in your database, so "export" mostly means "read them". Four ways out, from
the most structured to the most open:

| Need                                           | Use                                                                         |
| ---------------------------------------------- | --------------------------------------------------------------------------- |
| Every event of a range, as a stream            | `events.export()` + `toNdjson()`; the HTTP / CLI export                     |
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

The Postgres and SQLite stores keep everything in seven plain tables (`xtandard_events_events`,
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
6. **JSON**: Postgres `properties->>'plan'` (jsonb); SQLite `json_extract(properties, '$.plan')`.

Point a BI tool at a read replica or a read-only role, and give an agent the table layout above
plus these rules: that is enough for it to answer most product questions in one query. Prefer the
built-in reports when they fit — they encode the funnel and retention rules exactly
([Reports](./REPORTS.md)).

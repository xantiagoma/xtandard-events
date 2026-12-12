# Reports

Four questions, answered on the database you already run: **how much** (trends), **how far**
(funnels), **who comes back** (retention) and **what exactly happened** (timelines). They are
`events.query.*` and `events.persons.*` / `events.groups.*` in-process, the same calls behind the
HTTP API (`POST /api/projects/:project/trends`, …), the admin panel, the widget and the React
hooks (ADR 0005).

The memory store's implementation (`src/reports/reference.ts`) **is the specification**; the
Postgres and SQLite stores reproduce it, checked by a conformance suite whose expected numbers were
computed by hand ([Event stores](./STORE.md)).

## Rules every report shares

- **One project** per query.
- **Time.** `from` inclusive, `to` exclusive; epoch ms or ISO-8601 (`"2026-03-02"` is UTC
  midnight). Buckets are days or ISO weeks (starting Monday) in the report's
  [time zone](#time-zones): UTC unless the query or the project names another. A range is at most
  366 days (`capabilities.maxRangeDays`); more is a `ReportLimitError`.
- **People, not ids.** An event's person is the person its `distinctId` maps to **now**
  (ADR 0004): after `identify` ties an anonymous visitor to a user, every past report counts their
  anonymous events for that user. Unmapped ids count as themselves.
- **Accounts.** `unit: "group"` counts accounts (the event's `groupId`) instead of persons; events
  without an account don't count.
- **Activity.** `"$any"` matches `track`, `page` and `screen` events — `identify`, `group` and
  `alias` are bookkeeping and never count as activity. Page views are `event: "$page"`, screens
  `"$screen"`.
- **Bots** never count (with `bots: { mode: "keep" }` they are stored, flagged, and excluded).
- **Filters.** `where` is a flat AND list of [`@xtandard/lib/filters`](https://me.xantiagoma.com/xtandard/)
  column filters on `event`, `type`, `distinctId`, `userId`, `anonymousId`, `groupId`, `country`,
  `region`, `city`, or a path into `properties.`, `context.` or `traits.`. JSON values are compared
  by type: a `number` filter never matches the string `"12"`. Unknown fields are a
  `ValidationError`. Details: [Filters and fields](./STORE.md#filters-and-fields).

The examples below run on this small dataset (March 2026, UTC):

| When            | Who                          | What                                |
| --------------- | ---------------------------- | ----------------------------------- |
| Mon 2nd, 09:00  | anonymous `anon-a`           | `page` "Pricing"                    |
| Mon 2nd, 09:59  | `anon-a` identifies as `ana` | `identify` (one person from now on) |
| Mon 2nd, 10:00  | `ana`                        | `Signed Up { plan: "pro" }`         |
| Mon 2nd, 12:00  | `ben`                        | `Signed Up { plan: "free" }`        |
| Tue 3rd, 10:00  | `ana`                        | `Purchased { amount: 30 }`          |
| Wed 4th, 08:00  | `cleo`                       | `Signed Up { plan: "free" }`        |
| Tue 10th, 10:00 | `ana`                        | `Purchased { amount: 20 }`          |
| Thu 12th, 12:00 | `ben`                        | `Viewed Report`                     |
| Fri 20th, 08:00 | `cleo`                       | `Purchased { amount: 50 }`          |

## Trends

How many times, how many people, how much — per day or week.

```ts
const result = await events.query.trends({
  project: "default",
  from: "2026-03-02",
  to: "2026-03-05",
  interval: "day",
  series: [
    { event: "Signed Up", math: "total" },
    { event: "Purchased", math: "sum", property: "properties.amount" },
  ],
});
// result.lines:
// [{ series: 0, label: "Signed Up", total: 3,
//    buckets: [{ at: "2026-03-02T00:00:00.000Z", value: 2 }, { at: "…03…", value: 0 }, { at: "…04…", value: 1 }] },
//  { series: 1, label: "Purchased", total: 30,
//    buckets: [{ at: "…02…", value: 0 }, { at: "…03…", value: 30 }, { at: "…04…", value: 0 }] }]
```

- **`series`** — 1 to 5, each `{ event, math, property?, unit?, where?, label? }`.
  - `math: "total"` counts events; `"uniques"` counts distinct persons (or accounts with
    `unit: "group"`); `"sum"` adds a numeric `properties.` path (non-numbers are ignored).
  - `event: "$any"` is any activity.
- **Buckets** are contiguous and zero-filled, oldest first; `at` is the bucket's start in the
  report's time zone, ISO-8601 with its offset (`Z` in UTC, so `"2026-03-02T00:00:00.000Z"`).
- **`total`** is over the whole range. For `uniques` it is distinct over the range, **not** the sum
  of the buckets — a person active in three weeks counts once:

  ```ts
  await events.query.trends({
    project: "default",
    from: "2026-03-02",
    to: "2026-03-23",
    interval: "week",
    series: [{ event: "$any", math: "uniques" }],
  });
  // buckets 3, 2, 1 (ana+ben+cleo; ana+ben; cleo) — total 3
  ```

- **`breakdown: { field, limit? }`** — one line per value of one field, top `limit` (default 10,
  max 50) by total; the rest are summed into an `"$other"` line; a missing value is `"(none)"`.
  Lines sort by series, then total (desc), then value:

  ```ts
  await events.query.trends({
    project: "default",
    from: "2026-03-02",
    to: "2026-03-09",
    interval: "week",
    series: [{ event: "Signed Up", math: "total" }],
    breakdown: { field: "properties.plan" },
  });
  // lines: { breakdown: "free", total: 2 }, { breakdown: "pro", total: 1 }
  ```

- **`where`** on the query applies to every series (AND with each series' own `where`).
- **Rollups.** When every series is a plain `total` without `where`, there is no breakdown, the
  time zone is UTC and `from` / `to` are UTC midnights, the answer comes from the daily rollup
  table written at ingest (`fromRollups: true`) — the default "events per day" charts never scan
  raw events. Rollups are UTC days, so reports in other zones read the events.

## Funnels

Of the people who did A, how many then did B, then C — and how long did it take?

```ts
const funnel = await events.query.funnel({
  project: "default",
  from: "2026-03-01",
  to: "2026-04-01",
  steps: [{ event: "Signed Up" }, { event: "Purchased" }],
  // windowMs: 14 * 86_400_000 (default)
});
// funnel.overall.steps:
// [{ label: "Signed Up", count: 3, conversion: 1, stepConversion: 1, avgSecondsFromPrevious: null },
//  { label: "Purchased", count: 1, conversion: 0.333…, stepConversion: 0.333…, avgSecondsFromPrevious: 86400 }]
```

Ana bought a day after signing up; Ben never bought; Cleo bought 16 days later — outside the
14-day window, so she stops at step 1.

- **`steps`** — 2 to 6 (`capabilities.maxFunnelSteps`), each `{ event, where?, label? }`.
- **`from` / `to` bound the first step only.** Later steps may happen after `to`, up to the window.
- **`windowMs`** — from the first step; default 14 days, max 90 days.
- **The chain.** For each first-step event at `t1`, each next step is the **earliest** matching
  event strictly later than the previous step and no later than `t1 + windowMs`. A person's depth
  is the deepest chain over all their first-step events; ties take the earliest `t1`. So a person
  who signed up twice and bought after the second sign-up converts.
- **Per step:** `count` (units that reached it), `conversion` (from step 1), `stepConversion` (from
  the previous step), `avgSecondsFromPrevious` (mean over units that reached the step, along their
  chosen chain; `null` for step 1).
- **`unit: "group"`** counts accounts; **`where`** applies to every step; **`breakdown`** reads the
  chosen first-step event (`breakdown: { field: "properties.plan" }` → one funnel per plan in
  `result.breakdown`). That is how the [flags bridge](./ECOSYSTEM.md#flags--bridgesflags) reads an
  experiment out by variant.

## Retention

Of the people who started in a given week, how many came back in each week after?

```ts
await events.query.retention({
  project: "default",
  from: "2026-03-02",
  to: "2026-03-16",
  interval: "week",
  periods: 3,
});
// { interval: "week", periods: 3, cohorts: [
//   { at: "2026-03-02T00:00:00.000Z", size: 3, counts: [3, 2, 1] },
//   { at: "2026-03-09T00:00:00.000Z", size: 0, counts: [0, 0, 0] } ] }
```

All three were first seen in the week of the 2nd; Ana and Ben came back the next week, Cleo the
week after.

- **Cohorts.** A person enters at `firstSeen` (their earliest event of any kind), or with
  `startEvent` at their first occurrence of that event **over all history**. The cohort is the
  people whose entry falls in `[from, to)`, bucketed by `interval`; every cohort bucket of the
  range is listed, empty ones with size 0.
- **Cells.** `counts[k]` = members with at least one `returnEvent` (default `"$any"`) at or after
  their entry, inside period k of the cohort (k = 0 is the cohort period itself).
- **`periods`** — default 8, at most 26. Periods in the future are 0.
- **`where`** filters the start event (with `startEvent`) and the return events.
- **`timeZone`** — cohorts and periods are local days / weeks of the zone; period k is the k-th
  local day or week after the cohort's (not k × 24 h), see [Time zones](#time-zones).

## Time zones

Trends and retention bucket by **local** calendar days and ISO weeks (Monday 00:00 local) of an
IANA time zone (ADR 0014). The zone is the query's `timeZone`, else the project's `timezone`
(`events.projects.update(id, { timezone: "America/New_York" })`; default `"UTC"`). Days follow
DST: in New York, Sunday 2026-03-08 lasts 23 hours and Sunday 2026-11-01 lasts 25.

```ts
await events.query.trends({
  project: "default",
  // `from` / `to` are instants: send local midnights for whole local days
  from: "2026-03-07T00:00:00-05:00",
  to: "2026-03-10T00:00:00-04:00",
  interval: "day",
  timeZone: "America/New_York",
  series: [{ event: "$any", math: "total" }],
});
// buckets: { at: "2026-03-07T00:00:00.000-05:00" }, { at: "2026-03-08T00:00:00.000-05:00" },
//          { at: "2026-03-09T00:00:00.000-04:00" }
```

- An event belongs to the bucket of the last local midnight (or Monday midnight) at or before it.
  In a DST gap at midnight, the day starts at the transition. After a fall-back, it starts at the
  first midnight.
- `at` is the bucket start in local time with its offset. Its first ten characters are the local
  date, so a chart can label buckets without knowing the zone.
- Funnels have no buckets and take no `timeZone`: their `from` / `to` are instants (the panel sends
  local midnights of the project's zone).
- Zone names are IANA names (`"Asia/Kolkata"`, `"Etc/GMT-5"`). Offsets such as `"+05:30"` and
  unknown names are a `ValidationError`. A store without `capabilities.timeZones` answers
  `ReportLimitError` for any zone but UTC. Every bundled store has the capability.
- Zone rules come from the runtime's `Intl` data, never from the database server: the stores add
  precomputed offsets with plain arithmetic, so no tz tables are needed anywhere.

## Timelines and event lists

Everything a person (or an account) did, newest first:

```ts
const ana = await events.persons.byDistinctId("default", "ana");
const page = await events.persons.timeline({ project: "default", personId: ana!.id, limit: 50 });
// page.items: StoredEvent[] (newest first); page.next: a cursor for older events, or null
await events.persons.timeline({ project: "default", personId: ana!.id, cursor: page.next! });

await events.groups.timeline({ project: "default", groupId: "acme" });
```

A person's timeline spans every distinct id currently mapped to them — Ana's includes the
anonymous `anon-a` page view from before she signed up.

`events.query.events({ project, … })` is the general list: filter by `personId`, `groupId`,
`distinctId`, `events` (names), `types`, `where`, `from` / `to`; `limit` (default 50, max 500);
`includeBots`. Pages are keyset cursors on `(timestamp, id)`, stable while new events arrive.

**Live stream.** `after: ""` starts from now; each call returns events **received** after the
cursor, oldest first, with `next` set to the newest seen — poll with it (the panel's Live view
does).

## Pickers

`events.query.eventNames(project)` — every event name with `type`, `count` and `lastSeen`, by count;
`events.query.propertyKeys(project, event?)` — top-level property keys over the latest 1000 events.

## Limits and errors

| Limit                 | Default | Error              |
| --------------------- | ------- | ------------------ |
| range                 | 366 d   | `ReportLimitError` |
| trends series         | 5       | `ReportLimitError` |
| funnel steps          | 2–6     | `ReportLimitError` |
| funnel window         | 90 d    | `ReportLimitError` |
| retention periods     | 1–26    | `ReportLimitError` |
| breakdown `limit`     | 50      | `ReportLimitError` |
| malformed query       | —       | `ValidationError`  |
| store can't answer it | —       | `UnsupportedError` |

Over HTTP the first two are `400` responses with the error's `name`, `UnsupportedError` is `501`. A store may lower the limits through
its `capabilities`.

## Beyond the built-in reports

The tables are plain SQL, so a BI tool or an agent can answer what the four reports don't — see
[Export](./EXPORT.md) and [SQL access](./STORE.md#sql-access-bi-tools-agents).

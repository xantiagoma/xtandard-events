# ADR 0014 — Time-zone buckets

**Status:** Accepted (0.2; extends ADR 0005, which bucketed in UTC only)

## Context

A product team in New York reads "signups per day" as New York days. UTC buckets put every
evening's events from 19:00 or 20:00 on into the next day's bar. 0.1 stored `Project.timezone`, fixed
to `"UTC"`, and bucketed in UTC everywhere (ADR 0005). Seven stores now implement the reports
(memory, Postgres, SQLite, DuckDB, MySQL, TimescaleDB, ClickHouse, MongoDB).
Their native time-zone support differs a lot: Postgres `AT TIME ZONE`, MySQL `CONVERT_TZ` (needs
the server's tz tables loaded), ClickHouse `toStartOfDay(x, tz)`, DuckDB `icu`, and nothing in
SQLite. All of them must return the same numbers as the reference.

## Decision

**Semantics.** A report takes an optional IANA `timeZone` (`TrendsQuery`, `RetentionQuery`). The
default is the project's `timezone`, now any IANA name (default `"UTC"`), which `createEvents`
fills in. Buckets are **local calendar days** and **ISO weeks starting Monday 00:00 local**, so a
day can last 23 or 25 hours across a DST change.

- `from` / `to` stay **instants**: a caller who wants whole local days sends local midnights, such
  as `"2026-03-07T00:00:00-05:00"`. The buckets listed are every local day or week touching
  `[from, to)`, the same rule as in UTC.
- A bucket **starts** at the first instant whose local wall-clock time reaches its midnight. In a
  DST gap at midnight, that is the transition instant. After a fall-back, it is the first
  occurrence of midnight. An event belongs to the bucket of the **last boundary `<=` its
  timestamp**. This rule is the specification (`src/reports/reference.ts` over
  `src/reports/zone.ts`).
- Retention period `k` is the `k`-th local day or week after the cohort's, not `k × 24 h`.
- **`at` labels** are the bucket start written in local time with its UTC offset:
  `"2026-03-08T00:00:00.000-05:00"`. The offset is written `Z` when it is 0, so UTC results read
  exactly like 0.1's `toISOString()`. The value is still one instant that `Date.parse` reads, and
  its first ten characters are the local date, so a chart can label buckets without knowing the
  zone. We considered plain UTC instants (`"2026-03-08T05:00:00.000Z"`): they force every client
  to carry the zone just to print "Mar 8".
- **Funnels** have no buckets. `FunnelQuery` takes no `timeZone`; its `from` / `to` are instants,
  and the panel sends local midnights of the project's zone.
- Validation: a zone is a name `Intl.DateTimeFormat` accepts and that looks like an IANA name.
  Offset strings such as `"+05:30"` are rejected; use a city name or `Etc/GMT-5`. Names are kept as
  written: runtimes canonicalize aliases differently (V8 turns `Asia/Kolkata` into
  `Asia/Calcutta`), and only the case of `UTC` is fixed. An unknown zone is a `ValidationError`.
  A non-UTC zone on a store without `capabilities.timeZones` is a `ReportLimitError` (for a
  project `timezone`, a `ValidationError` when the project is saved).

**How it is computed: boundaries in TypeScript, plain arithmetic in SQL.** No store needs a tz
database, and no store uses `AT TIME ZONE` or anything like it.

1. `bucketGrid(timeZone, interval, from, to, extra)` (`src/reports/zone.ts`) reads the zone's UTC
   offsets from `Intl.DateTimeFormat`. It samples once a day and bisects each change to the second.
   From those it builds the **offset spans** of the range (`[until, offsetMs]`, typically one to
   three), the **bucket boundaries** (start instants), each bucket's `at` label and its **key**.
   Retention asks for `periods − 1` extra buckets after the cohorts, so cohort `i`, period `k` is
   bucket `i + k`.
2. The memory store (the reference) finds each event's bucket by binary search over the
   boundaries.
3. SQL stores compute an event's **local wall-clock time** as
   `timestamp + CASE WHEN timestamp < until₁ THEN off₀ … ELSE offₙ END` (ClickHouse: `multiIf`;
   MongoDB: nested `$cond` in the aggregation pipeline).
   They floor it with the same UTC day / ISO-week integer arithmetic they already used, which gives
   the **key**, and `GROUP BY` the key. TypeScript maps keys back to buckets
   (`grid.indexOfKey`). Retention's period is `(returnKey − cohortKey) / P`, exact because keys are
   whole local days and weeks. Every constant is a server-computed integer. The `CASE` has one arm
   per DST change in the range, not one per bucket, so there is no boundaries table to join.
4. Keys agree with boundaries everywhere except one case: a fall-back that crosses a local midnight
   (the clock passes 00:00, then goes back to 23:30). There the raw offset would put the repeated
   half hour in the previous day, although that day had already ended. `keySpans` delays such a
   transition until the clock reaches midnight again. A unit test checks, for **every zone**
   `Intl` knows and for day and week grids over a year, that `key(t)` and "last boundary `<= t`"
   pick the same bucket at every sampled instant. The spans themselves were checked against
   `Intl` for every zone, 2010–2030, every 3 h 11 min: no mismatch.

The helper is store-agnostic (`NormalizedTrends.grid`, `NormalizedRetention.grid`; the SQL pieces
are `localExpr` / `bucketKeyExpr` in `src/store/sql/dialect.ts`, `src/store/clickhouse/sql.ts` and
`src/store/mongo/expr.ts`). A new store needs no tz support of its own.

**Rollups.** The daily rollups stay UTC days. They answer a trends query only when its grid is UTC
(every span has offset 0) and the other rollup conditions hold. Any other zone takes the slow path.
We considered keeping rollups per zone, or hourly. Per-zone rollups multiply writes by the number
of zones queried. Hourly rollups cost 24× the rows and still miss the 30- and 45-minute offsets.
Both were rejected for now. `eventNames()` keeps its UTC `lastSeen` days.

**Capabilities.** `timeZones: true` on memory, Postgres, SQLite/libsql, DuckDB, MySQL/MariaDB,
TimescaleDB, ClickHouse and MongoDB. `DEFAULT_CAPABILITIES.timeZones` stays `false`, so a third-party store
that spreads the defaults doesn't claim it by accident.

**Conformance.** `zoneFixtures` (`@xtandard/events/testing`) adds hand-computed cases: New York
days and weeks across the 2026 spring-forward (a 23 h day, a 167 h week) and fall-back (a 25 h day
with the repeated hour, a 169 h week), Kolkata (+05:30) days, and retention by day and by week in
both. They run under `capabilities.timeZones`. A store without the flag must reject a zone with
`ReportLimitError`.

**Surface.** `Project.timezone: string` is validated on create, update and static declaration, and
`/config` lists it per project. The HTTP bodies and OpenAPI carry `timezone` / `timeZone`. The
panel edits the project's zone in the settings card, and Insights and Retention get a time-zone
select (default: the project's). Date ranges count local days of the zone in use. The React hooks
pass `timeZone` through.

## Limits

- Offsets come from the runtime's `Intl` data (ICU's tz database), not from the database server, so
  a stale runtime gives stale rules. Every store agrees with the TypeScript side, because it never
  reads the server's.
- Two offset changes less than a day apart are not detected. No zone in the modern tz data has
  them.
- Offsets with seconds (local mean time before about 1900) bucket correctly, but their `at` labels
  fall back to UTC (`Z`), because ISO-8601 offsets have no seconds.
- A calendar day a zone skipped entirely (Samoa, 2011-12-30) is an empty bucket that starts where
  the next one does.
- A non-UTC report reads raw events (no rollups). With the 366-day range limit this costs the same
  as any filtered trends query.

## Consequences

- Reports are correct in any IANA zone on every bundled store, with one shared implementation of
  the zone rules and no tz configuration on database servers.
- `at` strings carry the zone's offset instead of `Z` for non-UTC reports. UTC output is unchanged.
- `Project.timezone` widens from `"UTC"` to `string`: a type change for code that switched on the
  literal.

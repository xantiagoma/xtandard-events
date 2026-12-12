# ADR 0005 — Reports: semantics, limits, buckets, rollups

**Status:** Accepted

## Context

Mixpanel, Amplitude and PostHog each define funnels and retention slightly differently. We need one
definition that Postgres and SQLite can both compute in bounded SQL and the memory store can compute
in a loop, so every store gives the same answer.

## Decision

The exact semantics are in PLAN.md ("Report semantics") and in `src/reports/reference.ts`. In short:

- **Trends:** count / uniques (persons or accounts) / sum of a numeric property, by UTC day or ISO
  week, up to 5 series, one breakdown (top 10 + `$other`, missing = `(none)`).
- **Funnels:** 2–6 ordered steps, conversion window (default 14 d, max 90 d), the range bounds the
  first step, greedy earliest chain per first-step event, a person's best chain counts; strictly
  later timestamps for each next step; optional breakdown on the first step's field.
- **Retention:** first-seen (or first `startEvent`) cohorts by day / week, return event (default any),
  up to 26 periods.
- **Timelines:** keyset `(timestamp, id)` newest first, by person (all its ids), account or id.
- **Limits** (`ReportLimitError`, 400): range ≤ 366 days, ≤ 6 steps, ≤ 26 periods, ≤ 5 series.
- **UTC only in 0.1.** A project `timezone` field exists (always `"UTC"`). Time-zone buckets came
  in 0.2: see ADR 0014, which replaced the per-engine `AT TIME ZONE` plan here with boundaries
  computed in TypeScript and plain offset arithmetic in every store.
- **Rollups:** `daily_rollups(project, day, event, count)` maintained in the same transaction as
  the insert; trends use it for `math: "total"` without `where` or breakdown. The conformance suite
  checks both paths agree, including after `deletePerson`.
- **Property filters** are `@xtandard/lib/filters` `ColumnFilter[]` over an allow-listed field
  grammar; each store renders them (memory: `filters/memory`; SQL: the JSON-path expression per
  engine as the column of a dynamically built spec).

## Consequences

- Numbers match across stores by construction and by test.
- "Unordered" funnels, time-zone buckets, saved cohorts and paths are explicit 0.2+ work.

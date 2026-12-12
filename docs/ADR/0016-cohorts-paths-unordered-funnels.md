# ADR 0016 — Saved cohorts, paths and unordered funnels

**Status:** Accepted (0.2; extends ADR 0005, which listed all three as 0.2+ work)

## Context

ADR 0005 fixed trends, ordered funnels and retention. Three questions product teams ask next are
still missing:

- "Of the people who did A, B and C in any order, how many did all three?" (unordered funnels);
- "Show me this group of people everywhere" (saved cohorts as a filter on every report);
- "What do people do right after signing up, or right before they buy?" (paths / flows).

ADR 0003 applies as for every report: the semantics below come first, then hand-computed fixtures
(`reportFixtures.cohorts`, `.paths`, `.unorderedFunnels` in `src/testing/fixtures.ts`), then the
reference implementation (`src/reports/reference.ts`, `src/reports/cohorts.ts`), then every store.
A store that can't compute one sets its capability flag to `false` and the conformance suite skips
those cases by flag.

## Decision

### 1. Unordered funnels

`FunnelQuery.order: "ordered" | "unordered"` (default `"ordered"`, ADR 0005 unchanged).

- **Anchor.** Every event in `[from, to)` that matches **any** step (its `event` and `where`) is a
  candidate anchor at `ta`. No step is special: in an unordered funnel the first thing a unit does
  can be any step.
- **Window.** For an anchor, step `k` is **completed** when the unit has a step-`k` event with
  `ta <= t <= ta + windowMs`. Its time is the first such `t`. The anchor completes its own step
  at `ta`. An event that matches several steps completes each of them (name distinct events in
  the steps; the panel does).
- **Depth** = the number of completed steps. A unit's chain is its deepest anchor; ties pick the
  earliest `ta`, then the smallest event id (the ordered rule).
- **Counts.** Step `k`'s `count` is the number of units whose depth is at least `k + 1`: "did at
  least `k + 1` of the steps, in any order". The step `label` / `event` stay the query's; only
  the order of completion is free. `conversion` and `stepConversion` follow from the counts as
  in ordered funnels.
- **Chain times.** The completed steps' times sorted ascending (ties by step index): `s₀ = ta`,
  `s₁`, … `avgSecondsFromPrevious` at step `k` averages `s_k − s_{k−1}` over units with depth at
  least `k + 1`.
- **Breakdown** reads the chosen anchor event.

SQL stores compute "first step-`k` time at or after the anchor" with the ordered funnel's running
`MIN` over the anchor rows and step-`k` rows scanned newest first. At equal times the event row
sorts first, so a same-millisecond event counts (`>=`, where the ordered funnel needs `>`). The
`k`-th smallest completed time is a `CASE` over each time's rank, which is a sum of comparisons
with `n ≤ 6` arms. ClickHouse uses the same window shape. MongoDB uses a `range: [0, "unbounded"]`
window and `$sortArray`.

### 2. Saved cohorts

A cohort is a saved, named filter over persons:

```ts
{ id: "coh_…", project, name, description?, filter, createdAt, updatedAt }
```

stored in the kit KV config storage at `evt/cohorts/{project}/{id}`. The store holds no cohort
rows. Membership is computed at query time, so a cohort is always current.

**Filter AST** (`CohortFilter`, builders `did()`, `didNot()`, `traits()`, `and()`, `or()`):

| Node                                                | A person matches when                                                                                                                            |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `{ type: "did", event, atLeast?, within?, where? }` | it has `>= atLeast` (default 1) non-bot events named `event` (`"$any"`: any activity) that match `where` in the last `within` days before `asOf` |
| `{ type: "didNot", event, within?, where? }`        | it has none of those events                                                                                                                      |
| `{ type: "traits", where }`                         | its **person** traits match `where` (fields `traits.<path>` only, the typed reads of ADR 0005)                                                   |
| `{ type: "and" / "or", filters }`                   | all / any of `filters` match                                                                                                                     |

- **Window.** `within` is whole days, 1 to `maxRangeDays`: events with
  `asOf − within·24 h <= t < asOf`. Without `within`, every event before `asOf`.
- **Universe.** The project's persons (the persons table). An event counts for a person through
  the identities table. Events of distinct ids that map to no person count for no one. A person
  without events matches `didNot` and never matches `did`.
- **Limits.** At most 20 nodes, nesting depth at most 4, `atLeast` 1–10 000, an `and` / `or`
  needs at least one child. A traits filter on a non-`traits.` field is a `ValidationError`.
- **Members.** `store.cohortMembers(project, filter, { asOf, cursor, limit, groupId })` returns
  person ids sorted by code point and keyset-paged (default 100, max 1000).
  `store.cohortCount(project, filter, { asOf, groupId })` counts them. `groupId` keeps members of
  that account only (a group-scoped viewer). `asOf` defaults to now.
- **As a report filter.** `TrendsQuery`, `FunnelQuery`, `RetentionQuery` and `PathsQuery` take
  `cohort?: string | CohortFilter`. The engine resolves a saved id to its filter. A store
  receives the filter and rejects an unresolved id with a `ValidationError`. An event counts only
  when its person is a member. Retention's first-seen cohorts keep members only. Membership is
  taken **as of the report's `to`**, so a report over a closed range reads the same tomorrow. The
  rollup fast path is off for cohort-filtered trends.
- **SQL.** The filter becomes a boolean over a persons row `p`: `did` is
  `p.id IN (SELECT i.person_id … GROUP BY … HAVING COUNT(*) >= n)`, `didNot` is `NOT IN`,
  `traits` is the JSON-path filter over `p.traits`, and `and` / `or` are `AND` / `OR`. A report
  restricts its events with
  `e.distinct_id IN (SELECT distinct_id FROM identities WHERE person_id IN (members))`. This is
  one statement, and no engine needs `INTERSECT`. ClickHouse uses the same shape over `FINAL`
  tables.
- **MongoDB** has no correlated subqueries in a pipeline. It computes the member ids first: each
  `did` is an aggregation, each `traits` a `find`, and the boolean is set algebra in TypeScript.
  Then it filters reports with `$in`. This is bounded by the 16 MB command size, roughly
  400 000 members per cohort filter (docs/STORE.md).

**Engine.** `events.cohorts.create / list / get / update / delete / members / count`. `before` /
`after` hooks: `cohort.create`, `cohort.update`, `cohort.delete`. Deleting a project deletes its
cohorts.

**HTTP.** `GET /api/projects/:project/cohorts`, `POST …/cohorts`, `GET / PATCH / DELETE
…/cohorts/:id`, `GET …/cohorts/:id/members` (`{ items, next, size }`), `POST …/cohorts/preview`
(the size and first page of an unsaved filter, for the builder). Reading definitions and sizes
needs `events:read`. Writing needs the new mutating action `cohorts:write`, which the `analyst`
and `admin` roles get. Member lists enumerate persons, so they also need `persons:read`. A
group-scoped viewer gets the members of its account only. `cohorts:write` is not grantable to
viewer tokens.

### 3. Paths

`query.paths({ project, from, to, start?, end?, steps?, windowMs?, unit?, where?, limit?,
collapseRepeats?, exclude?, cohort? })` → `{ direction, units, nodes, links }`.

- **Path events** are a unit's non-bot activity events (`track` / `page` / `screen`) that match
  `where` and are not named in `exclude`. They are ordered by `(timestamp, id)`. Pages and
  screens are `$page` / `$screen`, as in every report.
- **Anchor.** With `start`, it is the unit's first path event named `start` with `t` in
  `[from, to)`, and the path runs forward (`direction: "after"`). With `end`, it is the unit's
  first path event named `end` in range, and the path runs backward (`"before"`). With neither,
  it is the unit's first path event in range, running forward. `start` and `end` together, or
  either one listed in `exclude`, are `ValidationError`s.
- **Sequence.** The anchor, then the path events after it (`> (ta, ida)`, with
  `t <= ta + windowMs`) in time order. Backward, it is the path events before it
  (`< (ta, ida)`, with `t >= ta − windowMs`) newest first. The window replaces sessions; it
  defaults to 1 day, max 30 days. Events past `to` (or before `from`) may follow the anchor.
- **`collapseRepeats`** drops an event equal to the previous kept one in sequence order, so a run
  `A A A` keeps the `A` nearest the anchor. Then the sequence is cut to `steps` events (2–6,
  default 4). Step 0 is the anchor.
- **Nodes** `{ step, event, count, dropOff }`: units whose sequence has `event` at `step`.
  `dropOff` counts the units whose sequence ends there. It is always 0 at the last step, since
  nothing beyond `steps` is read.
- **Links** `{ step, from, to, count, avgSeconds }`: units with `from` at `step` and `to` at
  `step + 1`. `avgSeconds` is their mean `|t_{step+1} − t_step|`.
- **Top N.** Per step, events rank by node count (desc, then name), and the first `limit`
  (default 10, max 50) keep their name. The rest become one `"$other"` node, and its links are
  summed. This is a pure relabeling, so counts are conserved: a node at step `k ≥ 1` equals the
  sum of its incoming links, and `count − outgoing = dropOff`. We considered capping links per
  step instead. That breaks conservation (a node's count no longer equals its links), so the
  Sankey would not add up.
- **Order.** Nodes by step, count desc, event. Links by step, count desc, from, to.
- **Unit.** `unit: "group"` follows accounts; events without one are not path events.

SQL stores number the windowed sequence with `ROW_NUMBER()`, collapse with `LAG()`, read the
next step with `LEAD()`, and aggregate nodes and links in one statement. The top-N relabeling is
TypeScript over those aggregates. ClickHouse does the same with `row_number` / `lagInFrame` /
`leadInFrame`, and MongoDB with `$setWindowFields` (`$top`, `$shift`, `$documentNumber`).

### Capabilities

`unorderedFunnels`, `cohorts` and `paths` are new flags, `true` on memory, Postgres, SQLite /
libsql, DuckDB, MySQL / MariaDB, TimescaleDB, ClickHouse and MongoDB. `DEFAULT_CAPABILITIES`
leaves them `false`, so a third-party store that spreads the defaults doesn't claim them. With
the flag off, `order: "unordered"` or a `cohort` is a `ReportLimitError`, and `paths` /
`cohorts.members` are `UnsupportedError`s (501). `paths`, `cohortMembers` and `cohortCount` are
optional methods of the port.

The companion-identity stores (ADR 0013 amendment) came later. Tinybird reports
`unorderedFunnels` and `paths` with the ClickHouse statements, over the identity map inlined from
the companion. It reports `cohorts: false`, because a cohort reads person traits and events
together and they live in two stores. Analytics Engine, which is sampled and has no funnels,
keeps all three `false`. The companion wrapper forwards an optional backend `paths` and always
reports `cohorts: false`. Conformance cases for unordered funnels and cohort-filtered funnels or
retention skip on a store that has no funnels or retention at all.

### Surface

The panel gets a **Paths** view (a hand-written SVG Sankey, no chart dependency), a **Cohorts**
view (builder, live size, member list), a cohort picker in Insights, Funnels, Retention and
Paths, and an order switch on Funnels. The React hooks are `usePaths` and `useCohorts`.

## Consequences

- Every store computes the three reports from the same fixtures. A new store needs window
  functions (or an equivalent) for paths and unordered funnels, and correlated `IN` subqueries
  for cohorts.
- Cohort membership is computed, never stored. That is always fresh, but a cohort filter costs
  one extra subquery per report. Precomputed cohort tables are left for a later ADR, if volume
  needs them.
- `"$other"` is a reserved node name in paths, as it already is in breakdowns.

/**
 * The ADR 0016 report SQL of the shared Drizzle layer: cohort membership as a predicate over a
 * persons row, unordered funnels and paths. Each statement reproduces `src/reports/reference.ts`
 * / `src/reports/cohorts.ts`; the conformance suite checks it on every engine (Postgres, SQLite,
 * DuckDB, MySQL / MariaDB, TimescaleDB).
 *
 * @module
 */

import { sql, type SQL } from "drizzle-orm";
import { ACTIVITY_TYPES } from "../../schema.ts";
import { leafRange, type CohortScope, type NormalizedCohort } from "../../reports/cohorts.ts";
import type { NormalizedFunnel, NormalizedPaths } from "../../reports/validate.ts";
import { breakdownExpr, filterExpr, matchExpr, PERSON_EXPR, type Dialect } from "./dialect.ts";

/** What the builders need from the store. */
export interface SqlReportContext {
  d: Dialect;
  T: { events: SQL; identities: SQL; persons: SQL; members: SQL };
  /** `MATERIALIZED ` where the engine has it. */
  mat: SQL;
  /** `e` is not a bot event. */
  notBot: SQL;
  /** `LEFT JOIN identities i` on `e`. */
  identityJoin: SQL;
}

const ACTIVITY_SQL = sql.raw(`(${ACTIVITY_TYPES.map((t) => `'${t}'`).join(", ")})`);
const int = (n: number): SQL => sql.raw(String(Math.trunc(n)));

// ─── Cohorts ────────────────────────────────────────────────────────────────────────────────

/** A boolean over a persons row `p`: whether it matches the cohort filter as of `asOf`. */
export function cohortPredicate(
  c: SqlReportContext,
  project: string,
  f: NormalizedCohort,
  asOf: number,
): SQL {
  switch (f.type) {
    case "and":
    case "or": {
      const op = f.type === "and" ? sql` AND ` : sql` OR `;
      return sql`(${sql.join(
        f.filters.map((x) => cohortPredicate(c, project, x, asOf)),
        op,
      )})`;
    }
    case "traits":
      return filterExpr(c.d, f.where, "p");
    case "did":
    case "didNot": {
      const { from, to } = leafRange(f, asOf);
      const since = from === null ? sql`` : sql` AND e.timestamp >= ${from}`;
      const having =
        f.type === "did" && f.atLeast > 1 ? sql` HAVING COUNT(*) >= ${int(f.atLeast)}` : sql``;
      const sub = sql`SELECT i.person_id FROM ${c.T.events} e JOIN ${c.T.identities} i ON i.project = e.project AND i.distinct_id = e.distinct_id WHERE e.project = ${project} AND ${c.notBot} AND ${matchExpr(f.event)} AND ${filterExpr(c.d, f.where)} AND e.timestamp < ${to}${since} GROUP BY i.person_id${having}`;
      return f.type === "did" ? sql`(p.id IN (${sub}))` : sql`(p.id NOT IN (${sub}))`;
    }
  }
}

/** `SELECT p.id` of the members (persons alias `p`). */
export const cohortMembersSql = (c: SqlReportContext, project: string, scope: CohortScope): SQL =>
  sql`SELECT p.id FROM ${c.T.persons} p WHERE p.project = ${project} AND ${cohortPredicate(c, project, scope.filter, scope.asOf)}`;

/**
 * A condition on an events row `e`: its distinct id maps to a member (`TRUE` without a cohort).
 * Events of unmapped ids never match.
 */
export function cohortEventCond(
  c: SqlReportContext,
  project: string,
  scope: CohortScope | null,
): SQL {
  if (scope === null) return sql`(1 = 1)`;
  return sql`(e.distinct_id IN (SELECT ci.distinct_id FROM ${c.T.identities} ci WHERE ci.project = ${project} AND ci.person_id IN (${cohortMembersSql(c, project, scope)})))`;
}

// ─── Unordered funnels ──────────────────────────────────────────────────────────────────────

/**
 * The unordered funnel statement (ADR 0016): one row per breakdown value with `n{k}` (units of
 * depth ≥ k + 1) and `d{k}` (their summed ms from the (k−1)-th to the k-th completed step).
 *
 * Every step event in `[from, to)` is an anchor (`ta`). Step k's first event at or after `ta`
 * is a running `MIN` over the unit's anchor rows and step-k rows scanned newest first; at equal
 * times the event row sorts first (`kind ASC`), so a same-millisecond event counts. Kept when
 * `<= ta + window`. The completed times are then sorted with a rank per time (`n ≤ 6`, so the
 * `CASE`s stay small) and the unit's anchor is its deepest, then earliest, then smallest id.
 */
export function unorderedFunnelSql(c: SqlReportContext, q: NormalizedFunnel, cohort: SQL): SQL {
  const { d, mat } = c;
  const n = q.steps.length;
  const W = int(q.windowMs);
  const bv = q.breakdown ? breakdownExpr(d, q.breakdown.field) : sql`''`;
  const u = q.unit === "group" ? sql`e.group_id` : PERSON_EXPR;
  const join = q.unit === "person" ? c.identityJoin : sql``;
  const unitCond = q.unit === "group" ? sql` AND e.group_id IS NOT NULL` : sql``;
  const ctes: SQL[] = [];
  q.steps.forEach((step, k) => {
    ctes.push(
      sql`${sql.raw(`s${k}`)} AS ${mat}(SELECT ${u} AS u, e.timestamp AS t, e.id AS id, ${bv} AS bv FROM ${c.T.events} e ${join} WHERE e.project = ${q.project} AND ${c.notBot} AND ${matchExpr(step.event)} AND ${filterExpr(d, step.where)} AND e.timestamp >= ${q.from} AND e.timestamp < ${q.to + q.windowMs} AND ${cohort}${unitCond})`,
    );
  });
  const anchors = q.steps
    .map((_, k) => `SELECT u, t, id, bv FROM s${k} WHERE t < ${q.to}`)
    .join(" UNION ");
  ctes.push(sql`a AS ${mat}(SELECT DISTINCT u, t AS ta, id, bv FROM (${sql.raw(anchors)}) x)`);
  for (let k = 0; k < n; k++) {
    const carried = ["ta", "id", "bv", ...Array.from({ length: k }, (_, j) => `f${j}`)];
    const cols = carried.join(", ");
    const nulls = carried.map(() => "NULL").join(", ");
    const prev = k === 0 ? "a" : `c${k - 1}`;
    ctes.push(
      sql`${sql.raw(`v${k}`)} AS ${mat}(SELECT u, ta AS tt, 1 AS kind, ${sql.raw(cols)} FROM ${sql.raw(prev)} UNION ALL SELECT u, t AS tt, 0 AS kind, ${sql.raw(nulls)} FROM ${sql.raw(`s${k}`)})`,
    );
    ctes.push(
      sql`${sql.raw(`c${k}`)} AS ${mat}(SELECT u, ${sql.raw(cols)}, CASE WHEN nx <= ta + ${W} THEN nx END AS ${sql.raw(`f${k}`)} FROM (SELECT ${sql.raw(`v${k}`)}.*, MIN(CASE WHEN kind = 0 THEN tt END) OVER (PARTITION BY u ORDER BY tt DESC, kind ASC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS nx FROM ${sql.raw(`v${k}`)}) z WHERE kind = 1)`,
    );
  }
  const f = (j: number) => `f${j}`;
  const depth = Array.from(
    { length: n },
    (_, j) => `CASE WHEN ${f(j)} IS NULL THEN 0 ELSE 1 END`,
  ).join(" + ");
  // rank of f_j among the completed times (ties by step index)
  const rank = (j: number) =>
    Array.from({ length: n }, (_, i) => i)
      .filter((i) => i !== j)
      .map(
        (i) =>
          `CASE WHEN ${f(i)} IS NOT NULL AND (${f(i)} < ${f(j)}${i < j ? ` OR ${f(i)} = ${f(j)}` : ""}) THEN 1 ELSE 0 END`,
      )
      .join(" + ") || "0";
  const ranks = Array.from({ length: n }, (_, j) => `${rank(j)} AS r${j}`).join(", ");
  ctes.push(
    sql`dr AS (SELECT c.*, ${sql.raw(depth)} AS depth, ${sql.raw(ranks)} FROM ${sql.raw(`c${n - 1}`)} c)`,
  );
  const sorted = Array.from(
    { length: n },
    (_, m) =>
      `CASE ${Array.from({ length: n }, (_, j) => `WHEN ${f(j)} IS NOT NULL AND r${j} = ${m} THEN ${f(j)}`).join(" ")} END AS t${m}`,
  ).join(", ");
  ctes.push(sql`d AS (SELECT u, ta, id, bv, depth, ${sql.raw(sorted)} FROM dr)`);
  ctes.push(
    sql`r AS (SELECT d.*, ROW_NUMBER() OVER (PARTITION BY d.u ORDER BY d.depth DESC, d.ta ASC, d.id ASC) AS rn FROM d)`,
  );
  const cols = [`COUNT(*) AS n0`];
  for (let k = 1; k < n; k++) {
    cols.push(`SUM(CASE WHEN depth >= ${k + 1} THEN 1 ELSE 0 END) AS n${k}`);
    cols.push(`SUM(CASE WHEN depth >= ${k + 1} THEN t${k} - t${k - 1} ELSE 0 END) AS d${k}`);
  }
  return sql`WITH ${sql.join(ctes, sql`, `)} SELECT bv, ${sql.raw(cols.join(", "))} FROM r WHERE rn = 1 GROUP BY bv`;
}

// ─── Paths ──────────────────────────────────────────────────────────────────────────────────

/**
 * The paths statement (ADR 0016): rows `(kind, step, a, b, n, s)` — `kind = 0` is the anchors'
 * event `a` with `n` units (step 0), `kind = 1` the raw link `a → b` from `step` with `n` units
 * and `s` summed ms between them. `buildPaths` relabels and orders.
 *
 * Path events (`pe`) are filtered once; the anchor (`an`) is each unit's first matching one in
 * range by `(t, id)`; the window (`sq`) keeps events on the path's side of it; `LAG()` drops
 * repeats, `ROW_NUMBER()` numbers the steps and `LEAD()` reads each step's successor.
 */
export function pathsSql(c: SqlReportContext, q: NormalizedPaths, cohort: SQL): SQL {
  const { d, mat } = c;
  const W = int(q.windowMs);
  const after = q.direction === "after";
  const u = q.unit === "group" ? sql`e.group_id` : PERSON_EXPR;
  const join = q.unit === "person" ? c.identityJoin : sql``;
  const unitCond = q.unit === "group" ? sql` AND e.group_id IS NOT NULL` : sql``;
  const exclude = q.exclude.length
    ? sql` AND e.event NOT IN (${sql.join(
        q.exclude.map((x) => sql`${x}`),
        sql`, `,
      )})`
    : sql``;
  const anchorMatch =
    q.anchor === null ? sql`1` : sql`CASE WHEN ${matchExpr(q.anchor)} THEN 1 ELSE 0 END`;
  const range = after
    ? sql`e.timestamp >= ${q.from} AND e.timestamp < ${q.to + q.windowMs}`
    : sql`e.timestamp >= ${q.from - q.windowMs} AND e.timestamp < ${q.to}`;
  const side = after
    ? sql`(pe.t > an.ta OR (pe.t = an.ta AND pe.id >= an.ida)) AND pe.t <= an.ta + ${W}`
    : sql`(pe.t < an.ta OR (pe.t = an.ta AND pe.id <= an.ida)) AND pe.t >= an.ta - ${W}`;
  const dir = sql.raw(after ? "t ASC, id ASC" : "t DESC, id DESC");
  const collapse = q.collapseRepeats ? sql` WHERE pv IS NULL OR pv <> ev` : sql``;
  return sql`WITH pe AS ${mat}(SELECT ${u} AS u, e.timestamp AS t, e.id AS id, e.event AS ev, ${anchorMatch} AS am FROM ${c.T.events} e ${join} WHERE e.project = ${q.project} AND ${c.notBot} AND e.type IN ${ACTIVITY_SQL} AND ${filterExpr(d, q.where)}${exclude} AND ${cohort} AND ${range}${unitCond}),
an AS ${mat}(SELECT u, t AS ta, id AS ida FROM (SELECT u, t, id, ROW_NUMBER() OVER (PARTITION BY u ORDER BY t ASC, id ASC) AS rn FROM pe WHERE am = 1 AND t >= ${q.from} AND t < ${q.to}) z WHERE rn = 1),
sq AS ${mat}(SELECT pe.u, pe.t, pe.id, pe.ev FROM pe JOIN an ON an.u = pe.u WHERE ${side}),
cl AS (SELECT sq.u, sq.t, sq.id, sq.ev, LAG(sq.ev) OVER (PARTITION BY sq.u ORDER BY ${dir}) AS pv FROM sq),
nb AS (SELECT u, t, ev, ROW_NUMBER() OVER (PARTITION BY u ORDER BY ${dir}) - 1 AS step FROM cl${collapse}),
nx AS (SELECT u, t, ev, step, LEAD(ev) OVER (PARTITION BY u ORDER BY step) AS nev, LEAD(t) OVER (PARTITION BY u ORDER BY step) AS nt FROM nb WHERE step < ${int(q.steps)})
SELECT 0 AS kind, step, ev AS a, ev AS b, COUNT(*) AS n, SUM(0) AS s FROM nx WHERE step = 0 GROUP BY step, ev
UNION ALL
SELECT 1 AS kind, step, ev AS a, nev AS b, COUNT(*) AS n, SUM(ABS(nt - t)) AS s FROM nx WHERE nev IS NOT NULL GROUP BY step, ev, nev`;
}

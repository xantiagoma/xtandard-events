/**
 * The ClickHouse-SQL builder shared by the ClickHouse store and the ClickHouse-dialect stores that
 * follow it (Tinybird, Workers Analytics Engine; ADR 0013). Statements are plain strings; every
 * user value goes through a {@link ChBinder} — server-side query parameters (`{p0:String}` +
 * `param_p0=…`) for ClickHouse, escaped literals for SQL APIs without parameters. The only
 * inlined text is server-owned: table references, column names and integer constants.
 *
 * The report runners (`chTrends`, `chFunnel`, `chRetention`) reproduce
 * `src/reports/reference.ts` exactly (the conformance suite checks it): integer epoch-ms
 * bucketing, typed JSON reads (`JSONType` + `JSONExtract*` over `String` columns), `uniqExact`
 * for uniques and the funnel chain rule as window functions (ClickHouse's `windowFunnel` has no
 * step times and its own same-millisecond rules, so it can't reproduce `avgSecondsFromPrevious`
 * or the chosen first event).
 *
 * Internal — not a public subpath.
 *
 * @module
 */

import { sqlTextOp, type CompiledCond, type CompiledWhere } from "@xtandard/lib/filters";
import { ACTIVITY_TYPES, type EventType, type JsonObject, type StoredEvent } from "../../schema.ts";
import type { CompiledFilter, FieldRef } from "../../reports/fields.ts";
import { encodeCursor } from "../../reports/cursor.ts";
import type { NormalizedEventList, NormalizedExport } from "../../reports/list.ts";
import {
  buildPaths,
  byFirstCountThenValue,
  funnelSteps,
  type RawPathLink,
} from "../../reports/reference.ts";
import { leafRange, type CohortScope, type NormalizedCohort } from "../../reports/cohorts.ts";
import { bucketMs, DAY_MS } from "../../reports/time.ts";
import type { BucketGrid, OffsetSpan } from "../../reports/zone.ts";
import {
  ANY_EVENT,
  type NormalizedFunnel,
  type NormalizedPaths,
  type NormalizedRetention,
  type NormalizedSeries,
  type NormalizedTrends,
} from "../../reports/validate.ts";
import { compareEventNames, EVENT_NAME_WINDOW_MS, PROPERTY_KEY_SAMPLE } from "../shared.ts";
import {
  NONE_VALUE,
  OTHER_VALUE,
  type EventNameStat,
  type FunnelLine,
  type FunnelResult,
  type Interval,
  type Page,
  type PathsResult,
  type RetentionResult,
  type TrendsLine,
} from "../contract.ts";

// ─── Values ─────────────────────────────────────────────────────────────────────────────────

/** How values get into a statement: bound parameters or escaped literals. */
export interface ChBinder {
  /** Bound parameters (`param_<name>` values) collected so far; empty for literal binders. */
  readonly params: Record<string, string>;
  str(value: string): string;
  /** A safe integer (epoch ms, counts). */
  int(value: number): string;
  /** A finite number. */
  float(value: number): string;
  /** A string list (for `IN`, `has`); may be empty. */
  strs(values: readonly string[]): string;
}

/** Escape a string as a ClickHouse single-quoted literal. */
export function quoteString(value: string): string {
  return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'").replaceAll("\0", "\\0")}'`;
}

/** Escape a parameter value for ClickHouse's escaped text format (how `param_` values parse). */
const escapeParam = (value: string): string =>
  value
    .replace(/\\/g, "\\\\")
    .replace(/\t/g, "\\t")
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replaceAll("\0", "\\0");

function safeInt(value: number): number {
  if (!Number.isSafeInteger(value)) throw new Error(`expected a safe integer, got ${value}`);
  return value;
}

function finite(value: number): number {
  if (!Number.isFinite(value)) throw new Error(`expected a finite number, got ${value}`);
  return value;
}

/** A binder that sends every value as a server-side query parameter (`{p0:String}`). */
export function paramBinder(): ChBinder {
  const params: Record<string, string> = {};
  let n = 0;
  const add = (type: string, value: string): string => {
    const name = `p${n++}`;
    params[name] = value;
    return `{${name}:${type}}`;
  };
  return {
    params,
    str: (v) => add("String", escapeParam(v)),
    int: (v) => add("Int64", String(safeInt(v))),
    float: (v) => add("Float64", String(finite(v))),
    // Array values use the quoted text format (`['a','b']`), then the escaped-format layer.
    strs: (vs) => add("Array(String)", escapeParam(`[${vs.map(quoteString).join(",")}]`)),
  };
}

/** A binder that inlines escaped literals (SQL APIs without query parameters). */
export function literalBinder(): ChBinder {
  return {
    params: {},
    str: quoteString,
    int: (v) => String(safeInt(v)),
    float: (v) => `toFloat64(${JSON.stringify(finite(v))})`,
    strs: (vs) => (vs.length ? `[${vs.map(quoteString).join(", ")}]` : "CAST([], 'Array(String)')"),
  };
}

/** Validate an identifier (database / table name): letters, digits and `_`. */
export function identifier(name: string, what = "identifier"): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(`Invalid ${what} ${JSON.stringify(name)}: use letters, digits and _`);
  }
  return name;
}

/** A backtick-quoted table reference. */
export const tableRef = (name: string): string => `\`${identifier(name, "table")}\``;

// ─── Event expressions (alias `e` = events, `i` = identities) ───────────────────────────────

const COLUMN_SQL: Record<string, string> = {
  event: "e.event",
  type: "e.type",
  distinctId: "e.distinct_id",
  userId: "e.user_id",
  anonymousId: "e.anonymous_id",
  groupId: "e.group_id",
  country: "e.country",
  region: "e.region",
  city: "e.city",
};

const SEGMENT = /^[A-Za-z0-9_$-]+$/;
const NUMBER_TYPES = "('Int64', 'UInt64', 'Double')";

function jsonArgs(col: string, path: readonly string[], p: ChBinder): string {
  if (path.length === 0 || !path.every((s) => SEGMENT.test(s))) {
    throw new Error(`invalid JSON path ${JSON.stringify(path)}`);
  }
  return [col, ...path.map((s) => p.str(s))].join(", ");
}

/** A string at `path` of a JSON `String` column, else NULL. */
export const jsonText = (col: string, path: readonly string[], p: ChBinder): string => {
  const a = jsonArgs(col, path, p);
  return `if(JSONType(${a}) = 'String', JSONExtractString(${a}), NULL)`;
};

/** A finite number at `path`, else NULL. */
export const jsonNumber = (col: string, path: readonly string[], p: ChBinder): string => {
  const a = jsonArgs(col, path, p);
  return `if(JSONType(${a}) IN ${NUMBER_TYPES}, JSONExtractFloat(${a}), NULL)`;
};

/** A boolean at `path` (as `UInt8` 1 / 0), else NULL. */
export const jsonBool = (col: string, path: readonly string[], p: ChBinder): string => {
  const a = jsonArgs(col, path, p);
  return `if(JSONType(${a}) = 'Bool', JSONExtractBool(${a}), NULL)`;
};

/** The breakdown text at `path`: a string, or the JSON text of a number / boolean, else NULL. */
export const jsonBreakdown = (col: string, path: readonly string[], p: ChBinder): string => {
  const a = jsonArgs(col, path, p);
  return `multiIf(JSONType(${a}) = 'String', JSONExtractString(${a}), JSONType(${a}) IN ('Int64', 'UInt64', 'Double', 'Bool'), JSONExtractRaw(${a}), NULL)`;
};

const jsonCol = (ref: Extract<FieldRef, { type: "json" }>, alias = "e"): string =>
  `${alias}.${ref.root}`;

/**
 * The value a filter of `kind` reads (see `src/reports/fields.ts`). JSON paths read `alias`'s
 * columns (default `e`; `p` reads a persons row's `traits`).
 */
export function fieldExpr(ref: FieldRef, kind: string, p: ChBinder, alias = "e"): string {
  if (ref.type === "column") return COLUMN_SQL[ref.column]!;
  if (kind === "number") return jsonNumber(jsonCol(ref, alias), ref.path, p);
  if (kind === "boolean") return jsonBool(jsonCol(ref, alias), ref.path, p);
  return jsonText(jsonCol(ref, alias), ref.path, p);
}

/** A numeric `properties.` value (for `sum`). */
export const numberExpr = (ref: FieldRef, p: ChBinder): string =>
  ref.type === "column" ? "CAST(NULL, 'Nullable(Float64)')" : jsonNumber(jsonCol(ref), ref.path, p);

/** The breakdown value of an event, `"(none)"` when missing. */
export function breakdownExpr(ref: FieldRef, p: ChBinder): string {
  const raw =
    ref.type === "column" ? COLUMN_SQL[ref.column]! : jsonBreakdown(jsonCol(ref), ref.path, p);
  return `coalesce(${raw}, ${p.str(NONE_VALUE)})`;
}

const ACTIVITY_SQL = `(${ACTIVITY_TYPES.map((t) => `'${t}'`).join(", ")})`;

/** `e` matches an event name (`"$any"`: track / page / screen). */
export const matchExpr = (name: string, p: ChBinder): string =>
  name === ANY_EVENT ? `e.type IN ${ACTIVITY_SQL}` : `e.event = ${p.str(name)}`;

/** Not a kept bot event. */
export const NOT_BOT = "e.bot = 0";

/** The person an event counts for (needs the `i` identities join, `join_use_nulls = 1`). */
export const PERSON_EXPR = "coalesce(i.person_id, e.distinct_id)";

/** Floor-mod in integer arithmetic (ClickHouse `%` truncates toward zero). */
const pmod = (expr: string, m: number): string => `(((${expr}) % ${m} + ${m}) % ${m})`;

/** Start (epoch ms) of the UTC day / ISO week containing the epoch-ms `expr` (an `Int64`). */
export function bucketExpr(expr: string, interval: Interval): string {
  const day = `((${expr}) - ${pmod(expr, DAY_MS)})`;
  if (interval === "day") return day;
  // Monday of day index d: d − ((d + 3) mod 7)
  return `(${day} - ${pmod(`intDiv(${day}, ${DAY_MS}) + 3`, 7)} * ${DAY_MS})`;
}

/**
 * The local wall-clock time of the epoch-ms `expr` (as if UTC): `expr + offset`, the offset
 * picked from the zone's spans with `multiIf` (ADR 0014). UTC is `expr` itself. Every constant
 * is a server-computed integer.
 */
export function localExpr(expr: string, spans: readonly OffsetSpan[]): string {
  if (spans.length === 1) {
    const off = spans[0]!.offsetMs;
    return off === 0 ? expr : `((${expr}) + ${off})`;
  }
  const arms = spans.slice(0, -1).map((s) => `(${expr}) < ${s.until}, ${s.offsetMs}`);
  return `((${expr}) + multiIf(${arms.join(", ")}, ${spans.at(-1)!.offsetMs}))`;
}

/** The bucket key of the epoch-ms `expr` in a report's grid (map back with `grid.indexOfKey`). */
export const bucketKeyExpr = (expr: string, grid: BucketGrid): string =>
  bucketExpr(localExpr(expr, grid.spans), grid.interval);

/** Render a compiled filter, or `1 = 1` when there is none (JSON paths read `alias`'s columns). */
export function filterExpr(filter: CompiledFilter | null, p: ChBinder, alias = "e"): string {
  if (!filter) return "(1 = 1)";
  const render = (w: CompiledWhere): string => {
    switch (w.type) {
      case "cond":
        return condExpr(filter, w.cond, p, alias);
      case "not":
        return `(NOT ${render(w.node)})`;
      case "and":
      case "or": {
        if (w.nodes.length === 0) return w.type === "and" ? "(1 = 1)" : "(1 = 0)";
        return `(${w.nodes.map(render).join(w.type === "and" ? " AND " : " OR ")})`;
      }
    }
  };
  return render(filter.where);
}

function value(v: unknown, p: ChBinder): string {
  if (typeof v === "boolean") return v ? "1" : "0";
  if (typeof v === "number") return p.float(v);
  return p.str(String(v));
}

function condExpr(filter: CompiledFilter, c: CompiledCond, p: ChBinder, alias: string): string {
  const field = filter.fields[c.field];
  if (!field) throw new Error(`unknown compiled field ${c.field}`);
  const x = fieldExpr(field.ref, field.kind, p, alias);
  switch (c.op) {
    case "eq":
      return `(${x} = ${value(c.value, p)})`;
    case "ne":
      return `(${x} <> ${value(c.value, p)})`;
    case "lt":
      return `(${x} < ${value(c.value, p)})`;
    case "gt":
      return `(${x} > ${value(c.value, p)})`;
    case "lte":
      return `(${x} <= ${value(c.value, p)})`;
    case "gte":
      return `(${x} >= ${value(c.value, p)})`;
    case "isNull":
      return `(${x} IS NULL)`;
    case "isNotNull":
      return `(${x} IS NOT NULL)`;
    case "inArray":
    case "notInArray": {
      if (c.values.length === 0) return c.op === "inArray" ? "(1 = 0)" : "(1 = 1)";
      const list = c.values.map((v) => value(v, p)).join(", ");
      return c.op === "inArray" ? `(${x} IN (${list}))` : `(${x} NOT IN (${list}))`;
    }
    case "contains":
    case "startsWith":
    case "endsWith":
    case "like":
    case "ilike":
    case "notIlike": {
      // ClickHouse LIKE is case-sensitive and honours `\` escapes, like Postgres `ESCAPE '\'`.
      const { op, pattern } = sqlTextOp(c.op, c.value);
      if (op === "like") return `(${x} LIKE ${p.str(pattern)})`;
      if (op === "ilike") return `(${x} ILIKE ${p.str(pattern)})`;
      return `(NOT (${x} ILIKE ${p.str(pattern)}))`;
    }
    default:
      throw new Error(`unsupported filter operator ${c.op}`);
  }
}

// ─── Rows ───────────────────────────────────────────────────────────────────────────────────

/** A result row (`FORMAT JSON` with `output_format_json_quote_64bit_integers = 0`). */
export type ChRow = Record<string, unknown>;

/** The events table's columns, in insert / select order. */
export const EVENT_COLUMNS = [
  "id",
  "project",
  "message_id",
  "type",
  "event",
  "distinct_id",
  "user_id",
  "anonymous_id",
  "group_id",
  "timestamp",
  "received_at",
  "sent_at",
  "properties",
  "traits",
  "context",
  "ip",
  "country",
  "region",
  "city",
  "bot",
] as const;

/** `e.`-qualified event columns for a `SELECT`. */
export const EVENT_SELECT = EVENT_COLUMNS.map((c) => `e.${c} AS ${c}`).join(", ");

/** A number from a JSON row value (numbers, or numeric strings when 64-bit ints are quoted). */
export const num = (v: unknown): number => (typeof v === "number" ? v : Number(v));
const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const json = (v: unknown): JsonObject | null =>
  v === null || v === undefined || v === "" ? null : (JSON.parse(String(v)) as JsonObject);
/** A boolean from a `Bool` / `UInt8` row value. */
export const truthy = (v: unknown): boolean => v === true || v === 1 || v === "1" || v === "true";

/** The JSONEachRow insert row of an event (JSON columns as text). */
export function eventRow(e: StoredEvent): Record<string, unknown> {
  return {
    id: e.id,
    project: e.project,
    message_id: e.messageId,
    type: e.type,
    event: e.event,
    distinct_id: e.distinctId,
    user_id: e.userId,
    anonymous_id: e.anonymousId,
    group_id: e.groupId,
    timestamp: e.timestamp,
    received_at: e.receivedAt,
    sent_at: e.sentAt,
    properties: JSON.stringify(e.properties ?? {}),
    traits: e.traits === null || e.traits === undefined ? null : JSON.stringify(e.traits),
    context: JSON.stringify(e.context ?? {}),
    ip: e.ip,
    country: e.country,
    region: e.region,
    city: e.city,
    bot: e.bot === true,
  };
}

/** A selected events row back to a {@link StoredEvent}. */
export function toStoredEvent(r: ChRow): StoredEvent {
  return {
    id: String(r.id),
    project: String(r.project),
    messageId: String(r.message_id),
    type: r.type as EventType,
    event: String(r.event),
    distinctId: String(r.distinct_id),
    userId: str(r.user_id),
    anonymousId: str(r.anonymous_id),
    groupId: str(r.group_id),
    timestamp: num(r.timestamp),
    receivedAt: num(r.received_at),
    sentAt: r.sent_at === null || r.sent_at === undefined ? null : num(r.sent_at),
    properties: json(r.properties) ?? {},
    traits: json(r.traits),
    context: json(r.context) ?? {},
    ip: str(r.ip),
    country: str(r.country),
    region: str(r.region),
    city: str(r.city),
    bot: truthy(r.bot),
  };
}

// ─── Report sources ─────────────────────────────────────────────────────────────────────────

/** Where the reports read from, and how they run a statement. */
export interface ChReportSource {
  /** The events table reference (alias `e` is added by the builder). */
  events: string;
  /**
   * The identity map as a subquery yielding `(distinct_id, person_id)` for a project, or `null`
   * when a person is its distinct id (stores without identity tables).
   */
  identities: ((project: string, p: ChBinder) => string) | null;
  /** Persons as a subquery yielding `(id, first_seen)` (retention's default cohort), or `null`. */
  persons: ((project: string, p: ChBinder) => string) | null;
  /**
   * Persons as a subquery yielding `(id, traits)` (cohort filters, ADR 0016). Absent: the
   * source has no cohorts.
   */
  personTraits?: (project: string, p: ChBinder) => string;
  /** A fresh binder per statement. */
  binder(): ChBinder;
  /** Run a `SELECT` and return its rows. */
  select(sql: string, params: Record<string, string>): Promise<ChRow[]>;
}

const identityJoin = (src: ChReportSource, project: string, p: ChBinder): string =>
  src.identities
    ? `LEFT JOIN (${src.identities(project, p)}) AS i ON i.distinct_id = e.distinct_id`
    : "";

const personExpr = (src: ChReportSource): string =>
  src.identities ? PERSON_EXPR : "e.distinct_id";

const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

// ─── Cohorts (ADR 0016) ─────────────────────────────────────────────────────────────────────

/** A boolean over a persons row `p` (`id`, `traits`): whether it matches `f` as of `asOf`. */
export function cohortPredicate(
  src: ChReportSource,
  project: string,
  f: NormalizedCohort,
  asOf: number,
  p: ChBinder,
): string {
  switch (f.type) {
    case "and":
    case "or":
      return `(${f.filters.map((x) => cohortPredicate(src, project, x, asOf, p)).join(f.type === "and" ? " AND " : " OR ")})`;
    case "traits":
      return filterExpr(f.where, p, "p");
    case "did":
    case "didNot": {
      if (!src.identities) throw new Error("cohort filters need an identities source");
      const { from, to } = leafRange(f, asOf);
      const since = from === null ? "" : ` AND e.timestamp >= ${p.int(from)}`;
      const having =
        f.type === "did" && f.atLeast > 1 ? ` HAVING count() >= ${p.int(f.atLeast)}` : "";
      const sub = `SELECT i.person_id FROM ${src.events} AS e INNER JOIN (${src.identities(project, p)}) AS i ON i.distinct_id = e.distinct_id WHERE e.project = ${p.str(project)} AND ${NOT_BOT} AND ${matchExpr(f.event, p)} AND ${filterExpr(f.where, p)} AND e.timestamp < ${p.int(to)}${since} GROUP BY i.person_id${having}`;
      return f.type === "did" ? `(p.id IN (${sub}))` : `(p.id NOT IN (${sub}))`;
    }
  }
}

/** `SELECT p.id` of a cohort's members. */
export function cohortMembersSql(
  src: ChReportSource,
  project: string,
  scope: CohortScope,
  p: ChBinder,
): string {
  if (!src.personTraits) throw new Error("cohort filters need a personTraits source");
  return `SELECT p.id FROM (${src.personTraits(project, p)}) AS p WHERE ${cohortPredicate(src, project, scope.filter, scope.asOf, p)}`;
}

/** A condition on events row `e`: its distinct id maps to a member (`1 = 1` without a cohort). */
export function cohortEventCond(
  src: ChReportSource,
  project: string,
  scope: CohortScope | null,
  p: ChBinder,
): string {
  if (scope === null) return "(1 = 1)";
  if (!src.identities) throw new Error("cohort filters need an identities source");
  return `(e.distinct_id IN (SELECT distinct_id FROM (${src.identities(project, p)}) WHERE person_id IN (${cohortMembersSql(src, project, scope, p)})))`;
}

// ─── Trends ─────────────────────────────────────────────────────────────────────────────────

function seriesSource(
  src: ChReportSource,
  q: NormalizedTrends,
  s: NormalizedSeries,
  p: ChBinder,
): string {
  const needPerson = s.math === "uniques" && s.unit === "person";
  const v =
    s.math === "total"
      ? "1"
      : s.math === "sum"
        ? numberExpr(s.property!, p)
        : s.unit === "group"
          ? "e.group_id"
          : personExpr(src);
  const bv = q.breakdown ? `, ${breakdownExpr(q.breakdown.field, p)} AS bv` : "";
  return `SELECT ${bucketKeyExpr("e.timestamp", q.grid)} AS b${bv}, ${v} AS v FROM ${src.events} AS e ${needPerson ? identityJoin(src, q.project, p) : ""} WHERE e.project = ${p.str(q.project)} AND ${NOT_BOT} AND e.timestamp >= ${p.int(q.from)} AND e.timestamp < ${p.int(q.to)} AND ${matchExpr(s.event, p)} AND ${filterExpr(s.where, p)} AND ${cohortEventCond(src, q.project, q.cohort, p)}`;
}

const aggOf = (s: NormalizedSeries): string =>
  s.math === "total" ? "count()" : s.math === "sum" ? "sum(x.v)" : "uniqExact(x.v)";

/** `bv` restriction for the breakdown passes. */
type BvCond = { in: string[] } | { notIn: string[] } | null;

async function aggregate(
  src: ChReportSource,
  q: NormalizedTrends,
  s: NormalizedSeries,
  by: { bucket: boolean; bv: boolean },
  cond: BvCond = null,
): Promise<ChRow[]> {
  const p = src.binder();
  const cols: string[] = [];
  if (by.bucket) cols.push("x.b");
  if (by.bv) cols.push("x.bv");
  const select = cols.length ? `${cols.map((c) => `${c} AS ${c.slice(2)}`).join(", ")}, ` : "";
  const group = cols.length ? ` GROUP BY ${cols.join(", ")}` : "";
  const inner = seriesSource(src, q, s, p);
  const where =
    cond === null
      ? ""
      : "in" in cond
        ? ` WHERE has(${p.strs(cond.in)}, x.bv)`
        : ` WHERE NOT has(${p.strs(cond.notIn)}, x.bv)`;
  return src.select(
    `SELECT ${select}${aggOf(s)} AS n FROM (${inner}) AS x${where}${group}`,
    p.params,
  );
}

function lineFrom(
  q: NormalizedTrends,
  index: number,
  rows: ChRow[],
  total: number,
  breakdown?: string,
): TrendsLine {
  const { grid } = q;
  const values = Array.from({ length: grid.count }, () => 0);
  for (const r of rows) {
    const i = grid.indexOfKey(num(r.b));
    if (i >= 0 && i < grid.count) values[i] = num(r.n ?? 0);
  }
  return {
    series: index,
    label: q.series[index]!.label,
    ...(breakdown === undefined ? {} : { breakdown }),
    buckets: values.map((value, i) => ({ at: grid.labels[i]!, value })),
    total,
  };
}

/** Trends over the events table (the slow path; see `reference.ts` for the rules). */
export async function chTrends(src: ChReportSource, q: NormalizedTrends): Promise<TrendsLine[]> {
  const lines: TrendsLine[] = [];
  for (const [index, s] of q.series.entries()) {
    if (!q.breakdown) {
      const [buckets, [total]] = await Promise.all([
        aggregate(src, q, s, { bucket: true, bv: false }),
        aggregate(src, q, s, { bucket: false, bv: false }),
      ]);
      lines.push(lineFrom(q, index, buckets, num(total?.n ?? 0)));
      continue;
    }
    const totals = (await aggregate(src, q, s, { bucket: false, bv: true }))
      .map((r) => ({ bv: String(r.bv), n: num(r.n ?? 0) }))
      .sort((a, b) => b.n - a.n || cmpStr(a.bv, b.bv));
    if (totals.length === 0) continue;
    const top = totals.slice(0, q.breakdown.limit);
    const topValues = top.map((t) => t.bv);
    const bucketRows = await aggregate(src, q, s, { bucket: true, bv: true }, { in: topValues });
    const seriesLines = top.map((t) =>
      lineFrom(
        q,
        index,
        bucketRows.filter((r) => String(r.bv) === t.bv),
        t.n,
        t.bv,
      ),
    );
    if (totals.length > top.length) {
      const notTop = { notIn: topValues };
      const [otherBuckets, [otherTotal]] = await Promise.all([
        aggregate(src, q, s, { bucket: true, bv: false }, notTop),
        aggregate(src, q, s, { bucket: false, bv: false }, notTop),
      ]);
      seriesLines.push(lineFrom(q, index, otherBuckets, num(otherTotal?.n ?? 0), OTHER_VALUE));
    }
    seriesLines.sort((a, b) => b.total - a.total || cmpStr(a.breakdown ?? "", b.breakdown ?? ""));
    lines.push(...seriesLines);
  }
  return lines;
}

// ─── Funnels ────────────────────────────────────────────────────────────────────────────────

/**
 * The funnel statement: per unit, every first-step event in `[from, to)` starts a chain; step k
 * takes the earliest step-k event strictly after step k−1 and within `t0 + window` (a running
 * `min` over the unit's chain rows and step-k events scanned newest first; at equal times the
 * chain row sorts first, so a same-millisecond event never counts as later). The deepest chain
 * wins, ties by earliest `t0`, then smallest event id. One row per breakdown value: `n{k}` units
 * reaching step k, `d{k}` their summed ms from step k−1.
 */
export function funnelSql(src: ChReportSource, q: NormalizedFunnel, p: ChBinder): string {
  const n = q.steps.length;
  const W = p.int(q.windowMs);
  const bv = q.breakdown ? breakdownExpr(q.breakdown.field, p) : "''";
  const unit = q.unit === "group" ? "assumeNotNull(e.group_id)" : personExpr(src);
  const join = q.unit === "person" ? identityJoin(src, q.project, p) : "";
  const unitCond = q.unit === "group" ? " AND e.group_id IS NOT NULL" : "";
  const ctes: string[] = [];
  const cc = cohortEventCond(src, q.project, q.cohort, p);
  q.steps.forEach((step, k) => {
    const range =
      k === 0
        ? `e.timestamp >= ${p.int(q.from)} AND e.timestamp < ${p.int(q.to)} AND ${cc}`
        : `e.timestamp > ${p.int(q.from)} AND e.timestamp < ${p.int(q.to)} + ${W} AND ${cc}`;
    const extra = k === 0 ? `, e.id AS id, ${bv} AS bv` : "";
    ctes.push(
      `s${k} AS (SELECT ${unit} AS u, e.timestamp AS t${extra} FROM ${src.events} AS e ${join} WHERE e.project = ${p.str(q.project)} AND ${NOT_BOT} AND ${matchExpr(step.event, p)} AND ${filterExpr(step.where, p)} AND ${range}${unitCond})`,
    );
  });
  ctes.push(
    `c0 AS (SELECT u, CAST(t, 'Nullable(Int64)') AS t0, CAST(id, 'Nullable(String)') AS id, CAST(bv, 'Nullable(String)') AS bv FROM s0)`,
  );
  const NI = "CAST(NULL, 'Nullable(Int64)')";
  const NS = "CAST(NULL, 'Nullable(String)')";
  for (let k = 1; k < n; k++) {
    const later = Array.from({ length: k - 1 }, (_, j) => `t${j + 1}`);
    const carried = ["t0", "id", "bv", ...later];
    const prev = k === 1 ? "t0" : `t${k - 1}`;
    const nulls = [NI, NS, NS, ...later.map(() => NI)]
      .map((x, j) => `${x} AS ${carried[j]}`)
      .join(", ");
    ctes.push(
      `u${k} AS (SELECT u, CAST(${prev}, 'Nullable(Int64)') AS tt, 1 AS kind, ${carried.join(", ")} FROM c${k - 1} UNION ALL SELECT u, CAST(t, 'Nullable(Int64)') AS tt, 0 AS kind, ${nulls} FROM s${k})`,
    );
    ctes.push(
      `c${k} AS (SELECT u, ${carried.join(", ")}, if(tt IS NULL OR nx IS NULL OR nx > t0 + ${W}, ${NI}, nx) AS t${k} FROM (SELECT *, min(if(kind = 0, tt, NULL)) OVER (PARTITION BY u ORDER BY tt DESC, kind DESC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS nx FROM u${k}) WHERE kind = 1)`,
    );
  }
  const depth =
    n === 1
      ? "1"
      : `multiIf(${Array.from({ length: n - 1 }, (_, j) => `t${j + 1} IS NULL, ${j + 1}`).join(", ")}, ${n})`;
  ctes.push(`d AS (SELECT *, ${depth} AS depth FROM c${n - 1})`);
  ctes.push(
    `r AS (SELECT *, row_number() OVER (PARTITION BY u ORDER BY depth DESC, t0 ASC, id ASC) AS rn FROM d)`,
  );
  const cols = ["count() AS n0"];
  for (let k = 1; k < n; k++) {
    cols.push(`countIf(depth >= ${k + 1}) AS n${k}`);
    cols.push(`sumIf(t${k} - t${k - 1}, depth >= ${k + 1}) AS d${k}`);
  }
  return `WITH ${ctes.join(", ")} SELECT bv, ${cols.join(", ")} FROM r WHERE rn = 1 GROUP BY bv`;
}

/**
 * The unordered funnel statement (ADR 0016; the shape of `src/store/sql/reports2.ts`): every
 * step event in `[from, to)` anchors; step k's first event at or after the anchor is a running
 * `min` scanned newest first with event rows before anchor rows at equal times; the completed
 * times are sorted by rank; the deepest, earliest, smallest-id anchor wins. Same output columns
 * as {@link funnelSql}.
 */
export function unorderedFunnelSql(src: ChReportSource, q: NormalizedFunnel, p: ChBinder): string {
  const n = q.steps.length;
  const W = p.int(q.windowMs);
  const bv = q.breakdown ? breakdownExpr(q.breakdown.field, p) : "''";
  const unit = q.unit === "group" ? "assumeNotNull(e.group_id)" : personExpr(src);
  const join = q.unit === "person" ? identityJoin(src, q.project, p) : "";
  const unitCond = q.unit === "group" ? " AND e.group_id IS NOT NULL" : "";
  const cc = cohortEventCond(src, q.project, q.cohort, p);
  const ctes: string[] = [];
  q.steps.forEach((step, k) => {
    ctes.push(
      `s${k} AS (SELECT ${unit} AS u, e.timestamp AS t, e.id AS id, ${bv} AS bv FROM ${src.events} AS e ${join} WHERE e.project = ${p.str(q.project)} AND ${NOT_BOT} AND ${matchExpr(step.event, p)} AND ${filterExpr(step.where, p)} AND e.timestamp >= ${p.int(q.from)} AND e.timestamp < ${p.int(q.to)} + ${W} AND ${cc}${unitCond})`,
    );
  });
  const to = p.int(q.to);
  const anchors = q.steps
    .map((_, k) => `SELECT u, t, id, bv FROM s${k} WHERE t < ${to}`)
    .join(" UNION ALL ");
  ctes.push(
    `a AS (SELECT DISTINCT u, CAST(t, 'Nullable(Int64)') AS ta, CAST(id, 'Nullable(String)') AS id, CAST(bv, 'Nullable(String)') AS bv FROM (${anchors}))`,
  );
  const NI = "CAST(NULL, 'Nullable(Int64)')";
  const NS = "CAST(NULL, 'Nullable(String)')";
  for (let k = 0; k < n; k++) {
    const fs = Array.from({ length: k }, (_, j) => `f${j}`);
    const carried = ["ta", "id", "bv", ...fs];
    const nulls = [NI, NS, NS, ...fs.map(() => NI)]
      .map((x, j) => `${x} AS ${carried[j]}`)
      .join(", ");
    const prev = k === 0 ? "a" : `c${k - 1}`;
    ctes.push(
      `v${k} AS (SELECT u, CAST(ta, 'Nullable(Int64)') AS tt, 1 AS kind, ${carried.join(", ")} FROM ${prev} UNION ALL SELECT u, CAST(t, 'Nullable(Int64)') AS tt, 0 AS kind, ${nulls} FROM s${k})`,
    );
    ctes.push(
      `c${k} AS (SELECT u, ${carried.join(", ")}, if(nx IS NULL OR nx > ta + ${W}, ${NI}, nx) AS f${k} FROM (SELECT *, min(if(kind = 0, tt, NULL)) OVER (PARTITION BY u ORDER BY tt DESC, kind ASC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS nx FROM v${k}) WHERE kind = 1)`,
    );
  }
  const f = (j: number) => `f${j}`;
  const depth = Array.from({ length: n }, (_, j) => `toInt64(${f(j)} IS NOT NULL)`).join(" + ");
  const rank = (j: number) =>
    Array.from({ length: n }, (_, i) => i)
      .filter((i) => i !== j)
      .map(
        (i) =>
          `if(${f(i)} IS NOT NULL AND ${f(j)} IS NOT NULL AND (${f(i)} < ${f(j)}${i < j ? ` OR ${f(i)} = ${f(j)}` : ""}), 1, 0)`,
      )
      .join(" + ") || "0";
  const ranks = Array.from({ length: n }, (_, j) => `toInt64(${rank(j)}) AS r${j}`).join(", ");
  ctes.push(`dr AS (SELECT *, ${depth} AS depth, ${ranks} FROM c${n - 1})`);
  const sorted = Array.from(
    { length: n },
    (_, m) =>
      `multiIf(${Array.from({ length: n }, (_, j) => `${f(j)} IS NOT NULL AND r${j} = ${m}, ${f(j)}`).join(", ")}, ${NI}) AS t${m}`,
  ).join(", ");
  ctes.push(`d AS (SELECT u, ta, id, bv, depth, ${sorted} FROM dr)`);
  ctes.push(
    `r AS (SELECT *, row_number() OVER (PARTITION BY u ORDER BY depth DESC, ta ASC, id ASC) AS rn FROM d)`,
  );
  const cols = ["count() AS n0"];
  for (let k = 1; k < n; k++) {
    cols.push(`countIf(depth >= ${k + 1}) AS n${k}`);
    cols.push(`sumIf(t${k} - t${k - 1}, depth >= ${k + 1}) AS d${k}`);
  }
  return `WITH ${ctes.join(", ")} SELECT bv, ${cols.join(", ")} FROM r WHERE rn = 1 GROUP BY bv`;
}

/** Funnels (see {@link funnelSql}); breakdown ranking and `$other` as in the reference. */
export async function chFunnel(src: ChReportSource, q: NormalizedFunnel): Promise<FunnelResult> {
  const n = q.steps.length;
  const p = src.binder();
  const statement = q.order === "unordered" ? unorderedFunnelSql(src, q, p) : funnelSql(src, q, p);
  const rows = await src.select(statement, p.params);
  const parsed = rows.map((r) => ({
    bv: String(r.bv),
    counts: Array.from({ length: n }, (_, k) => num(r[`n${k}`] ?? 0)),
    sums: Array.from({ length: n }, (_, k) => (k === 0 ? 0 : num(r[`d${k}`] ?? 0))),
  }));
  const line = (xs: typeof parsed, breakdown?: string): FunnelLine => ({
    ...(breakdown === undefined ? {} : { breakdown }),
    steps: funnelSteps(
      q,
      Array.from({ length: n }, (_, k) => xs.reduce((a, x) => a + x.counts[k]!, 0)),
      Array.from({ length: n }, (_, k) => xs.reduce((a, x) => a + x.sums[k]!, 0)),
    ),
  });
  const result: FunnelResult = { overall: line(parsed) };
  if (!q.breakdown) return result;
  const ranked = [...parsed].sort((a, b) => b.counts[0]! - a.counts[0]! || cmpStr(a.bv, b.bv));
  const lines = ranked.slice(0, q.breakdown.limit).map((x) => line([x], x.bv));
  const rest = ranked.slice(q.breakdown.limit);
  if (rest.length > 0) lines.push(line(rest, OTHER_VALUE));
  result.breakdown = lines.sort(byFirstCountThenValue);
  return result;
}

// ─── Paths ──────────────────────────────────────────────────────────────────────────────────

/**
 * The paths statement (ADR 0016; the shape of `src/store/sql/reports2.ts`): rows
 * `(kind, step, a, b, n, s)` — `kind = 0` the anchors' events (step 0), `kind = 1` the raw links
 * with summed ms. `row_number` numbers, `lagInFrame` collapses repeats, `leadInFrame` reads the
 * next step.
 */
export function pathsSql(src: ChReportSource, q: NormalizedPaths, p: ChBinder): string {
  const after = q.direction === "after";
  const W = p.int(q.windowMs);
  const unit = q.unit === "group" ? "assumeNotNull(e.group_id)" : personExpr(src);
  const join = q.unit === "person" ? identityJoin(src, q.project, p) : "";
  const unitCond = q.unit === "group" ? " AND e.group_id IS NOT NULL" : "";
  const exclude = q.exclude.length ? ` AND NOT has(${p.strs(q.exclude)}, e.event)` : "";
  const am = q.anchor === null ? "1" : `toUInt8(${matchExpr(q.anchor, p)})`;
  const from = p.int(q.from);
  const to = p.int(q.to);
  const range = after
    ? `e.timestamp >= ${from} AND e.timestamp < ${to} + ${W}`
    : `e.timestamp >= ${from} - ${W} AND e.timestamp < ${to}`;
  const side = after
    ? `(pe.t > an.ta OR (pe.t = an.ta AND pe.id >= an.ida)) AND pe.t <= an.ta + ${W}`
    : `(pe.t < an.ta OR (pe.t = an.ta AND pe.id <= an.ida)) AND pe.t >= an.ta - ${W}`;
  const dir = after ? "t ASC, id ASC" : "t DESC, id DESC";
  const collapse = q.collapseRepeats ? " WHERE NOT (rn0 > 1 AND pv = ev)" : "";
  // The UNION sits in a subquery: Tinybird's Query API resolves a CTE named in a later UNION
  // branch as a data source otherwise.
  return `WITH pe AS (SELECT ${unit} AS u, e.timestamp AS t, e.id AS id, e.event AS ev, ${am} AS am FROM ${src.events} AS e ${join} WHERE e.project = ${p.str(q.project)} AND ${NOT_BOT} AND e.type IN ${ACTIVITY_SQL} AND ${filterExpr(q.where, p)}${exclude} AND ${cohortEventCond(src, q.project, q.cohort, p)} AND ${range}${unitCond}),
an AS (SELECT u, t AS ta, id AS ida FROM (SELECT u, t, id, row_number() OVER (PARTITION BY u ORDER BY t ASC, id ASC) AS rn FROM pe WHERE am = 1 AND t >= ${from} AND t < ${to}) WHERE rn = 1),
sq AS (SELECT pe.u AS u, pe.t AS t, pe.id AS id, pe.ev AS ev FROM pe INNER JOIN an ON an.u = pe.u WHERE ${side}),
cl AS (SELECT u, t, id, ev, row_number() OVER (PARTITION BY u ORDER BY ${dir}) AS rn0, lagInFrame(ev) OVER (PARTITION BY u ORDER BY ${dir} ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) AS pv FROM sq),
nb AS (SELECT u, t, ev, toInt64(row_number() OVER (PARTITION BY u ORDER BY ${dir})) - 1 AS step FROM cl${collapse}),
nx AS (SELECT u, t, ev, step, leadInFrame(CAST(ev, 'Nullable(String)')) OVER (PARTITION BY u ORDER BY step ASC ROWS BETWEEN CURRENT ROW AND 1 FOLLOWING) AS nev, leadInFrame(CAST(t, 'Nullable(Int64)')) OVER (PARTITION BY u ORDER BY step ASC ROWS BETWEEN CURRENT ROW AND 1 FOLLOWING) AS nt FROM nb WHERE step < ${q.steps})
SELECT kind, step, a, b, n, s FROM (
SELECT toUInt8(0) AS kind, step, ev AS a, ev AS b, count() AS n, toInt64(0) AS s FROM nx WHERE step = 0 GROUP BY step, ev
UNION ALL
SELECT toUInt8(1) AS kind, step, ev AS a, assumeNotNull(nev) AS b, count() AS n, toInt64(sum(abs(assumeNotNull(nt) - t))) AS s FROM nx WHERE nev IS NOT NULL GROUP BY step, ev, nev)`;
}

/** Paths (see {@link pathsSql}); the top-N relabeling is `buildPaths`. */
export async function chPaths(src: ChReportSource, q: NormalizedPaths): Promise<PathsResult> {
  const p = src.binder();
  const rows = await src.select(pathsSql(src, q, p), p.params);
  const step0 = new Map<string, number>();
  const links: RawPathLink[] = [];
  for (const r of rows) {
    if (num(r.kind) === 0) step0.set(String(r.a), num(r.n));
    else {
      links.push({
        step: num(r.step),
        from: String(r.a),
        to: String(r.b),
        count: num(r.n),
        sumMs: num(r.s ?? 0),
      });
    }
  }
  return buildPaths(q, step0, links);
}

// ─── Retention ──────────────────────────────────────────────────────────────────────────────

/**
 * The retention statement: rows `(cs, k, n)` — `k = -1` is the cohort size, `k >= 0` the members
 * of cohort `cs` returning in period k.
 */
export function retentionSql(src: ChReportSource, q: NormalizedRetention, p: ChBinder): string {
  // keys are local wall-clock ms floored to a day / week: period k = (key − cohort key) / P
  const P = bucketMs(q.interval);
  const { grid } = q;
  const proj = p.str(q.project);
  const join = identityJoin(src, q.project, p);
  const person = personExpr(src);
  const cc = cohortEventCond(src, q.project, q.cohort, p);
  let entry: string;
  if (q.startEvent === null) {
    if (!src.persons) throw new Error("retention without startEvent needs a persons source");
    const members = q.cohort ? ` AND id IN (${cohortMembersSql(src, q.project, q.cohort, p)})` : "";
    entry = `SELECT id AS u, first_seen AS t FROM (${src.persons(q.project, p)}) WHERE first_seen >= ${p.int(q.from)} AND first_seen < ${p.int(q.to)}${members}`;
  } else {
    entry = `SELECT u, t FROM (SELECT ${person} AS u, min(e.timestamp) AS t FROM ${src.events} AS e ${join} WHERE e.project = ${proj} AND ${NOT_BOT} AND ${matchExpr(q.startEvent, p)} AND ${filterExpr(q.where, p)} AND ${cc} GROUP BY u) WHERE t >= ${p.int(q.from)} AND t < ${p.int(q.to)}`;
  }
  const ret = `SELECT ${person} AS u, e.timestamp AS t, ${bucketKeyExpr("e.timestamp", grid)} AS rk FROM ${src.events} AS e ${identityJoin(src, q.project, p)} WHERE e.project = ${proj} AND ${NOT_BOT} AND ${matchExpr(q.returnEvent, p)} AND ${filterExpr(q.where, p)} AND ${cc} AND e.timestamp >= ${p.int(grid.starts[0]!)} AND e.timestamp < ${p.int(grid.end)}`;
  // The UNION sits in a subquery: Tinybird's Query API resolves a CTE named in a later UNION
  // branch as a data source otherwise.
  return `WITH c AS (SELECT u, t, ${bucketKeyExpr("t", grid)} AS cs FROM (${entry})), rt AS (${ret})
SELECT cs, k, n FROM (
SELECT cs, toInt64(-1) AS k, count() AS n FROM c GROUP BY cs
UNION ALL
SELECT c.cs AS cs, toInt64(intDiv(rt.rk - c.cs, ${P})) AS k, uniqExact(c.u) AS n FROM c INNER JOIN rt ON rt.u = c.u WHERE rt.t >= c.t AND rt.rk < c.cs + ${q.periods * P} GROUP BY cs, k)`;
}

/** Retention (see `reference.ts`); every cohort bucket of the range is listed. */
export async function chRetention(
  src: ChReportSource,
  q: NormalizedRetention,
): Promise<RetentionResult> {
  const p = src.binder();
  const rows = await src.select(retentionSql(src, q, p), p.params);
  const { grid } = q;
  const cohorts = grid.labels.slice(0, grid.count).map((at) => ({
    at,
    size: 0,
    counts: Array.from({ length: q.periods }, () => 0),
  }));
  for (const r of rows) {
    const i = grid.indexOfKey(num(r.cs));
    if (i < 0 || i >= grid.count) continue;
    const k = num(r.k);
    if (k < 0) cohorts[i]!.size = num(r.n);
    else if (k < q.periods) cohorts[i]!.counts[k] = num(r.n);
  }
  return { interval: q.interval, periods: q.periods, cohorts };
}

// ─── Event lists ────────────────────────────────────────────────────────────────────────────

/** The `WHERE` of an `events()` query (without the cursor), over alias `e`. */
export function eventListWhere(
  src: ChReportSource,
  q: NormalizedEventList | NormalizedExport,
  p: ChBinder,
): string {
  const conds = [`e.project = ${p.str(q.project)}`];
  if (q.personId !== null) {
    if (!src.identities) throw new Error("a person timeline needs an identities source");
    conds.push(
      `e.distinct_id IN (SELECT distinct_id FROM (${src.identities(q.project, p)}) WHERE person_id = ${p.str(q.personId)})`,
    );
  }
  if (q.from !== null) conds.push(`e.timestamp >= ${p.int(q.from)}`);
  if (q.to !== null) conds.push(`e.timestamp < ${p.int(q.to)}`);
  if ("includeBots" in q) {
    if (!q.includeBots) conds.push(NOT_BOT);
    if (q.groupId !== null) conds.push(`e.group_id = ${p.str(q.groupId)}`);
    if (q.distinctId !== null) conds.push(`e.distinct_id = ${p.str(q.distinctId)}`);
    if (q.events !== null) conds.push(`has(${p.strs(q.events)}, e.event)`);
    if (q.types !== null) conds.push(`has(${p.strs(q.types)}, e.type)`);
    if (q.where) conds.push(filterExpr(q.where, p));
  }
  return conds.join(" AND ");
}

/**
 * `events()` over `src.events` (newest first, or the live `after` stream; see
 * `referenceEvents`). `extra` adds a condition (e.g. a person's distinct ids).
 */
export async function chEvents(
  src: ChReportSource,
  q: NormalizedEventList,
  extra: ((p: ChBinder) => string) | null = null,
): Promise<Page<StoredEvent>> {
  const p = src.binder();
  const base = `FROM ${src.events} AS e WHERE ${eventListWhere(src, q, p)}${extra ? ` AND ${extra(p)}` : ""}`;
  if (q.after !== null) {
    if (q.after === "now") {
      const [last] = await src.select(
        `SELECT e.received_at AS received_at, e.id AS id ${base} ORDER BY e.received_at DESC, e.id DESC LIMIT 1`,
        p.params,
      );
      return {
        items: [],
        next: encodeCursor(last ? [num(last.received_at), String(last.id)] : [0, ""]),
      };
    }
    const [r, id] = q.after;
    const rows = await src.select(
      `SELECT ${EVENT_SELECT} ${base} AND (e.received_at > ${p.int(r)} OR (e.received_at = ${p.int(r)} AND e.id > ${p.str(id)})) ORDER BY e.received_at ASC, e.id ASC LIMIT ${q.limit}`,
      p.params,
    );
    const items = rows.map(toStoredEvent);
    const last = items.at(-1);
    return { items, next: encodeCursor(last ? [last.receivedAt, last.id] : q.after) };
  }
  const seek = q.cursor
    ? ` AND (e.timestamp < ${p.int(q.cursor[0])} OR (e.timestamp = ${p.int(q.cursor[0])} AND e.id < ${p.str(q.cursor[1])}))`
    : "";
  const rows = await src.select(
    `SELECT ${EVENT_SELECT} ${base}${seek} ORDER BY e.timestamp DESC, e.id DESC LIMIT ${q.limit + 1}`,
    p.params,
  );
  const items = rows.slice(0, q.limit).map(toStoredEvent);
  const last = items.at(-1);
  return {
    items,
    next: rows.length > q.limit && last ? encodeCursor([last.timestamp, last.id]) : null,
  };
}

/** `exportEvents()` over `src.events`: oldest first, keyset pages of 500; `extra` as in {@link chEvents}. */
export function chExport(
  src: ChReportSource,
  q: NormalizedExport,
  extra: ((p: ChBinder) => string) | null = null,
): AsyncIterable<StoredEvent> {
  return (async function* () {
    let after: [number, string] | null = null;
    for (;;) {
      const p = src.binder();
      const seek = after
        ? ` AND (e.timestamp > ${p.int(after[0])} OR (e.timestamp = ${p.int(after[0])} AND e.id > ${p.str(after[1])}))`
        : "";
      const rows = await src.select(
        `SELECT ${EVENT_SELECT} FROM ${src.events} AS e WHERE ${eventListWhere(src, q, p)}${extra ? ` AND ${extra(p)}` : ""}${seek} ORDER BY e.timestamp ASC, e.id ASC LIMIT 500`,
        p.params,
      );
      for (const r of rows) yield toStoredEvent(r);
      if (rows.length < 500) return;
      const last = toStoredEvent(rows.at(-1)!);
      after = [last.timestamp, last.id];
    }
  })();
}

/**
 * The bounded `eventNames()` scan: non-bot names over the 90 days up to the project's latest
 * non-bot event (only `names` when given; stores with rollups pass the bookkeeping names).
 */
export async function chScanEventNames(
  src: ChReportSource,
  project: string,
  names: readonly string[] | null,
): Promise<EventNameStat[]> {
  const p = src.binder();
  const [latest] = await src.select(
    `SELECT count() AS c, max(e.timestamp) AS mx FROM ${src.events} AS e WHERE e.project = ${p.str(project)} AND ${NOT_BOT}`,
    p.params,
  );
  if (!latest || num(latest.c) === 0) return [];
  const q = src.binder();
  const only = names ? ` AND has(${q.strs(names)}, e.event)` : "";
  const rows = await src.select(
    `SELECT e.event AS event, e.type AS type, count() AS n, max(e.timestamp) AS last_seen FROM ${src.events} AS e WHERE e.project = ${q.str(project)}${only} AND e.timestamp >= ${q.int(num(latest.mx) - EVENT_NAME_WINDOW_MS)} AND ${NOT_BOT} GROUP BY e.event, e.type`,
    q.params,
  );
  return rows
    .map((r) => ({
      event: String(r.event),
      type: r.type as EventType,
      count: num(r.n),
      lastSeen: num(r.last_seen),
    }))
    .sort(compareEventNames);
}

/** `propertyKeys()`: top-level `properties` keys of the latest 1000 non-bot events, sorted. */
export async function chPropertyKeys(
  src: ChReportSource,
  project: string,
  event?: string,
  groupId?: string,
): Promise<string[]> {
  const p = src.binder();
  const conds = [`e.project = ${p.str(project)}`, NOT_BOT];
  if (event !== undefined) conds.push(`e.event = ${p.str(event)}`);
  if (groupId !== undefined) conds.push(`e.group_id = ${p.str(groupId)}`);
  const rows = await src.select(
    `SELECT DISTINCT arrayJoin(JSONExtractKeys(s.properties)) AS key FROM (SELECT e.properties AS properties FROM ${src.events} AS e WHERE ${conds.join(" AND ")} ORDER BY e.timestamp DESC, e.id DESC LIMIT ${PROPERTY_KEY_SAMPLE}) AS s`,
    p.params,
  );
  return rows.map((r) => String(r.key)).sort(cmpStr);
}

/**
 * An identity map inlined as a subquery yielding `(distinct_id, person_id)` (for SQL APIs that
 * can't join the identity tables, e.g. Tinybird with a companion store). `person_id` is
 * `Nullable`, so a `LEFT JOIN` miss is NULL whatever `join_use_nulls` says.
 */
export function inlineIdentities(map: Iterable<readonly [string, string]>, p: ChBinder): string {
  const rows = [...map].map(([d, u]) => `(${p.str(d)}, ${p.str(u)})`);
  return `SELECT tupleElement(x, 1) AS distinct_id, tupleElement(x, 2) AS person_id FROM (SELECT arrayJoin(CAST([${rows.join(", ")}], 'Array(Tuple(String, Nullable(String)))')) AS x)`;
}

/** Persons inlined as a subquery yielding `(id, first_seen)` (retention's default cohort). */
export function inlinePersons(
  persons: Iterable<{ id: string; firstSeen: number }>,
  p: ChBinder,
): string {
  const rows = [...persons].map((x) => `(${p.str(x.id)}, ${p.int(x.firstSeen)})`);
  return `SELECT tupleElement(x, 1) AS id, tupleElement(x, 2) AS first_seen FROM (SELECT arrayJoin(CAST([${rows.join(", ")}], 'Array(Tuple(String, Int64))')) AS x)`;
}

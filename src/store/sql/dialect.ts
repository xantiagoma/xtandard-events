/**
 * Dialect helpers for the Drizzle stores: typed JSON-path reads, breakdown values, LIKE, bucket
 * arithmetic, and the `@xtandard/lib/filters` AST rendered to Drizzle `sql`. Every value is a
 * bound parameter; the only inlined text is server-owned (column names, integer constants) or a
 * JSON path whose segments the field grammar restricts to `[A-Za-z0-9_$-]+`.
 *
 * @module
 */

import { sqlTextOp, type CompiledCond, type CompiledWhere } from "@xtandard/lib/filters";
import { sql, type SQL } from "drizzle-orm";
import { ACTIVITY_TYPES } from "../../schema.ts";
import type { CompiledFilter, FieldRef } from "../../reports/fields.ts";
import { DAY_MS } from "../../reports/time.ts";
import type { BucketGrid, OffsetSpan } from "../../reports/zone.ts";
import { ANY_EVENT } from "../../reports/validate.ts";
import type { Interval } from "../contract.ts";
import { NONE_VALUE } from "../contract.ts";

/** The SQL engines the shared Drizzle layer speaks. */
export type SqlEngine = "pg" | "sqlite" | "duckdb" | "mysql";

const SEGMENT = /^[A-Za-z0-9_$-]+$/;

/** Throw unless every JSON path segment matches `[A-Za-z0-9_$-]+` (safe to inline). */
export function checkPath(path: readonly string[]): void {
  if (path.length === 0 || !path.every((s) => SEGMENT.test(s))) {
    throw new Error(`invalid JSON path ${JSON.stringify(path)}`);
  }
}

/** Dialect-specific SQL pieces. */
export interface Dialect {
  readonly engine: SqlEngine;
  /** A JSON column value as a bound parameter. */
  json(value: unknown): SQL;
  /** A boolean as a bound parameter (`1`/`0` on SQLite). */
  bool(value: boolean): unknown;
  /** `true` when the row is not a bot event. */
  notBot(alias: string): SQL;
  /** A string at `path` of a JSON column, else NULL. */
  jsonText(col: SQL, path: readonly string[]): SQL;
  /** A finite number at `path`, else NULL. */
  jsonNumber(col: SQL, path: readonly string[]): SQL;
  /** A boolean at `path` (SQLite: 1/0), else NULL. */
  jsonBool(col: SQL, path: readonly string[]): SQL;
  /** The breakdown text at `path`: a string, or the JSON text of a number / boolean, else NULL. */
  jsonBreakdown(col: SQL, path: readonly string[]): SQL;
  /** `expr LIKE pattern` with `\` escapes, case-sensitive (SQLite renders it as `GLOB`). */
  like(expr: SQL, pattern: string): SQL;
  /** Case-insensitive LIKE (Postgres `ILIKE`, SQLite `LIKE`). */
  ilike(expr: SQL, pattern: string): SQL;
  /** Order / compare text by code point (`COLLATE "C"` on Postgres; SQLite's default). */
  binary(expr: SQL): SQL;
  /**
   * Wrap a text field for `=`, `<>`, `<`, `>`, `IN` in filters, when the engine's text comparison
   * isn't exact (MySQL PAD SPACE collations ignore trailing spaces). Default: the field as is.
   */
  compareText?(expr: SQL): SQL;
  /** Smaller / larger of two values. */
  least(a: SQL, b: SQL): SQL;
  greatest(a: SQL, b: SQL): SQL;
  /** Top-level keys of a JSON object column, as a table function `alias(key)` to join. */
  jsonKeys(col: SQL, alias: string): SQL;
  /** Truncating integer division. Default `(a) / (b)` (Postgres / SQLite integer `/`). */
  idiv?(a: SQL, b: SQL): SQL;
  /**
   * The upsert clause after `INSERT … VALUES` / `INSERT … SELECT`: do nothing (`set` null) or
   * update `set` when the `target` key exists. Default `ON CONFLICT (target) DO …`.
   */
  upsert?(target: string, set: SQL | null): SQL;
  /** The incoming value of `col` inside an upsert's `set`. Default `excluded.col`. */
  excluded?(col: string): SQL;
  /** `INSERT … RETURNING` exists. Default `true`; without it the store reads inserted rows back. */
  returning?: boolean;
  /** CTEs accept `AS MATERIALIZED`. Default `true`. */
  materialize?: boolean;
  /** The type name `CAST(x AS …)` uses for text. Default `"text"`. */
  textType?: string;
}

/** Truncating integer division `a / b` in `d`. */
export const idiv = (d: Dialect, a: SQL, b: SQL): SQL =>
  d.idiv ? d.idiv(a, b) : sql`(${a}) / (${b})`;

/** The upsert clause of `d` (see {@link Dialect.upsert}). */
export function onConflict(d: Dialect, target: string, set: SQL | null): SQL {
  if (d.upsert) return d.upsert(target, set);
  return set === null
    ? sql.raw(`ON CONFLICT (${target}) DO NOTHING`)
    : sql`ON CONFLICT (${sql.raw(target)}) DO UPDATE SET ${set}`;
}

/** The incoming value of `col` in an upsert of `d`. */
export const excluded = (d: Dialect, col: string): SQL =>
  d.excluded ? d.excluded(col) : sql.raw(`excluded.${col}`);

/** `MATERIALIZED ` where `d` has it, else nothing. */
export const materialized = (d: Dialect): SQL =>
  d.materialize === false ? sql`` : sql.raw("MATERIALIZED ");

/** `CAST(expr AS <text type>)` in `d`. */
export const castText = (d: Dialect, expr: SQL): SQL =>
  sql`CAST(${expr} AS ${sql.raw(d.textType ?? "text")})`;

const pgPath = (path: readonly string[]): SQL => {
  checkPath(path);
  return sql.raw(`'{${path.join(",")}}'`);
};

const sqlitePath = (path: readonly string[]): SQL => {
  checkPath(path);
  return sql.raw(`'$${path.map((s) => `."${s}"`).join("")}'`);
};

/** Postgres (`jsonb`, `boolean`, `bigint`). */
export const pgDialect: Dialect = {
  engine: "pg",
  json: (value) => sql`${JSON.stringify(value)}::jsonb`,
  bool: (value) => value,
  notBot: (alias) => sql.raw(`${alias}.bot = false`),
  jsonText: (col, path) =>
    sql`(CASE WHEN jsonb_typeof(${col} #> ${pgPath(path)}) = 'string' THEN ${col} #>> ${pgPath(path)} END)`,
  jsonNumber: (col, path) =>
    sql`(CASE WHEN jsonb_typeof(${col} #> ${pgPath(path)}) = 'number' THEN (${col} #>> ${pgPath(path)})::double precision END)`,
  jsonBool: (col, path) =>
    sql`(CASE WHEN jsonb_typeof(${col} #> ${pgPath(path)}) = 'boolean' THEN (${col} #>> ${pgPath(path)})::boolean END)`,
  jsonBreakdown: (col, path) =>
    sql`(CASE WHEN jsonb_typeof(${col} #> ${pgPath(path)}) IN ('string', 'number', 'boolean') THEN ${col} #>> ${pgPath(path)} END)`,
  like: (expr, pattern) => sql`(${expr} LIKE ${pattern} ESCAPE '\\')`,
  ilike: (expr, pattern) => sql`(${expr} ILIKE ${pattern} ESCAPE '\\')`,
  binary: (expr) => sql`(${expr}) COLLATE "C"`,
  least: (a, b) => sql`LEAST(${a}, ${b})`,
  greatest: (a, b) => sql`GREATEST(${a}, ${b})`,
  jsonKeys: (col, alias) => sql`jsonb_object_keys(${col}) AS ${sql.raw(alias)}(key)`,
};

/**
 * Translate a `LIKE … ESCAPE '\\'` pattern to an equivalent SQLite `GLOB` pattern (GLOB is
 * case-sensitive, like Postgres `LIKE`): `%` → `*`, `_` → `?`, a backslash makes the next
 * character literal, and GLOB's own metacharacters (`*`, `?`, `[`) are matched literally through
 * one-character classes (`[*]`). A trailing lone backslash is a literal backslash.
 */
export function likeToGlob(pattern: string): string {
  let out = "";
  const literal = (ch: string) => (ch === "*" || ch === "?" || ch === "[" ? `[${ch}]` : ch);
  const chars = [...pattern];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    if (ch === "\\" && i + 1 < chars.length) out += literal(chars[++i]!);
    else if (ch === "%") out += "*";
    else if (ch === "_") out += "?";
    else out += literal(ch);
  }
  return out;
}

/** SQLite (JSON as text, booleans as 0/1, `->` needs SQLite 3.38+). */
export const sqliteDialect: Dialect = {
  engine: "sqlite",
  json: (value) => sql`${JSON.stringify(value)}`,
  bool: (value) => (value ? 1 : 0),
  notBot: (alias) => sql.raw(`${alias}.bot = 0`),
  jsonText: (col, path) =>
    sql`(CASE WHEN json_type(${col}, ${sqlitePath(path)}) = 'text' THEN json_extract(${col}, ${sqlitePath(path)}) END)`,
  jsonNumber: (col, path) =>
    sql`(CASE WHEN json_type(${col}, ${sqlitePath(path)}) IN ('integer', 'real') THEN json_extract(${col}, ${sqlitePath(path)}) END)`,
  jsonBool: (col, path) =>
    sql`(CASE json_type(${col}, ${sqlitePath(path)}) WHEN 'true' THEN 1 WHEN 'false' THEN 0 END)`,
  jsonBreakdown: (col, path) =>
    sql`(CASE json_type(${col}, ${sqlitePath(path)}) WHEN 'text' THEN json_extract(${col}, ${sqlitePath(path)}) WHEN 'integer' THEN (${col} -> ${sqlitePath(path)}) WHEN 'real' THEN (${col} -> ${sqlitePath(path)}) WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' END)`,
  // Case-sensitive like Postgres: GLOB with a translated pattern (SQLite's LIKE ignores ASCII case).
  like: (expr, pattern) => sql`(${expr} GLOB ${likeToGlob(pattern)})`,
  // SQLite's LIKE folds ASCII letters only (no Unicode case folding).
  ilike: (expr, pattern) => sql`(${expr} LIKE ${pattern} ESCAPE '\\')`,
  binary: (expr) => expr,
  least: (a, b) => sql`min(${a}, ${b})`,
  greatest: (a, b) => sql`max(${a}, ${b})`,
  jsonKeys: (col, alias) => sql`json_each(${col}) AS ${sql.raw(alias)}`,
};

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

const jsonCol = (ref: Extract<FieldRef, { type: "json" }>, alias = "e"): SQL =>
  sql.raw(`${alias}.${ref.root}`);

/**
 * The value a filter of `kind` reads (see `src/reports/fields.ts`). JSON paths read the column of
 * `alias` (default `e`, the events table; `p` reads a persons row's `traits`).
 */
export function fieldExpr(d: Dialect, ref: FieldRef, kind: string, alias = "e"): SQL {
  if (ref.type === "column") return sql.raw(COLUMN_SQL[ref.column]!);
  if (kind === "number") return d.jsonNumber(jsonCol(ref, alias), ref.path);
  if (kind === "boolean") return d.jsonBool(jsonCol(ref, alias), ref.path);
  return d.jsonText(jsonCol(ref, alias), ref.path);
}

/** A numeric `properties.` value (for `sum`). */
export const numberExpr = (d: Dialect, ref: FieldRef): SQL =>
  ref.type === "column" ? sql`NULL` : d.jsonNumber(jsonCol(ref), ref.path);

/** The breakdown value of an event, `"(none)"` when missing. */
export function breakdownExpr(d: Dialect, ref: FieldRef): SQL {
  const raw =
    ref.type === "column"
      ? sql.raw(COLUMN_SQL[ref.column]!)
      : d.jsonBreakdown(jsonCol(ref), ref.path);
  return sql`COALESCE(${raw}, ${NONE_VALUE})`;
}

/** `e` matches an event name (`"$any"`: track / page / screen). */
export const matchExpr = (name: string): SQL =>
  name === ANY_EVENT
    ? sql.raw(`e.type IN (${ACTIVITY_TYPES.map((t) => `'${t}'`).join(", ")})`)
    : sql`e.event = ${name}`;

/** The person an event counts for (needs the `i` identities join). */
export const PERSON_EXPR = sql.raw("COALESCE(i.person_id, e.distinct_id)");

/** Floor-mod in SQL integer arithmetic (both engines truncate `%` toward zero). */
const pmod = (expr: SQL, m: number): SQL =>
  sql`(((${expr}) % ${sql.raw(String(m))} + ${sql.raw(String(m))}) % ${sql.raw(String(m))})`;

/** Start (epoch ms) of the bucket containing the epoch-ms `expr` (integer division per `d`). */
export function bucketExpr(expr: SQL, interval: Interval, d?: Dialect): SQL {
  const day = sql`((${expr}) - ${pmod(expr, DAY_MS)})`;
  if (interval === "day") return day;
  // Monday of day index d: d − ((d + 3) mod 7)
  const dayIndex = d
    ? idiv(d, day, sql.raw(String(DAY_MS)))
    : sql`${day} / ${sql.raw(String(DAY_MS))}`;
  return sql`(${day} - ${pmod(sql`${dayIndex} + 3`, 7)} * ${sql.raw(String(DAY_MS))})`;
}

/**
 * The local wall-clock time of the epoch-ms `expr` (as if it were UTC): `expr + offset`, the
 * offset picked from the zone's spans with a `CASE` (ADR 0014). UTC is `expr` itself. Every
 * constant is a server-computed integer.
 */
export function localExpr(expr: SQL, spans: readonly OffsetSpan[]): SQL {
  if (spans.length === 1) {
    const off = spans[0]!.offsetMs;
    return off === 0 ? expr : sql`(${expr} + ${sql.raw(String(off))})`;
  }
  const cases = sql.join(
    spans
      .slice(0, -1)
      .map(
        (s) => sql`WHEN ${expr} < ${sql.raw(String(s.until))} THEN ${sql.raw(String(s.offsetMs))}`,
      ),
    sql` `,
  );
  return sql`(${expr} + CASE ${cases} ELSE ${sql.raw(String(spans.at(-1)!.offsetMs))} END)`;
}

/**
 * The bucket key of the epoch-ms `expr` in a report's grid: the UTC day / ISO-week arithmetic
 * of {@link bucketExpr} over its local wall-clock time. Map it back with `grid.indexOfKey`.
 */
export const bucketKeyExpr = (expr: SQL, grid: BucketGrid, d?: Dialect): SQL =>
  bucketExpr(localExpr(expr, grid.spans), grid.interval, d);

/**
 * Render a compiled filter, or `TRUE` when there is none. JSON paths read `alias`'s columns
 * (default `e`; see {@link fieldExpr}).
 */
export function filterExpr(d: Dialect, filter: CompiledFilter | null, alias = "e"): SQL {
  if (!filter) return sql`(1 = 1)`;
  const render = (w: CompiledWhere): SQL => {
    switch (w.type) {
      case "cond":
        return condExpr(d, filter, w.cond, alias);
      case "not":
        return sql`(NOT ${render(w.node)})`;
      case "and":
      case "or": {
        if (w.nodes.length === 0) return w.type === "and" ? sql`(1 = 1)` : sql`(1 = 0)`;
        const op = w.type === "and" ? sql` AND ` : sql` OR `;
        return sql`(${sql.join(w.nodes.map(render), op)})`;
      }
    }
  };
  return render(filter.where);
}

function param(d: Dialect, v: unknown): unknown {
  return typeof v === "boolean" ? d.bool(v) : v;
}

function condExpr(d: Dialect, filter: CompiledFilter, c: CompiledCond, alias: string): SQL {
  const field = filter.fields[c.field];
  if (!field) throw new Error(`unknown compiled field ${c.field}`);
  const raw = fieldExpr(d, field.ref, field.kind, alias);
  const text = field.kind !== "number" && field.kind !== "boolean";
  // Comparisons use the exact form; LIKE patterns read the text itself.
  const x = text && d.compareText ? d.compareText(raw) : raw;
  switch (c.op) {
    case "eq":
      return sql`(${x} = ${param(d, c.value)})`;
    case "ne":
      return sql`(${x} <> ${param(d, c.value)})`;
    case "lt":
      return sql`(${x} < ${param(d, c.value)})`;
    case "gt":
      return sql`(${x} > ${param(d, c.value)})`;
    case "lte":
      return sql`(${x} <= ${param(d, c.value)})`;
    case "gte":
      return sql`(${x} >= ${param(d, c.value)})`;
    case "isNull":
      return sql`(${x} IS NULL)`;
    case "isNotNull":
      return sql`(${x} IS NOT NULL)`;
    case "inArray":
    case "notInArray": {
      if (c.values.length === 0) return c.op === "inArray" ? sql`(1 = 0)` : sql`(1 = 1)`;
      const list = sql.join(
        c.values.map((v) => sql`${param(d, v)}`),
        sql`, `,
      );
      return c.op === "inArray" ? sql`(${x} IN (${list}))` : sql`(${x} NOT IN (${list}))`;
    }
    case "contains":
    case "startsWith":
    case "endsWith":
    case "like":
    case "ilike":
    case "notIlike": {
      const { op, pattern } = sqlTextOp(c.op, c.value);
      if (op === "like") return d.like(raw, pattern);
      if (op === "ilike") return d.ilike(raw, pattern);
      return sql`(NOT ${d.ilike(raw, pattern)})`;
    }
    default:
      throw new Error(`unsupported filter operator ${c.op}`);
  }
}

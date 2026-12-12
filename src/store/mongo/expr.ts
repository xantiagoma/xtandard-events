/**
 * Aggregation-expression pieces for the MongoDB store: typed field reads, breakdown values,
 * UTC bucket arithmetic, the event-name match and the `@xtandard/lib/filters` AST rendered to an
 * `$expr` with SQL three-valued logic.
 *
 * Why not `@xtandard/lib/filters/mongo`: its query-language output is two-valued (`$ne`, `$nin`
 * and `$nor` match missing fields, `contains` is a case-insensitive regex on any type), while the
 * reference (`src/reports/fields.ts`) reads JSON values **by type** and evaluates like SQL: a
 * comparison with NULL is UNKNOWN and `NOT UNKNOWN` stays UNKNOWN. Each node here renders to
 * "is TRUE" / "is FALSE" expressions; a row matches when the tree is TRUE.
 *
 * Every user value goes through `$literal`, so a string such as `"$plan"` is never read as a
 * field path.
 *
 * @module
 */

import { sqlTextOp, type CompiledCond, type CompiledWhere } from "@xtandard/lib/filters";
import { ACTIVITY_TYPES } from "../../schema.ts";
import type { CompiledFilter, FieldRef } from "../../reports/fields.ts";
import { DAY_MS } from "../../reports/time.ts";
import type { BucketGrid, OffsetSpan } from "../../reports/zone.ts";
import { ANY_EVENT } from "../../reports/validate.ts";
import { NONE_VALUE, type Interval } from "../contract.ts";

/** An aggregation expression. */
export type Expr = unknown;

/** The document field of each top-level filter column (events are stored camelCase). */
const COLUMN_FIELD: Record<string, string> = {
  event: "event",
  type: "type",
  distinctId: "distinctId",
  userId: "userId",
  anonymousId: "anonymousId",
  groupId: "groupId",
  country: "country",
  region: "region",
  city: "city",
};

const NUMBER_TYPES = ["double", "int", "long", "decimal"];

const lit = (v: unknown): Expr => ({ $literal: v });

/** `expr` when its BSON type is one of `types`, else `null` (never "missing"). */
const ifType = (expr: Expr, types: readonly string[]): Expr => ({
  $cond: [{ $in: [{ $type: expr }, lit(types)] }, expr, null],
});

/**
 * The raw value at a JSON path. Plain segments use a dotted field path (an array along the way
 * yields an array, which every typed read rejects, like the reference); a segment containing `$`
 * goes through a guarded `$getField`, since field paths can't name it.
 */
function rawPath(ref: Extract<FieldRef, { type: "json" }>): Expr {
  let expr: Expr = null;
  let dotted: string[] = [ref.root];
  const flush = () => {
    if (dotted.length) expr = `$${dotted.join(".")}`;
    dotted = [];
  };
  for (const seg of ref.path) {
    if (!seg.includes("$") && expr === null) {
      dotted.push(seg);
      continue;
    }
    flush();
    expr = {
      $cond: [
        { $eq: [{ $type: expr }, "object"] },
        { $getField: { field: lit(seg), input: expr } },
        null,
      ],
    };
  }
  flush();
  return expr;
}

/** The value a filter of `kind` reads: the raw value when its type matches, else `null`. */
export function typedValue(ref: FieldRef, kind: string): Expr {
  if (ref.type === "column") return ifType(`$${COLUMN_FIELD[ref.column]!}`, ["string"]);
  const raw = rawPath(ref);
  if (kind === "number") return ifType(raw, NUMBER_TYPES);
  if (kind === "boolean") return ifType(raw, ["bool"]);
  return ifType(raw, ["string"]);
}

/** A numeric `properties.` value for `sum` (`null` otherwise; `$sum` skips it). */
export const numberValue = (ref: FieldRef): Expr =>
  ref.type === "column" ? null : ifType(rawPath(ref), NUMBER_TYPES);

const ZEROS = "0".repeat(24);
const zeros = (count: Expr): Expr => ({ $substrCP: [ZEROS, 0, count] });

/** `$switch` as nested `$cond`s: the first `[test, value]` whose test holds, else `otherwise`. */
export const cases = (pairs: readonly (readonly [Expr, Expr])[], otherwise: Expr): Expr =>
  pairs.reduceRight<Expr>((acc, [test, value]) => ({ $cond: [test, value, acc] }), otherwise);

/**
 * A number's text exactly as `JSON.stringify` writes it. `$toString` gives the same shortest
 * digits, but switches to exponent form for exponents < −4 or ≥ 16 and pads the exponent to two
 * digits (`1.5e-07`); JavaScript uses exponent form below −6 and from 21 (`1.5e-7`). `-0` → `"0"`.
 */
export function jsonNumberText(expr: Expr): Expr {
  return {
    $let: {
      vars: { s: { $toString: expr } },
      in: {
        $cond: [
          { $eq: [expr, 0] },
          "0",
          {
            $let: {
              vars: { p: { $split: ["$$s", "e"] } },
              in: {
                $cond: [
                  { $eq: [{ $size: "$$p" }, 1] },
                  "$$s",
                  {
                    $let: {
                      vars: {
                        m: { $arrayElemAt: ["$$p", 0] },
                        x: {
                          $toInt: {
                            $replaceAll: {
                              input: { $arrayElemAt: ["$$p", 1] },
                              find: "+",
                              replacement: "",
                            },
                          },
                        },
                      },
                      in: {
                        $let: {
                          vars: {
                            neg: { $eq: [{ $substrCP: ["$$m", 0, 1] }, "-"] },
                            d: {
                              $replaceAll: {
                                input: {
                                  $replaceAll: { input: "$$m", find: "-", replacement: "" },
                                },
                                find: ".",
                                replacement: "",
                              },
                            },
                          },
                          in: {
                            $concat: [
                              { $cond: ["$$neg", "-", ""] },
                              cases(
                                [
                                  // 1e16 ≤ |v| < 1e21: JavaScript writes every integer digit.
                                  [
                                    { $and: [{ $gte: ["$$x", 16] }, { $lte: ["$$x", 20] }] },
                                    {
                                      $concat: [
                                        "$$d",
                                        zeros({
                                          $subtract: [{ $add: ["$$x", 1] }, { $strLenCP: "$$d" }],
                                        }),
                                      ],
                                    },
                                  ],
                                  // 1e-6 ≤ |v| < 1e-4: a plain decimal.
                                  [
                                    { $and: [{ $gte: ["$$x", -6] }, { $lte: ["$$x", -5] }] },
                                    {
                                      $concat: [
                                        "0.",
                                        zeros({ $subtract: [{ $multiply: ["$$x", -1] }, 1] }),
                                        "$$d",
                                      ],
                                    },
                                  ],
                                ],
                                {
                                  $concat: [
                                    { $replaceAll: { input: "$$m", find: "-", replacement: "" } },
                                    { $cond: [{ $lt: ["$$x", 0] }, "e-", "e+"] },
                                    { $toString: { $abs: "$$x" } },
                                  ],
                                },
                              ),
                            ],
                          },
                        },
                      },
                    },
                  },
                ],
              },
            },
          },
        ],
      },
    },
  };
}

/**
 * The breakdown value: a string itself, the JSON text of a number or boolean, else `"(none)"`.
 */
export function breakdownValue(ref: FieldRef): Expr {
  if (ref.type === "column") {
    return { $ifNull: [ifType(`$${COLUMN_FIELD[ref.column]!}`, ["string"]), NONE_VALUE] };
  }
  const raw = rawPath(ref);
  return {
    $let: {
      vars: { v: raw },
      in: cases(
        [
          [{ $eq: [{ $type: "$$v" }, "string"] }, "$$v"],
          [{ $eq: [{ $type: "$$v" }, "bool"] }, { $toString: "$$v" }],
          [{ $in: [{ $type: "$$v" }, lit(NUMBER_TYPES)] }, jsonNumberText("$$v")],
        ],
        NONE_VALUE,
      ),
    },
  };
}

/** `true` when the event matches a step / series name (`"$any"`: track / page / screen). */
export const matchEventExpr = (name: string): Expr =>
  name === ANY_EVENT ? { $in: ["$type", lit(ACTIVITY_TYPES)] } : { $eq: ["$event", lit(name)] };

/** The query-language form of {@link matchEventExpr} (index friendly). */
export const matchEventQuery = (name: string): Record<string, unknown> =>
  name === ANY_EVENT ? { type: { $in: [...ACTIVITY_TYPES] } } : { event: name };

/** Floor-mod (`$mod` keeps the dividend's sign, like `%`). */
const pmod = (expr: Expr, m: number): Expr => ({ $mod: [{ $add: [{ $mod: [expr, m] }, m] }, m] });

/**
 * Start (epoch ms) of the UTC bucket containing the epoch-ms `expr`, in exact arithmetic (`$mod`
 * on integral doubles is exact): day = `t − (t mod D)`; ISO week = that day minus
 * `((dayIndex + 3) mod 7)` days.
 */
export function bucketExpr(expr: Expr, interval: Interval): Expr {
  const day = { $subtract: [expr, pmod(expr, DAY_MS)] };
  if (interval === "day") return day;
  return {
    $let: {
      vars: { d: day },
      in: {
        $subtract: [
          "$$d",
          { $multiply: [pmod({ $add: [{ $divide: ["$$d", DAY_MS] }, 3] }, 7), DAY_MS] },
        ],
      },
    },
  };
}

// ─── Filters ────────────────────────────────────────────────────────────────────────────────

/** SQL `LIKE` (`%`, `_`, `\` escapes) → an anchored regex over code points (`s`: `.` spans lines). */
export function likeToRegex(pattern: string): string {
  const esc = (c: string) => c.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  let out = "^";
  let star = false; // the last token was `.*`: a run of `%` is one `.*` (more only backtracks)
  const chars = [...pattern];
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i]!;
    const wild = c === "%";
    if (c === "\\" && i + 1 < chars.length) out += esc(chars[++i]!);
    else if (wild) out += star ? "" : ".*";
    else if (c === "_") out += ".";
    else out += esc(c);
    star = wild;
  }
  return `${out}$`;
}

const AND = (xs: Expr[]): Expr => (xs.length === 1 ? xs[0] : { $and: xs });
const OR = (xs: Expr[]): Expr => (xs.length === 1 ? xs[0] : { $or: xs });

/** `true` / `false` as expressions. */
const TRUE: Expr = { $literal: true };
const FALSE: Expr = { $literal: false };

/** A condition's TRUE / FALSE tests for a known (non-null) value `v` and its NULL test. */
function condParts(c: CompiledCond, v: Expr): { holds: Expr; known: Expr } | Expr3 {
  const known = { $ne: [v, null] };
  const cmp = (op: string, value: unknown) => ({ holds: { [op]: [v, lit(value)] }, known });
  switch (c.op) {
    case "eq":
      return cmp("$eq", c.value);
    case "ne":
      return cmp("$ne", c.value);
    case "lt":
      return cmp("$lt", c.value);
    case "gt":
      return cmp("$gt", c.value);
    case "lte":
      return cmp("$lte", c.value);
    case "gte":
      return cmp("$gte", c.value);
    case "isNull":
      return { t: { $eq: [v, null] }, f: known };
    case "isNotNull":
      return { t: known, f: { $eq: [v, null] } };
    case "inArray":
      if (c.values.length === 0) return { t: FALSE, f: TRUE };
      return { holds: { $in: [v, lit(c.values)] }, known };
    case "notInArray":
      if (c.values.length === 0) return { t: TRUE, f: FALSE };
      return { holds: { $not: [{ $in: [v, lit(c.values)] }] }, known };
    case "contains":
    case "startsWith":
    case "endsWith":
    case "like":
    case "ilike":
    case "notIlike": {
      const { op, pattern } = sqlTextOp(c.op, c.value);
      const match = {
        $regexMatch: { input: v, regex: likeToRegex(pattern), options: op === "like" ? "s" : "si" },
      };
      return { holds: op === "notIlike" ? { $not: [match] } : match, known };
    }
    default:
      throw new Error(`unsupported filter operator ${c.op}`);
  }
}

interface Expr3 {
  /** The node is TRUE. */
  t: Expr;
  /** The node is FALSE (not UNKNOWN). */
  f: Expr;
}

/**
 * Render a compiled filter to an expression that is `true` exactly when the filter is TRUE
 * (SQL semantics), or `null` when there is no filter.
 */
export function filterExpr(filter: CompiledFilter | null): Expr | null {
  if (!filter) return null;
  const render = (w: CompiledWhere, want: "t" | "f"): Expr => {
    switch (w.type) {
      case "cond": {
        const field = filter.fields[w.cond.field];
        if (!field) throw new Error(`unknown compiled field ${w.cond.field}`);
        const parts = condParts(w.cond, typedValue(field.ref, field.kind));
        if ("t" in parts) return (parts as Expr3)[want];
        const { holds, known } = parts as { holds: Expr; known: Expr };
        return want === "t" ? AND([known, holds]) : AND([known, { $not: [holds] }]);
      }
      case "not":
        return render(w.node, want === "t" ? "f" : "t");
      case "and":
      case "or": {
        if (w.nodes.length === 0) return (w.type === "and") === (want === "t") ? TRUE : FALSE;
        const parts = w.nodes.map((n) => render(n, want));
        // AND is TRUE when all are TRUE, FALSE when any is FALSE; OR the other way round.
        return (w.type === "and") === (want === "t") ? AND(parts) : OR(parts);
      }
    }
  };
  return render(filter.where, "t");
}

/** AND a list of optional expressions into a `$match` body (`{}` when empty). */
export function exprMatch(...exprs: (Expr | null)[]): Record<string, unknown> {
  const xs = exprs.filter((x) => x !== null);
  return xs.length === 0 ? {} : { $expr: AND(xs) };
}

/**
 * The local wall-clock time of the epoch-ms `expr` (as if UTC): `expr + offset`, the offset
 * picked from the zone's spans with nested `$cond` (ADR 0014). UTC is `expr` itself.
 */
export function localExpr(expr: Expr, spans: readonly OffsetSpan[]): Expr {
  const last = spans.at(-1)!.offsetMs;
  if (spans.length === 1) return last === 0 ? expr : { $add: [expr, last] };
  const offset = cases(
    spans.slice(0, -1).map((s) => [{ $lt: [expr, s.until] }, s.offsetMs] as const),
    last,
  );
  return { $add: [expr, offset] };
}

/** The bucket key of the epoch-ms `expr` in a report's grid (map back with `grid.indexOfKey`). */
export const bucketKeyExpr = (expr: Expr, grid: BucketGrid): Expr =>
  bucketExpr(localExpr(expr, grid.spans), grid.interval);

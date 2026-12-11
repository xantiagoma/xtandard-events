/**
 * The filter builder's model: rows of field · operator · value ↔ `@xtandard/lib/filters` column
 * filters. Comparison operators produce `number` filters, everything else `text`; "is one of"
 * splits the value on commas. Pure.
 *
 * @module
 */

import type { ColumnFilter } from "@xtandard/lib/filters";

/** The operators the builder offers, in menu order. */
export const FILTER_OPERATORS = [
  { value: "eq", label: "equals" },
  { value: "ne", label: "does not equal" },
  { value: "contains", label: "contains" },
  { value: "startsWith", label: "starts with" },
  { value: "inArray", label: "is one of" },
  { value: "gt", label: ">" },
  { value: "gte", label: "≥" },
  { value: "lt", label: "<" },
  { value: "lte", label: "≤" },
  { value: "isNotNull", label: "is set" },
  { value: "isNull", label: "is not set" },
] as const;

/** A builder operator. */
export type FilterOp = (typeof FILTER_OPERATORS)[number]["value"];

export const NUMERIC = new Set<FilterOp>(["gt", "gte", "lt", "lte"]);
export const UNARY = new Set<FilterOp>(["isNull", "isNotNull"]);

/** One editable row. */
export interface FilterRow {
  field: string;
  op: FilterOp;
  value: string;
}

/** Build a column filter from a row; `null` while the row is incomplete. */
export function rowToFilter(row: FilterRow): ColumnFilter | null {
  const field = row.field.trim();
  if (!field) return null;
  if (UNARY.has(row.op)) {
    return { field, filter: { kind: "text", operator: row.op as "isNull" | "isNotNull" } };
  }
  if (NUMERIC.has(row.op)) {
    const n = Number(row.value);
    if (row.value.trim() === "" || !Number.isFinite(n)) return null;
    return { field, filter: { kind: "number", operator: row.op as "gt", value: n } };
  }
  if (row.op === "inArray") {
    const values = row.value
      .split(",")
      .map((v) => v.trim())
      .filter(Boolean);
    return values.length ? { field, filter: { kind: "text", operator: "inArray", values } } : null;
  }
  if (row.value === "") return null;
  return { field, filter: { kind: "text", operator: row.op as "eq", value: row.value } };
}

/** The editable row of a column filter (operators the builder lacks fall back to `eq`). */
export function filterToRow(cf: ColumnFilter): FilterRow {
  const f = cf.filter as { operator: string; value?: unknown; values?: unknown[] };
  const op = (FILTER_OPERATORS.some((o) => o.value === f.operator) ? f.operator : "eq") as FilterOp;
  const value = Array.isArray(f.values)
    ? f.values.join(", ")
    : f.value === undefined
      ? ""
      : String(f.value);
  return { field: cf.field, op, value };
}

/** A short human description of a filter (`properties.plan = pro`). */
export function describeFilter(cf: ColumnFilter): string {
  const row = filterToRow(cf);
  const op = FILTER_OPERATORS.find((o) => o.value === row.op)?.label ?? row.op;
  return UNARY.has(row.op) ? `${row.field} ${op}` : `${row.field} ${op} ${row.value}`;
}

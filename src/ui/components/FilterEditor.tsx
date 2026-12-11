/**
 * The property-filter builder: a flat AND list of `@xtandard/lib/filters` column filters
 * (`Where`), edited as rows of field · operator · value. Comparison operators produce `number`
 * filters, everything else `text`; "is one of" splits the value on commas.
 *
 * @module
 */

import * as React from "react";
import { Plus, X } from "lucide-react";
import { Button, Dropdown, TextInput } from "@xtandard/kit/ui";
import type { ColumnFilter } from "@xtandard/lib/filters";
import type { Where } from "../types.ts";
import { FieldInput } from "./fields.tsx";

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

const NUMERIC = new Set<FilterOp>(["gt", "gte", "lt", "lte"]);
const UNARY = new Set<FilterOp>(["isNull", "isNotNull"]);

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

/**
 * Edit a `Where`. Rows are kept locally while incomplete; complete rows are reported through
 * `onChange` as column filters.
 */
export function FilterEditor({
  value,
  onChange,
  event,
  label = "Filters",
}: {
  value: Where;
  onChange: (where: Where) => void;
  /** Suggest property keys of this event. */
  event?: string;
  label?: string;
}): React.ReactElement {
  const [rows, setRows] = React.useState<FilterRow[]>(() => value.map(filterToRow));
  const lastSent = React.useRef(JSON.stringify(value));

  // Follow outside changes (URL edits, a reset) without clobbering incomplete local rows.
  React.useEffect(() => {
    const incoming = JSON.stringify(value);
    if (incoming !== lastSent.current) {
      lastSent.current = incoming;
      setRows(value.map(filterToRow));
    }
  }, [value]);

  const commit = (next: FilterRow[]) => {
    setRows(next);
    const where = next.map(rowToFilter).filter((f): f is ColumnFilter => f !== null);
    const json = JSON.stringify(where);
    if (json !== lastSent.current) {
      lastSent.current = json;
      onChange(where);
    }
  };
  const update = (i: number, patch: Partial<FilterRow>) =>
    commit(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  return (
    <div className="flex flex-col gap-2" role="group" aria-label={label}>
      {rows.map((row, i) => (
        <div key={i} className="flex flex-wrap items-center gap-2" data-testid="filter-row">
          <span className="w-10 text-right text-[11.5px] font-medium uppercase text-muted-foreground">
            {i === 0 ? "where" : "and"}
          </span>
          <FieldInput
            label={`Filter ${i + 1} field`}
            value={row.field}
            event={event}
            onChange={(field) => update(i, { field })}
            className="w-[210px]"
          />
          <Dropdown
            value={row.op}
            onValueChange={(op) => update(i, { op: op as FilterOp })}
            options={FILTER_OPERATORS.map((o) => ({ value: o.value, label: o.label }))}
            aria-label={`Filter ${i + 1} operator`}
            className="w-[150px]"
          />
          {!UNARY.has(row.op) && (
            <TextInput
              aria-label={`Filter ${i + 1} value`}
              value={row.value}
              inputMode={NUMERIC.has(row.op) ? "decimal" : undefined}
              placeholder={row.op === "inArray" ? "a, b, c" : "value"}
              onChange={(e) => update(i, { value: e.target.value })}
              className="w-[180px]"
            />
          )}
          <Button
            variant="ghost"
            size="icon"
            aria-label={`Remove filter ${i + 1}`}
            onClick={() => commit(rows.filter((_, j) => j !== i))}
            icon={<X className="size-4" />}
          />
        </div>
      ))}
      <div>
        <Button
          variant="ghost"
          size="sm"
          icon={<Plus className="size-4" />}
          onClick={() => setRows([...rows, { field: "", op: "eq", value: "" }])}
        >
          Add filter
        </Button>
      </div>
    </div>
  );
}

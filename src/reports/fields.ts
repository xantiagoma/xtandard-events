/**
 * The filter / breakdown field grammar (ADR 0005) and the typed reads every store agrees on.
 *
 * A field is one of {@link FILTER_FIELDS} (a top-level text column) or a dot path into a JSON
 * column: `properties.<path>`, `context.<path>`, `traits.<path>` (segments `[A-Za-z0-9_$-]+`, not
 * all digits — paths never index into arrays).
 *
 * JSON values are read **by type**, so every engine gives the same answer:
 *
 * - a `text` / `enum` filter sees strings only (a number or boolean reads as NULL);
 * - a `number` filter sees numbers only; a `boolean` filter booleans only;
 * - a breakdown value is the string itself, or the JSON text of a number / boolean
 *   (`12.5`, `true`); anything else (missing, `null`, objects, arrays) is `"(none)"`.
 *
 * @module
 */

import { ValidationError } from "@xtandard/kit/util";
import {
  compileFilters,
  OPERATORS_BY_KIND,
  type CompiledWhere,
  type FieldKind,
  type FieldKindSpec,
} from "@xtandard/lib/filters";
import { toFilterPredicate } from "@xtandard/lib/filters/memory";
import type { StoredEvent } from "../schema.ts";
import { FILTER_FIELDS, NONE_VALUE, type FilterField, type Where } from "../store/contract.ts";

/** A JSON column a path may read. */
export type JsonRoot = "properties" | "context" | "traits";

/** A parsed field: a top-level column or a path into a JSON column. */
export type FieldRef =
  | { type: "column"; column: FilterField }
  | { type: "json"; root: JsonRoot; path: string[] };

const SEGMENT = /^[A-Za-z0-9_$-]+$/;
/** Postgres `#>` would index arrays with these; SQLite and the reference treat them as keys. */
const ALL_DIGITS = /^[0-9]+$/;
const ROOTS: readonly JsonRoot[] = ["properties", "context", "traits"];

/**
 * Parse a field name per the grammar, or `null` when it is not allowed. Path segments are
 * restricted to `[A-Za-z0-9_$-]+`, which is what lets SQL stores inline them as identifiers, and
 * may not be all digits (Postgres would read them as array indexes; the other stores would not).
 */
export function parseField(field: unknown): FieldRef | null {
  if (typeof field !== "string" || field.length > 256) return null;
  if ((FILTER_FIELDS as readonly string[]).includes(field)) {
    return { type: "column", column: field as FilterField };
  }
  const dot = field.indexOf(".");
  if (dot < 0) return null;
  const root = field.slice(0, dot) as JsonRoot;
  if (!ROOTS.includes(root)) return null;
  const path = field.slice(dot + 1).split(".");
  if (path.length === 0 || path.length > 8) return null;
  if (!path.every((s) => SEGMENT.test(s) && !ALL_DIGITS.test(s))) return null;
  return { type: "json", root, path };
}

/** Parse a field or throw a `ValidationError` at `path`. */
export function requireField(field: unknown, path: string): FieldRef {
  const ref = parseField(field);
  if (!ref) {
    throw new ValidationError([
      {
        path,
        message: `unknown field ${JSON.stringify(field)}: use one of ${FILTER_FIELDS.join(", ")} or a properties./context./traits. path`,
      },
    ]);
  }
  return ref;
}

/** The field name of a ref (inverse of {@link parseField}). */
export const fieldName = (ref: FieldRef): string =>
  ref.type === "column" ? ref.column : `${ref.root}.${ref.path.join(".")}`;

/** The raw value a ref reads from an event (`undefined` when missing). */
export function rawValue(event: StoredEvent, ref: FieldRef): unknown {
  if (ref.type === "column") return event[ref.column];
  let cur: unknown = event[ref.root];
  for (const seg of ref.path) {
    if (cur === null || typeof cur !== "object" || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

/** The value a typed filter of `kind` sees: the raw value when its JSON type matches, else NULL. */
export function typedValue(event: StoredEvent, ref: FieldRef, kind: FieldKind): unknown {
  const v = rawValue(event, ref);
  switch (kind) {
    case "number":
      return typeof v === "number" && Number.isFinite(v) ? v : null;
    case "boolean":
      return typeof v === "boolean" ? v : null;
    default:
      return typeof v === "string" ? v : null;
  }
}

/** A numeric property value, or `null` (non-numbers are ignored by `sum`). */
export function numericValue(event: StoredEvent, ref: FieldRef): number | null {
  const v = rawValue(event, ref);
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** The breakdown value of an event (see the module doc). */
export function breakdownValue(event: StoredEvent, ref: FieldRef): string {
  const v = rawValue(event, ref);
  if (typeof v === "string") return v;
  if (ref.type === "json" && (typeof v === "number" || typeof v === "boolean")) {
    return JSON.stringify(v);
  }
  return NONE_VALUE;
}

// ─── Filters ────────────────────────────────────────────────────────────────────────────────

/** Kinds a top-level column accepts. */
const COLUMN_KINDS: readonly FieldKind[] = ["text", "enum"];
/** Kinds a JSON path accepts. */
const JSON_KINDS: readonly FieldKind[] = ["text", "enum", "number", "boolean"];

/** One field a compiled filter reads, under its synthetic name (`f0`, `f1`, …). */
export interface CompiledField {
  ref: FieldRef;
  kind: FieldKind;
}

/**
 * A validated `where`, lowered to the `@xtandard/lib/filters` AST. Every filter gets its own
 * synthetic field name so two filters may read the same path with different kinds.
 */
export interface CompiledFilter {
  where: CompiledWhere;
  fields: Record<string, CompiledField>;
}

/**
 * Validate a {@link Where} and compile it, or `null` when empty. Unknown fields, unsupported
 * kinds (`date`, `array`) and operators the kind doesn't have are `ValidationError`s at `path`.
 */
export function compileWhere(where: Where | undefined, path: string): CompiledFilter | null {
  if (where === undefined || where === null) return null;
  if (!Array.isArray(where)) {
    throw new ValidationError([{ path, message: "must be an array of column filters" }]);
  }
  if (where.length === 0) return null;
  if (where.length > 20) throw new ValidationError([{ path, message: "at most 20 filters" }]);
  const spec: FieldKindSpec = {};
  const fields: Record<string, CompiledField> = {};
  const renamed = where.map((f, i) => {
    const at = `${path}.${i}`;
    if (!f || typeof f !== "object" || !f.filter || typeof f.filter !== "object") {
      throw new ValidationError([{ path: at, message: "must be { field, filter }" }]);
    }
    const ref = requireField(f.field, `${at}.field`);
    const kind = f.filter.kind as FieldKind;
    const allowed = ref.type === "column" ? COLUMN_KINDS : JSON_KINDS;
    if (!allowed.includes(kind)) {
      throw new ValidationError([
        {
          path: `${at}.filter.kind`,
          message: `${JSON.stringify(kind)} is not allowed on ${f.field} (use ${allowed.join(", ")})`,
        },
      ]);
    }
    const ops = OPERATORS_BY_KIND[kind] as readonly string[];
    const op = (f.filter as { operator?: unknown }).operator;
    if (typeof op !== "string" || !ops.includes(op) || kind === "date") {
      throw new ValidationError([
        { path: `${at}.filter.operator`, message: `unknown operator for ${kind}` },
      ]);
    }
    checkArgs(f.filter as unknown as Record<string, unknown>, kind, op, `${at}.filter`);
    const name = `f${i}`;
    spec[name] = kind;
    fields[name] = { ref, kind };
    return { field: name, filter: f.filter };
  });
  const compiled = compileFilters({ spec, filters: renamed }).where;
  return compiled ? { where: compiled, fields } : null;
}

/**
 * Longest text filter value (each `inArray` value too), in UTF-16 code units. Text values become
 * LIKE patterns and (on MongoDB) regular expressions: the cap bounds their cost for any
 * `events:read` caller.
 */
export const MAX_FILTER_TEXT = 256;

const SCALAR = ["eq", "ne", "lt", "gt", "lte", "gte"];
const TEXT_MATCH = ["contains", "startsWith", "endsWith", "like", "ilike", "notIlike"];

function checkArgs(filter: Record<string, unknown>, kind: FieldKind, op: string, path: string) {
  const ok = (v: unknown): boolean =>
    kind === "number"
      ? typeof v === "number" && Number.isFinite(v)
      : kind === "boolean"
        ? typeof v === "boolean"
        : typeof v === "string";
  let valid = true;
  if (SCALAR.includes(op)) valid = ok(filter.value);
  else if (TEXT_MATCH.includes(op)) valid = typeof filter.value === "string";
  else if (op === "between" || op === "notBetween") valid = ok(filter.from) && ok(filter.to);
  else if (op === "inArray" || op === "notInArray") {
    valid = Array.isArray(filter.values) && filter.values.length <= 100 && filter.values.every(ok);
  }
  if (!valid) throw new ValidationError([{ path, message: `bad arguments for ${kind} ${op}` }]);
  if (kind === "number" || kind === "boolean") return;
  const texts = [
    filter.value,
    filter.from,
    filter.to,
    ...(Array.isArray(filter.values) ? filter.values : []),
  ];
  for (const v of texts) {
    if (typeof v !== "string") continue;
    if (v.length > MAX_FILTER_TEXT) {
      throw new ValidationError([
        { path, message: `text values are at most ${MAX_FILTER_TEXT} characters` },
      ]);
    }
    if (v.includes("\0")) {
      throw new ValidationError([{ path, message: "text values can't contain NUL (U+0000)" }]);
    }
  }
}

/** An in-memory predicate for a compiled filter (Postgres semantics, like the reference). */
export function filterPredicate(filter: CompiledFilter | null): (event: StoredEvent) => boolean {
  if (!filter) return () => true;
  const paths: Record<string, (e: StoredEvent) => unknown> = {};
  for (const [name, f] of Object.entries(filter.fields)) {
    paths[name] = (e) => typedValue(e, f.ref, f.kind);
  }
  return toFilterPredicate<StoredEvent>({ where: filter.where, paths, dialect: "postgres" });
}

/** AND two compiled filters (either may be `null`). */
export function andFilters(
  a: CompiledFilter | null,
  b: CompiledFilter | null,
): CompiledFilter | null {
  if (!a) return b;
  if (!b) return a;
  const fields: Record<string, CompiledField> = {};
  const rename = (w: CompiledWhere, prefix: string): CompiledWhere => {
    switch (w.type) {
      case "cond":
        return { type: "cond", cond: { ...w.cond, field: `${prefix}${w.cond.field}` } };
      case "not":
        return { type: "not", node: rename(w.node, prefix) };
      default:
        return { type: w.type, nodes: w.nodes.map((n) => rename(n, prefix)) };
    }
  };
  for (const [k, v] of Object.entries(a.fields)) fields[`a${k}`] = v;
  for (const [k, v] of Object.entries(b.fields)) fields[`b${k}`] = v;
  return { where: { type: "and", nodes: [rename(a.where, "a"), rename(b.where, "b")] }, fields };
}

/**
 * The DuckDB {@link Dialect}: the report SQL is the shared Postgres-shaped SQL, rendered by
 * Drizzle's Postgres dialect (`$n` placeholders, which DuckDB binds natively); only the JSON
 * reads differ (`json_type` / `json_extract_string` with a `$."key"` path). Text compares by
 * byte (code point) by default, `LIKE` is case-sensitive and `ILIKE` exists, as on Postgres.
 *
 * The connection must run with `SET integer_division = true` (the shared bucket arithmetic uses
 * `/` on integers); `store/duckdb` sets it on its own connection.
 *
 * @module
 */

import { sql, type SQL } from "drizzle-orm";
import type { Dialect } from "./dialect.ts";

const SEGMENT = /^[A-Za-z0-9_$-]+$/;

/** A DuckDB JSON path literal: `'$."a"."b"'` (segments restricted by the field grammar). */
const path = (segments: readonly string[]): SQL => {
  if (segments.length === 0 || !segments.every((s) => SEGMENT.test(s))) {
    throw new Error(`invalid JSON path ${JSON.stringify(segments)}`);
  }
  return sql.raw(`'$${segments.map((s) => `."${s}"`).join("")}'`);
};

const NUMBER_TYPES = sql.raw(`('BIGINT', 'UBIGINT', 'DOUBLE', 'HUGEINT')`);
const SCALAR_TYPES = sql.raw(`('VARCHAR', 'BIGINT', 'UBIGINT', 'DOUBLE', 'HUGEINT', 'BOOLEAN')`);

/** DuckDB (`JSON`, `BOOLEAN`, `BIGINT`; `json_type` names DuckDB types). */
export const duckdbDialect: Dialect = {
  engine: "duckdb",
  json: (value) => sql`CAST(${JSON.stringify(value)} AS JSON)`,
  bool: (value) => value,
  notBot: (alias) => sql.raw(`${alias}.bot = false`),
  jsonText: (col, p) =>
    sql`(CASE WHEN json_type(${col}, ${path(p)}) = 'VARCHAR' THEN json_extract_string(${col}, ${path(p)}) END)`,
  jsonNumber: (col, p) =>
    sql`(CASE WHEN json_type(${col}, ${path(p)}) IN ${NUMBER_TYPES} THEN CAST(json_extract_string(${col}, ${path(p)}) AS DOUBLE) END)`,
  jsonBool: (col, p) =>
    sql`(CASE WHEN json_type(${col}, ${path(p)}) = 'BOOLEAN' THEN CAST(json_extract_string(${col}, ${path(p)}) AS BOOLEAN) END)`,
  jsonBreakdown: (col, p) =>
    sql`(CASE WHEN json_type(${col}, ${path(p)}) IN ${SCALAR_TYPES} THEN json_extract_string(${col}, ${path(p)}) END)`,
  like: (expr, pattern) => sql`(${expr} LIKE ${pattern} ESCAPE '\\')`,
  ilike: (expr, pattern) => sql`(${expr} ILIKE ${pattern} ESCAPE '\\')`,
  binary: (expr) => expr,
  least: (a, b) => sql`LEAST(${a}, ${b})`,
  greatest: (a, b) => sql`GREATEST(${a}, ${b})`,
  jsonKeys: (col, alias) => sql`unnest(json_keys(${col})) AS ${sql.raw(alias)}(key)`,
};

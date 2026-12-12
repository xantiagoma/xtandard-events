/**
 * The table shape the Drizzle adapter reads/writes, expressed with the
 * **stable, dialect-agnostic** root `drizzle-orm` types (`Table`/`Column`).
 *
 * The `*EventsKvTable` factories and the `events*Schema()` helpers annotate their `kv` table as
 * this type on purpose: returning the raw inferred `PgTableWithColumns<…>` would freeze the
 * version-specific internal column brand into the emitted `.d.ts`, breaking consumers on a
 * different `drizzle-orm`.
 *
 * It is declared here, not re-exported from the kit: a consumer that emits declarations
 * (`export const schema = eventsPgSchema()`) must be able to name it through `@xtandard/events`,
 * and with an isolated install the kit is not importable from the consumer (TS2742 / TS2883). It
 * is structurally the kit's `DrizzleKvTable`, so either is accepted where the other is expected.
 *
 * @module
 */

import type { Column, Table } from "drizzle-orm";

/** A Drizzle table with the fixed `key` / `value` columns the Drizzle KV storage requires. */
export interface DrizzleKvTable extends Table {
  /** The text primary key. */
  key: Column;
  /** The JSON value. */
  value: Column;
}

/**
 * The table shape the Drizzle adapter reads/writes, expressed with the
 * **stable, dialect-agnostic** root `drizzle-orm` types (`Table`/`Column`).
 *
 * The `*EventsKvTable` factories annotate their return as this type on
 * purpose: returning the raw inferred `PgTableWithColumns<…>` would freeze the
 * version-specific internal column brand into the emitted `.d.ts`, breaking
 * consumers on a different `drizzle-orm`.
 *
 * @module
 */

export type { DrizzleKvTable } from "@xtandard/kit/drizzle/pg";

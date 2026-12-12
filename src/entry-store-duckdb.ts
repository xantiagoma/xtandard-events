/**
 * The DuckDB event store: `createDuckdbEventStore({ path?, instance?, tablePrefix? })` on
 * `@duckdb/node-api` (in-process, Node and Bun), with Parquet export / import
 * (`store.exportParquet()`, `store.importParquet()`; local paths or S3 / R2 / GCS) and raw SQL
 * (`store.query()`).
 *
 * Import from `@xtandard/events/store/duckdb`. Needs the `@duckdb/node-api` and `drizzle-orm`
 * peers (Drizzle builds the SQL; DuckDB runs it).
 *
 * @module store/duckdb
 */

export {
  createDuckdbEventStore,
  isRemoteParquetPath,
  parquetSecretSql,
  readEventsParquet,
  writeEventsParquet,
  type DuckdbEventStore,
  type DuckdbEventStoreOptions,
  type ReadEventsParquetOptions,
  type WriteEventsParquetOptions,
} from "./store/duckdb.ts";
export { duckdbDialect } from "./store/sql/dialect-duckdb.ts";
export { DEFAULT_TABLE_PREFIX, type TableNames } from "./store/sql/schema.ts";
export type {
  ParquetCredentials,
  ParquetExportQuery,
  ParquetExportResult,
  ParquetImportOptions,
  ParquetImportResult,
} from "./store/contract.ts";

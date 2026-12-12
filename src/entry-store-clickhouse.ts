/**
 * The ClickHouse event store: `createClickhouseEventStore({ url, database?, username?, password?,
 * tablePrefix?, fetch? })` over the HTTP interface (`fetch` only — no peer dependency; Node, Bun,
 * Deno and edge runtimes), the DDL of its tables (`clickhouseSchema()`) and the ClickHouse-SQL
 * builder the Tinybird / Analytics Engine stores share.
 *
 * Import from `@xtandard/events/store/clickhouse`.
 *
 * @module store/clickhouse
 */

export {
  createClickhouseEventStore,
  type ClickhouseEventStore,
  type ClickhouseEventStoreOptions,
} from "./store/clickhouse/store.ts";
export {
  clickhouseSchema,
  clickhouseTableNames,
  DEFAULT_TABLE_PREFIX,
  type ClickhouseSchemaOptions,
  type ClickhouseTableNames,
} from "./store/clickhouse/schema.ts";
export {
  ClickhouseError,
  createClickhouseHttp,
  type ClickhouseHttp,
  type ClickhouseHttpOptions,
} from "./store/clickhouse/http.ts";

/**
 * The ClickHouse store's tables: `CREATE TABLE IF NOT EXISTS` statements `migrate()` runs (also
 * exported as {@link clickhouseSchema} for hosts that manage DDL themselves).
 *
 * - `events`: `MergeTree` ordered by `(project, event, timestamp, id)`, JSON columns as `String`
 *   (ZSTD), bloom-filter skip indexes on `message_id` (the dedupe lookup), `distinct_id` and
 *   `group_id`.
 * - `identities`, `persons`, `groups`, `group_members`: `ReplacingMergeTree(version, is_deleted)`;
 *   every change inserts a new row version, removals insert a tombstone, and reads use `FINAL`.
 * - `daily_rollups`: `SummingMergeTree(count)` written by the store (`+n` at insert, `−n` on a
 *   GDPR delete); reads always `sum(count)`.
 *
 * @module
 */

import { tableNames, type TableNames } from "../sql/schema.ts";
import { tableRef } from "./sql.ts";

export { DEFAULT_TABLE_PREFIX } from "../sql/schema.ts";

/** The ClickHouse store's table names (the shared names, without the KV table). */
export type ClickhouseTableNames = Omit<TableNames, "kv">;

/** Table names for `prefix` (`[a-z_][a-z0-9_]*`, else an `Error`). */
export function clickhouseTableNames(prefix?: string): ClickhouseTableNames {
  const { kv: _kv, ...rest } = tableNames(prefix);
  return rest;
}

/** Options for {@link clickhouseSchema}. */
export interface ClickhouseSchemaOptions {
  /** Table name prefix. Default `"xtandard_events_"`. */
  tablePrefix?: string;
  /**
   * The `MergeTree` family prefix: `""` (default) or e.g. `"Replicated"` / `"Shared"` for
   * clusters (`ReplicatedMergeTree`, `ReplicatedReplacingMergeTree`, …).
   */
  enginePrefix?: string;
}

const VERSIONED = "version UInt64, is_deleted UInt8";

/**
 * The `CREATE TABLE IF NOT EXISTS` statements for the store's tables, in creation order.
 *
 * @example
 * ```ts
 * import { clickhouseSchema } from "@xtandard/events/store/clickhouse";
 * for (const statement of clickhouseSchema()) console.log(statement + ";");
 * ```
 */
export function clickhouseSchema(options: ClickhouseSchemaOptions = {}): string[] {
  const t = clickhouseTableNames(options.tablePrefix);
  const pre = options.enginePrefix ?? "";
  if (!/^[A-Za-z]*$/.test(pre)) throw new Error(`Invalid enginePrefix ${JSON.stringify(pre)}`);
  const replacing = `${pre}ReplacingMergeTree(version, is_deleted)`;
  return [
    `CREATE TABLE IF NOT EXISTS ${tableRef(t.events)} (
  id String,
  project String,
  message_id String,
  type LowCardinality(String),
  event String,
  distinct_id String,
  user_id Nullable(String),
  anonymous_id Nullable(String),
  group_id Nullable(String),
  timestamp Int64,
  received_at Int64,
  sent_at Nullable(Int64),
  properties String CODEC(ZSTD(3)),
  traits Nullable(String) CODEC(ZSTD(3)),
  context String CODEC(ZSTD(3)),
  ip Nullable(String),
  country LowCardinality(Nullable(String)),
  region Nullable(String),
  city Nullable(String),
  bot Bool,
  INDEX message_idx message_id TYPE bloom_filter GRANULARITY 4,
  INDEX distinct_idx distinct_id TYPE bloom_filter GRANULARITY 4,
  INDEX group_idx group_id TYPE bloom_filter GRANULARITY 4
) ENGINE = ${pre}MergeTree
ORDER BY (project, event, timestamp, id)`,
    `CREATE TABLE IF NOT EXISTS ${tableRef(t.identities)} (
  project String,
  distinct_id String,
  person_id String,
  created_at Int64,
  ${VERSIONED}
) ENGINE = ${replacing}
ORDER BY (project, distinct_id)`,
    `CREATE TABLE IF NOT EXISTS ${tableRef(t.persons)} (
  project String,
  id String,
  traits String CODEC(ZSTD(3)),
  identified Bool,
  first_seen Int64,
  last_seen Int64,
  created_at Int64,
  ${VERSIONED}
) ENGINE = ${replacing}
ORDER BY (project, id)`,
    `CREATE TABLE IF NOT EXISTS ${tableRef(t.groups)} (
  project String,
  id String,
  traits String CODEC(ZSTD(3)),
  first_seen Int64,
  last_seen Int64,
  ${VERSIONED}
) ENGINE = ${replacing}
ORDER BY (project, id)`,
    `CREATE TABLE IF NOT EXISTS ${tableRef(t.groupMembers)} (
  project String,
  group_id String,
  person_id String,
  first_seen Int64,
  last_seen Int64,
  ${VERSIONED}
) ENGINE = ${replacing}
ORDER BY (project, group_id, person_id)`,
    `CREATE TABLE IF NOT EXISTS ${tableRef(t.dailyRollups)} (
  project String,
  day Int64,
  event String,
  count Int64
) ENGINE = ${pre}SummingMergeTree(count)
ORDER BY (project, day, event)`,
  ];
}

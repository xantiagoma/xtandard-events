/**
 * Table names and the `CREATE TABLE / INDEX IF NOT EXISTS` statements `migrate()` runs. They
 * match the Drizzle schemas exported by `store/postgres` (`eventsPgSchema`) and `store/sqlite`
 * (`eventsSqliteSchema`), so a host can manage the tables with drizzle-kit instead.
 *
 * @module
 */

import type { SqlEngine } from "./dialect.ts";

/** The default table prefix. */
export const DEFAULT_TABLE_PREFIX = "xtandard_events_";

const PREFIX = /^[a-z_][a-z0-9_]{0,40}$/;

/** The store's table names for a prefix. */
export interface TableNames {
  events: string;
  identities: string;
  persons: string;
  groups: string;
  groupMembers: string;
  dailyRollups: string;
  /** The kit KV table (`store.kv()`). */
  kv: string;
}

/** Table names for `prefix` (`[a-z_][a-z0-9_]*`, else an `Error`). */
export function tableNames(prefix: string = DEFAULT_TABLE_PREFIX): TableNames {
  if (!PREFIX.test(prefix)) {
    throw new Error(`Invalid tablePrefix ${JSON.stringify(prefix)}: use [a-z_][a-z0-9_]*`);
  }
  return {
    events: `${prefix}events`,
    identities: `${prefix}identities`,
    persons: `${prefix}persons`,
    groups: `${prefix}groups`,
    groupMembers: `${prefix}group_members`,
    dailyRollups: `${prefix}daily_rollups`,
    kv: `${prefix}kv`,
  };
}

/** The DDL statements for an engine (each idempotent). */
export function ddl(engine: SqlEngine, t: TableNames): string[] {
  if (engine === "duckdb") return duckdbDdl(t);
  const pg = engine === "pg";
  // Postgres: code-point ordering for ids and names (keyset paging, breakdown ties).
  const key = pg ? 'text COLLATE "C"' : "text";
  const int = pg ? "bigint" : "integer";
  const json = pg ? "jsonb" : "text";
  const bool = pg ? "boolean NOT NULL DEFAULT false" : "integer NOT NULL DEFAULT 0";
  return [
    `CREATE TABLE IF NOT EXISTS ${t.events} (
  id ${key} NOT NULL,
  project ${key} NOT NULL,
  message_id ${key} NOT NULL,
  "type" text NOT NULL,
  event ${key} NOT NULL,
  distinct_id ${key} NOT NULL,
  user_id ${key},
  anonymous_id ${key},
  group_id ${key},
  "timestamp" ${int} NOT NULL,
  received_at ${int} NOT NULL,
  sent_at ${int},
  properties ${json} NOT NULL,
  traits ${json},
  context ${json} NOT NULL,
  ip text,
  country ${key},
  region ${key},
  city ${key},
  bot ${bool},
  PRIMARY KEY (project, id)
)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS ${t.events}_message_idx ON ${t.events} (project, message_id)`,
    `CREATE INDEX IF NOT EXISTS ${t.events}_ts_idx ON ${t.events} (project, "timestamp", id)`,
    `CREATE INDEX IF NOT EXISTS ${t.events}_event_idx ON ${t.events} (project, event, "timestamp")`,
    `CREATE INDEX IF NOT EXISTS ${t.events}_distinct_idx ON ${t.events} (project, distinct_id, "timestamp")`,
    `CREATE INDEX IF NOT EXISTS ${t.events}_group_idx ON ${t.events} (project, group_id, "timestamp")`,
    `CREATE INDEX IF NOT EXISTS ${t.events}_received_idx ON ${t.events} (project, received_at, id)`,
    `CREATE TABLE IF NOT EXISTS ${t.identities} (
  project ${key} NOT NULL,
  distinct_id ${key} NOT NULL,
  person_id ${key} NOT NULL,
  created_at ${int} NOT NULL,
  PRIMARY KEY (project, distinct_id)
)`,
    `CREATE INDEX IF NOT EXISTS ${t.identities}_person_idx ON ${t.identities} (project, person_id)`,
    `CREATE TABLE IF NOT EXISTS ${t.persons} (
  project ${key} NOT NULL,
  id ${key} NOT NULL,
  traits ${json} NOT NULL,
  identified ${bool},
  first_seen ${int} NOT NULL,
  last_seen ${int} NOT NULL,
  created_at ${int} NOT NULL,
  PRIMARY KEY (project, id)
)`,
    `CREATE INDEX IF NOT EXISTS ${t.persons}_last_seen_idx ON ${t.persons} (project, last_seen, id)`,
    `CREATE INDEX IF NOT EXISTS ${t.persons}_first_seen_idx ON ${t.persons} (project, first_seen)`,
    `CREATE TABLE IF NOT EXISTS ${t.groups} (
  project ${key} NOT NULL,
  id ${key} NOT NULL,
  traits ${json} NOT NULL,
  first_seen ${int} NOT NULL,
  last_seen ${int} NOT NULL,
  PRIMARY KEY (project, id)
)`,
    `CREATE INDEX IF NOT EXISTS ${t.groups}_last_seen_idx ON ${t.groups} (project, last_seen, id)`,
    `CREATE TABLE IF NOT EXISTS ${t.groupMembers} (
  project ${key} NOT NULL,
  group_id ${key} NOT NULL,
  person_id ${key} NOT NULL,
  first_seen ${int} NOT NULL,
  last_seen ${int} NOT NULL,
  PRIMARY KEY (project, group_id, person_id)
)`,
    `CREATE INDEX IF NOT EXISTS ${t.groupMembers}_person_idx ON ${t.groupMembers} (project, person_id, last_seen)`,
    `CREATE TABLE IF NOT EXISTS ${t.dailyRollups} (
  project ${key} NOT NULL,
  day ${int} NOT NULL,
  event ${key} NOT NULL,
  count ${int} NOT NULL,
  PRIMARY KEY (project, day, event)
)`,
    `CREATE TABLE IF NOT EXISTS ${t.kv} (
  key ${key} PRIMARY KEY,
  value ${json} NOT NULL
)`,
  ];
}

/**
 * DuckDB: the same tables (`VARCHAR` sorts by byte, i.e. code point; `JSON`; `BOOLEAN`;
 * `BIGINT` ms). Only the keys `ON CONFLICT` needs are indexed: a columnar engine scans with
 * zone maps, and ART indexes slow bulk inserts. No `kv` table (the DuckDB store has no `kv()`).
 */
function duckdbDdl(t: TableNames): string[] {
  const key = "VARCHAR";
  const bool = "BOOLEAN NOT NULL DEFAULT false";
  return [
    `CREATE TABLE IF NOT EXISTS ${t.events} (
  id ${key} NOT NULL,
  project ${key} NOT NULL,
  message_id ${key} NOT NULL,
  "type" ${key} NOT NULL,
  event ${key} NOT NULL,
  distinct_id ${key} NOT NULL,
  user_id ${key},
  anonymous_id ${key},
  group_id ${key},
  "timestamp" BIGINT NOT NULL,
  received_at BIGINT NOT NULL,
  sent_at BIGINT,
  properties JSON NOT NULL,
  traits JSON,
  context JSON NOT NULL,
  ip ${key},
  country ${key},
  region ${key},
  city ${key},
  bot ${bool},
  PRIMARY KEY (project, id)
)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS ${t.events}_message_idx ON ${t.events} (project, message_id)`,
    `CREATE TABLE IF NOT EXISTS ${t.identities} (
  project ${key} NOT NULL,
  distinct_id ${key} NOT NULL,
  person_id ${key} NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (project, distinct_id)
)`,
    `CREATE TABLE IF NOT EXISTS ${t.persons} (
  project ${key} NOT NULL,
  id ${key} NOT NULL,
  traits JSON NOT NULL,
  identified ${bool},
  first_seen BIGINT NOT NULL,
  last_seen BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (project, id)
)`,
    `CREATE TABLE IF NOT EXISTS ${t.groups} (
  project ${key} NOT NULL,
  id ${key} NOT NULL,
  traits JSON NOT NULL,
  first_seen BIGINT NOT NULL,
  last_seen BIGINT NOT NULL,
  PRIMARY KEY (project, id)
)`,
    `CREATE TABLE IF NOT EXISTS ${t.groupMembers} (
  project ${key} NOT NULL,
  group_id ${key} NOT NULL,
  person_id ${key} NOT NULL,
  first_seen BIGINT NOT NULL,
  last_seen BIGINT NOT NULL,
  PRIMARY KEY (project, group_id, person_id)
)`,
    `CREATE TABLE IF NOT EXISTS ${t.dailyRollups} (
  project ${key} NOT NULL,
  day BIGINT NOT NULL,
  event ${key} NOT NULL,
  count BIGINT NOT NULL,
  PRIMARY KEY (project, day, event)
)`,
  ];
}

/**
 * The TimescaleDB event store: the Postgres store with the events table as a hypertable on the
 * epoch-ms `timestamp` column (weekly chunks by default, an integer `now` function for
 * retention / compression policies). A hypertable's unique indexes must include the time column,
 * so the `(project, message_id)` idempotency keys live in a plain `<prefix>message_ids` table
 * claimed in the same transaction as the insert.
 *
 * Daily rollups stay a plain table maintained at insert and decremented by `deletePerson()` in
 * the same transaction (exact). A continuous aggregate is not used for the store's reports: it
 * only reflects inserts and deletes below its watermark after a refresh, and
 * `refresh_continuous_aggregate()` cannot run inside the insert / erase transaction.
 *
 * @module
 */

import { createDrizzleStorage, type DrizzleKvStorage } from "@xtandard/kit/storage/drizzle";
import { pgKvTable, textC } from "@xtandard/kit/drizzle/pg";
import { sql } from "drizzle-orm";
import { bigint, boolean, index, jsonb, pgTable, primaryKey, text } from "drizzle-orm/pg-core";
import type { EventStoreCapabilities } from "./contract.ts";
import type { DrizzleEventStore, TableNames } from "./drizzle-types.ts";
import { eventsPgSchema, type EventsPgSchema } from "./postgres.ts";
import { pgDialect } from "./sql/dialect.ts";
import { pgExecutor, pgProjectLock, type PgLikeDatabase } from "./sql/exec.ts";
import { DEFAULT_TABLE_PREFIX, ddl, tableNames } from "./sql/schema.ts";
import { createSqlEventStore } from "./sql/store.ts";

const ms = (name: string) => bigint(name, { mode: "number" });

/** Default hypertable chunk interval: 7 days of epoch ms. */
export const DEFAULT_CHUNK_INTERVAL_MS = 7 * 86_400_000;

/** The Timescale layout's table names: the Postgres ones plus the message-key table. */
export interface TimescaleTableNames extends TableNames {
  /** `(project, message_id)` idempotency keys (the hypertable can't hold a unique index on them). */
  messageIds: string;
}

/** Table names of the Timescale layout for `prefix`. */
export function timescaleTableNames(prefix: string = DEFAULT_TABLE_PREFIX): TimescaleTableNames {
  const t = tableNames(prefix);
  return { ...t, messageIds: `${prefix}message_ids` };
}

/** Options for {@link timescaleDdl}. */
export interface TimescaleDdlOptions {
  /** Hypertable chunk interval in ms. Default {@link DEFAULT_CHUNK_INTERVAL_MS}. */
  chunkIntervalMs?: number;
  /**
   * Run the TimescaleDB statements (extension, `create_hypertable`, `set_integer_now_func`).
   * Default `true`; `false` gives the same tables on plain Postgres (tests).
   */
  hypertable?: boolean;
}

/**
 * The `migrate()` statements: the Postgres DDL with a hypertable-friendly events table (primary
 * key `(project, timestamp, id)`, no unique message index), the message-key table, then the
 * hypertable conversion (idempotent).
 */
export function timescaleDdl(t: TimescaleTableNames, options: TimescaleDdlOptions = {}): string[] {
  const interval = options.chunkIntervalMs ?? DEFAULT_CHUNK_INTERVAL_MS;
  if (!Number.isSafeInteger(interval) || interval <= 0) {
    throw new Error(`Invalid chunkIntervalMs ${String(interval)}: use a positive integer`);
  }
  const key = 'text COLLATE "C"';
  // Everything but the events table and its indexes comes from the shared Postgres DDL.
  const rest = ddl("pg", t).filter(
    (s) =>
      !s.startsWith(`CREATE TABLE IF NOT EXISTS ${t.events} (`) && !s.includes(` ON ${t.events} (`),
  );
  const now = `${t.events}_now_ms`;
  return [
    ...(options.hypertable === false ? [] : ["CREATE EXTENSION IF NOT EXISTS timescaledb"]),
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
  "timestamp" bigint NOT NULL,
  received_at bigint NOT NULL,
  sent_at bigint,
  properties jsonb NOT NULL,
  traits jsonb,
  context jsonb NOT NULL,
  ip text,
  country ${key},
  region ${key},
  city ${key},
  bot boolean NOT NULL DEFAULT false,
  PRIMARY KEY (project, "timestamp", id)
)`,
    `CREATE INDEX IF NOT EXISTS ${t.events}_event_idx ON ${t.events} (project, event, "timestamp")`,
    `CREATE INDEX IF NOT EXISTS ${t.events}_distinct_idx ON ${t.events} (project, distinct_id, "timestamp")`,
    `CREATE INDEX IF NOT EXISTS ${t.events}_group_idx ON ${t.events} (project, group_id, "timestamp")`,
    `CREATE INDEX IF NOT EXISTS ${t.events}_received_idx ON ${t.events} (project, received_at, id)`,
    `CREATE TABLE IF NOT EXISTS ${t.messageIds} (
  project ${key} NOT NULL,
  message_id ${key} NOT NULL,
  PRIMARY KEY (project, message_id)
)`,
    ...rest,
    ...(options.hypertable === false
      ? []
      : [
          `SELECT create_hypertable('${t.events}', 'timestamp', chunk_time_interval => ${interval}::bigint, if_not_exists => true, create_default_indexes => false, migrate_data => true)`,
          `CREATE OR REPLACE FUNCTION ${now}() RETURNS bigint LANGUAGE SQL STABLE AS $$ SELECT (extract(epoch FROM now()) * 1000)::bigint $$`,
          `SELECT set_integer_now_func('${t.events}', '${now}', replace_if_exists => true)`,
        ]),
  ];
}

/** The tables Timescale changes or adds (typed by {@link EventsTimescaleSchema}). */
function timescaleTables(tablePrefix: string) {
  const t = timescaleTableNames(tablePrefix);
  const events = pgTable(
    t.events,
    {
      id: textC("id").notNull(),
      project: textC("project").notNull(),
      messageId: textC("message_id").notNull(),
      type: text("type").notNull(),
      event: textC("event").notNull(),
      distinctId: textC("distinct_id").notNull(),
      userId: textC("user_id"),
      anonymousId: textC("anonymous_id"),
      groupId: textC("group_id"),
      timestamp: ms("timestamp").notNull(),
      receivedAt: ms("received_at").notNull(),
      sentAt: ms("sent_at"),
      properties: jsonb("properties").notNull(),
      traits: jsonb("traits"),
      context: jsonb("context").notNull(),
      ip: text("ip"),
      country: textC("country"),
      region: textC("region"),
      city: textC("city"),
      bot: boolean("bot").notNull().default(false),
    },
    (e) => [
      primaryKey({ columns: [e.project, e.timestamp, e.id] }),
      index(`${t.events}_event_idx`).on(e.project, e.event, e.timestamp),
      index(`${t.events}_distinct_idx`).on(e.project, e.distinctId, e.timestamp),
      index(`${t.events}_group_idx`).on(e.project, e.groupId, e.timestamp),
      index(`${t.events}_received_idx`).on(e.project, e.receivedAt, e.id),
    ],
  );
  const messageIds = pgTable(
    t.messageIds,
    { project: textC("project").notNull(), messageId: textC("message_id").notNull() },
    (x) => [primaryKey({ columns: [x.project, x.messageId] })],
  );
  return { events, messageIds };
}

type TimescaleTables = ReturnType<typeof timescaleTables>;

/**
 * What {@link eventsTimescaleSchema} returns: {@link EventsPgSchema} with the Timescale events
 * table and the `messageIds` table. A named interface, so a host that emits declarations
 * (`export const schema = eventsTimescaleSchema()`) can name it through
 * `@xtandard/events/store/timescale`.
 */
export interface EventsTimescaleSchema extends Omit<EventsPgSchema, "events"> {
  /** `<prefix>events`: the event log as a hypertable, keyed `(project, timestamp, id)`. */
  events: TimescaleTables["events"];
  /** `<prefix>message_ids`: the `messageId` dedup set (a hypertable cannot hold that unique index). */
  messageIds: TimescaleTables["messageIds"];
}

/**
 * The Timescale layout as Drizzle `pg-core` schema: {@link eventsPgSchema} with the events table
 * keyed `(project, timestamp, id)` (no unique message index) and the `messageIds` table. drizzle-kit
 * does not create hypertables: run `create_hypertable` yourself (see `docs/STORE.md`).
 *
 * @example
 * ```ts
 * import { eventsTimescaleSchema } from "@xtandard/events/store/timescale";
 * export const { events, messageIds, identities, persons } = eventsTimescaleSchema();
 * ```
 */
export function eventsTimescaleSchema(
  tablePrefix: string = DEFAULT_TABLE_PREFIX,
): EventsTimescaleSchema {
  return { ...eventsPgSchema(tablePrefix), ...timescaleTables(tablePrefix) };
}

/** Options for {@link createTimescaleEventStore}. */
export interface TimescaleEventStoreOptions {
  /** A Drizzle `pg-core` database on a TimescaleDB server (node-postgres, postgres.js…). */
  db: unknown;
  /** Table name prefix, `[a-z_][a-z0-9_]*`. Default `"xtandard_events_"`. */
  tablePrefix?: string;
  /** Hypertable chunk interval in ms (used when `migrate()` creates it). Default 7 days. */
  chunkIntervalMs?: number;
  /** Override capability flags. */
  capabilities?: Partial<EventStoreCapabilities>;
  /** New person ids. Default `prs_` + ULID. */
  generateId?: () => string;
  /** Clock for identity ordering. Default `Date.now`. */
  now?: () => number;
  /**
   * Run the TimescaleDB statements in `migrate()`. Default `true`; `false` creates the same layout
   * on plain Postgres (no hypertable), e.g. to test it on PGlite.
   */
  hypertable?: boolean;
}

/** A Timescale {@link DrizzleEventStore}: its `tables` include `messageIds`. */
export interface TimescaleEventStore extends DrizzleEventStore {
  readonly tables: TimescaleTableNames;
  /**
   * Delete the idempotency keys (`<prefix>message_ids`) whose events are gone — what a retention
   * policy leaves behind when it drops chunks (`deletePerson` / `deleteProject` remove their keys
   * themselves). Returns how many were deleted. Run it after the policy, e.g. weekly: it
   * anti-joins the keys with the events (`project` limits it to one project). A message retried
   * after its key is pruned is stored again (its event had been dropped anyway).
   */
  pruneMessageIds(options?: { project?: string }): Promise<number>;
}

/**
 * Create a TimescaleDB {@link TimescaleEventStore}: the Postgres store on a hypertable. `migrate()` creates
 * the extension (when missing), the tables and the hypertable. Use it for new tables: an existing
 * `store/postgres` events table has a primary key and a unique index without the time column,
 * which a hypertable refuses.
 *
 * @example
 * ```ts
 * import { drizzle } from "drizzle-orm/node-postgres";
 * import { createTimescaleEventStore } from "@xtandard/events/store/timescale";
 *
 * const store = createTimescaleEventStore({ db: drizzle(process.env.TIMESCALE_URL!) });
 * await store.migrate();
 * ```
 */
export function createTimescaleEventStore(
  options: TimescaleEventStoreOptions,
): TimescaleEventStore {
  const tables = timescaleTableNames(options.tablePrefix);
  const exec = pgExecutor(options.db as PgLikeDatabase);
  const store = createSqlEventStore({
    exec,
    dialect: pgDialect,
    tables,
    ddl: timescaleDdl(tables, {
      chunkIntervalMs: options.chunkIntervalMs,
      hypertable: options.hypertable,
    }),
    messageKeysTable: tables.messageIds,
    projectLock: pgProjectLock(tables.events),
    capabilities: options.capabilities,
    generateId: options.generateId,
    now: options.now,
  });
  let kv: DrizzleKvStorage | undefined;
  return Object.assign(store, {
    tables,
    async pruneMessageIds(opts: { project?: string } = {}) {
      const scope = opts.project === undefined ? sql`` : sql` AND m.project = ${opts.project}`;
      const [row] = await exec.all<{ n: number | string }>(
        sql`WITH d AS (DELETE FROM ${sql.raw(tables.messageIds)} m WHERE NOT EXISTS (SELECT 1 FROM ${sql.raw(tables.events)} e WHERE e.project = m.project AND e.message_id = m.message_id)${scope} RETURNING 1) SELECT COUNT(*) AS n FROM d`,
      );
      return Number(row?.n ?? 0);
    },
    kv: () =>
      (kv ??= createDrizzleStorage({
        db: options.db,
        table: pgKvTable(tables.kv),
        dialect: "pg",
        subpath: "@xtandard/events/store/timescale",
      })),
  });
}

/**
 * The SQLite event store on any Drizzle `sqlite-core` database, sync (bun:sqlite,
 * better-sqlite3) or async (libsql / Turso). Tables are exported as Drizzle schema
 * ({@link eventsSqliteSchema}); `migrate()` creates them when missing. Needs SQLite 3.38+ (JSON
 * `->`), which every current driver bundles.
 *
 * @module
 */

import { createDrizzleStorage, type DrizzleKvStorage } from "@xtandard/kit/storage/drizzle";
import { sqliteKvTable } from "@xtandard/kit/drizzle/sqlite";
import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import type { DrizzleKvTable } from "../drizzle/table.ts";
import type { EventStoreCapabilities } from "./contract.ts";
import type { DrizzleEventStore } from "./drizzle-types.ts";
import { sqliteDialect } from "./sql/dialect.ts";
import { sqliteExecutor, type SqliteLikeDatabase } from "./sql/exec.ts";
import { DEFAULT_TABLE_PREFIX, tableNames } from "./sql/schema.ts";
import { createSqlEventStore } from "./sql/store.ts";

const json = (name: string) => text(name, { mode: "json" });

/** The tables (typed by {@link EventsSqliteSchema}). */
function sqliteTables(tablePrefix: string) {
  const t = tableNames(tablePrefix);
  const events = sqliteTable(
    t.events,
    {
      id: text("id").notNull(),
      project: text("project").notNull(),
      messageId: text("message_id").notNull(),
      type: text("type").notNull(),
      event: text("event").notNull(),
      distinctId: text("distinct_id").notNull(),
      userId: text("user_id"),
      anonymousId: text("anonymous_id"),
      groupId: text("group_id"),
      timestamp: integer("timestamp").notNull(),
      receivedAt: integer("received_at").notNull(),
      sentAt: integer("sent_at"),
      properties: json("properties").notNull(),
      traits: json("traits"),
      context: json("context").notNull(),
      ip: text("ip"),
      country: text("country"),
      region: text("region"),
      city: text("city"),
      bot: integer("bot", { mode: "boolean" }).notNull().default(false),
    },
    (e) => [
      primaryKey({ columns: [e.project, e.id] }),
      uniqueIndex(`${t.events}_message_idx`).on(e.project, e.messageId),
      index(`${t.events}_ts_idx`).on(e.project, e.timestamp, e.id),
      index(`${t.events}_event_idx`).on(e.project, e.event, e.timestamp),
      index(`${t.events}_distinct_idx`).on(e.project, e.distinctId, e.timestamp),
      index(`${t.events}_group_idx`).on(e.project, e.groupId, e.timestamp),
      index(`${t.events}_received_idx`).on(e.project, e.receivedAt, e.id),
    ],
  );
  const identities = sqliteTable(
    t.identities,
    {
      project: text("project").notNull(),
      distinctId: text("distinct_id").notNull(),
      personId: text("person_id").notNull(),
      createdAt: integer("created_at").notNull(),
    },
    (x) => [
      primaryKey({ columns: [x.project, x.distinctId] }),
      index(`${t.identities}_person_idx`).on(x.project, x.personId),
    ],
  );
  const persons = sqliteTable(
    t.persons,
    {
      project: text("project").notNull(),
      id: text("id").notNull(),
      traits: json("traits").notNull(),
      identified: integer("identified", { mode: "boolean" }).notNull().default(false),
      firstSeen: integer("first_seen").notNull(),
      lastSeen: integer("last_seen").notNull(),
      createdAt: integer("created_at").notNull(),
    },
    (x) => [
      primaryKey({ columns: [x.project, x.id] }),
      index(`${t.persons}_last_seen_idx`).on(x.project, x.lastSeen, x.id),
      index(`${t.persons}_first_seen_idx`).on(x.project, x.firstSeen),
    ],
  );
  const groups = sqliteTable(
    t.groups,
    {
      project: text("project").notNull(),
      id: text("id").notNull(),
      traits: json("traits").notNull(),
      firstSeen: integer("first_seen").notNull(),
      lastSeen: integer("last_seen").notNull(),
    },
    (x) => [
      primaryKey({ columns: [x.project, x.id] }),
      index(`${t.groups}_last_seen_idx`).on(x.project, x.lastSeen, x.id),
    ],
  );
  const groupMembers = sqliteTable(
    t.groupMembers,
    {
      project: text("project").notNull(),
      groupId: text("group_id").notNull(),
      personId: text("person_id").notNull(),
      firstSeen: integer("first_seen").notNull(),
      lastSeen: integer("last_seen").notNull(),
    },
    (x) => [
      primaryKey({ columns: [x.project, x.groupId, x.personId] }),
      index(`${t.groupMembers}_person_idx`).on(x.project, x.personId, x.lastSeen),
    ],
  );
  const dailyRollups = sqliteTable(
    t.dailyRollups,
    {
      project: text("project").notNull(),
      day: integer("day").notNull(),
      event: text("event").notNull(),
      count: integer("count").notNull(),
    },
    (x) => [primaryKey({ columns: [x.project, x.day, x.event] })],
  );
  const kv = sqliteKvTable(t.kv);
  return { events, identities, persons, groups, groupMembers, dailyRollups, kv };
}

type SqliteTables = ReturnType<typeof sqliteTables>;

/**
 * What {@link eventsSqliteSchema} returns: the store's tables as Drizzle tables. A named interface, so a host
 * that emits declarations (`export const schema = eventsSqliteSchema()`) can name it through
 * `@xtandard/events/store/sqlite`.
 */
export interface EventsSqliteSchema {
  /** `<prefix>events`: the immutable event log, keyed `(project, id)`, unique `message_id`. */
  events: SqliteTables["events"];
  /** `<prefix>identities`: distinct id → person (the merge table). */
  identities: SqliteTables["identities"];
  /** `<prefix>persons`: persons and their traits. */
  persons: SqliteTables["persons"];
  /** `<prefix>groups`: groups (accounts) and their traits. */
  groups: SqliteTables["groups"];
  /** `<prefix>group_members`: person ↔ group membership. */
  groupMembers: SqliteTables["groupMembers"];
  /** `<prefix>daily_rollups`: per-day event counts. */
  dailyRollups: SqliteTables["dailyRollups"];
  /** `<prefix>kv`: project config (the kit Drizzle KV storage's table). */
  kv: DrizzleKvTable;
}

/**
 * The store's tables as Drizzle `sqlite-core` schema (same layout `migrate()` creates).
 *
 * @example
 * ```ts
 * import { eventsSqliteSchema } from "@xtandard/events/store/sqlite";
 * export const { events, identities, persons } = eventsSqliteSchema();
 * ```
 */
export function eventsSqliteSchema(tablePrefix: string = DEFAULT_TABLE_PREFIX): EventsSqliteSchema {
  return sqliteTables(tablePrefix);
}

/** Options for {@link createSqliteEventStore}. */
export interface SqliteEventStoreOptions {
  /** A Drizzle `sqlite-core` database: bun:sqlite, better-sqlite3 (sync) or libsql (async). */
  db: unknown;
  /** Table name prefix, `[a-z_][a-z0-9_]*`. Default `"xtandard_events_"`. */
  tablePrefix?: string;
  /** Override capability flags. */
  capabilities?: Partial<EventStoreCapabilities>;
  /** New person ids. Default `prs_` + ULID. */
  generateId?: () => string;
  /** Clock for identity ordering. Default `Date.now`. */
  now?: () => number;
  /**
   * `PRAGMA busy_timeout` (ms) applied when the connection has none: how long a write waits for
   * another process holding the file's write lock. `0` leaves the connection as it is. Default
   * 5000.
   */
  busyTimeoutMs?: number;
}

/**
 * Create a SQLite {@link DrizzleEventStore}. Writes are serialized in-process (SQLite has one
 * writer) and, through SQLite's write lock (`BEGIN IMMEDIATE` + a busy timeout), across processes
 * sharing the file: `identityLocks` is true (ADR 0015). With libsql, use a file or remote
 * database: `:memory:` loses data across libsql transactions (each opens a new connection).
 *
 * @example
 * ```ts
 * import { Database } from "bun:sqlite";
 * import { drizzle } from "drizzle-orm/bun-sqlite";
 * import { createSqliteEventStore } from "@xtandard/events/store/sqlite";
 *
 * const store = createSqliteEventStore({ db: drizzle(new Database("events.db")) });
 * await store.migrate();
 * ```
 */
export function createSqliteEventStore(options: SqliteEventStoreOptions): DrizzleEventStore {
  const tables = tableNames(options.tablePrefix);
  const store = createSqlEventStore({
    exec: sqliteExecutor(
      options.db as SqliteLikeDatabase,
      options.busyTimeoutMs === undefined ? {} : { busyTimeoutMs: options.busyTimeoutMs },
    ),
    dialect: sqliteDialect,
    tables,
    // The transaction's `BEGIN IMMEDIATE` already holds the database's single write lock.
    projectLock: async () => {},
    capabilities: options.capabilities,
    generateId: options.generateId,
    now: options.now,
  });
  let kv: DrizzleKvStorage | undefined;
  return Object.assign(store, {
    tables,
    kv: () =>
      (kv ??= createDrizzleStorage({
        db: options.db,
        table: sqliteKvTable(tables.kv),
        dialect: "sqlite",
        subpath: "@xtandard/events/store/sqlite",
      })),
  });
}

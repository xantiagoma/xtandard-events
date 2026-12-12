/**
 * The MySQL / MariaDB event store on any Drizzle `mysql-core` database (mysql2; MariaDB through
 * the same driver). Needs MySQL 8.0+ or MariaDB 10.6+ (CTEs, window functions, `JSON_TABLE`).
 * Tables are exported as Drizzle schema ({@link eventsMysqlSchema}); `migrate()` creates them
 * when missing.
 *
 * @module
 */

import { createDrizzleStorage, type DrizzleKvStorage } from "@xtandard/kit/storage/drizzle";
import { binVarchar, mysqlKvTable } from "@xtandard/kit/drizzle/mysql";
import {
  bigint,
  boolean,
  index,
  json,
  mysqlTable,
  primaryKey,
  text,
  uniqueIndex,
  varchar,
} from "drizzle-orm/mysql-core";
import type { DrizzleKvTable } from "../drizzle/table.ts";
import type { EventStoreCapabilities } from "./contract.ts";
import type { DrizzleEventStore } from "./drizzle-types.ts";
import {
  checkCollation,
  MYSQL_KEY_LENGTH,
  mysqlDdl,
  mysqlDialect,
  mysqlExecutor,
  mysqlLocksDdl,
  mysqlLocksTable,
  mysqlProjectLock,
  type MysqlCollation,
  type MysqlLikeDatabase,
} from "./sql/dialect-mysql.ts";
import { DEFAULT_TABLE_PREFIX, tableNames } from "./sql/schema.ts";
import { createSqlEventStore } from "./sql/store.ts";

const ms = (name: string) => bigint(name, { mode: "number" });

/** Options for {@link eventsMysqlSchema}. */
export interface EventsMysqlSchemaOptions {
  /** Binary collation of every text column. Default `"utf8mb4_bin"`. */
  collation?: MysqlCollation;
}

/** The tables (typed by {@link EventsMysqlSchema}). */
function mysqlTables(tablePrefix: string, options: EventsMysqlSchemaOptions) {
  const t = tableNames(tablePrefix);
  const c = checkCollation(options.collation ?? "utf8mb4_bin");
  const key = (name: string) => binVarchar(name, MYSQL_KEY_LENGTH, c);
  const events = mysqlTable(
    t.events,
    {
      id: key("id").notNull(),
      project: key("project").notNull(),
      messageId: key("message_id").notNull(),
      type: varchar("type", { length: 16 }).notNull(),
      event: key("event").notNull(),
      distinctId: key("distinct_id").notNull(),
      userId: key("user_id"),
      anonymousId: key("anonymous_id"),
      groupId: key("group_id"),
      timestamp: ms("timestamp").notNull(),
      receivedAt: ms("received_at").notNull(),
      sentAt: ms("sent_at"),
      properties: json("properties").notNull(),
      traits: json("traits"),
      context: json("context").notNull(),
      ip: text("ip"),
      country: key("country"),
      region: key("region"),
      city: key("city"),
      bot: boolean("bot").notNull().default(false),
    },
    (e) => [
      primaryKey({ columns: [e.project, e.id] }),
      uniqueIndex("message_idx").on(e.project, e.messageId),
      index("ts_idx").on(e.project, e.timestamp, e.id),
      index("event_idx").on(e.project, e.event, e.timestamp),
      index("distinct_idx").on(e.project, e.distinctId, e.timestamp),
      index("group_idx").on(e.project, e.groupId, e.timestamp),
      index("received_idx").on(e.project, e.receivedAt, e.id),
    ],
  );
  const identities = mysqlTable(
    t.identities,
    {
      project: key("project").notNull(),
      distinctId: key("distinct_id").notNull(),
      personId: key("person_id").notNull(),
      createdAt: ms("created_at").notNull(),
    },
    (x) => [
      primaryKey({ columns: [x.project, x.distinctId] }),
      index("person_idx").on(x.project, x.personId),
    ],
  );
  const persons = mysqlTable(
    t.persons,
    {
      project: key("project").notNull(),
      id: key("id").notNull(),
      traits: json("traits").notNull(),
      identified: boolean("identified").notNull().default(false),
      firstSeen: ms("first_seen").notNull(),
      lastSeen: ms("last_seen").notNull(),
      createdAt: ms("created_at").notNull(),
    },
    (x) => [
      primaryKey({ columns: [x.project, x.id] }),
      index("last_seen_idx").on(x.project, x.lastSeen, x.id),
      index("first_seen_idx").on(x.project, x.firstSeen),
    ],
  );
  const groups = mysqlTable(
    t.groups,
    {
      project: key("project").notNull(),
      id: key("id").notNull(),
      traits: json("traits").notNull(),
      firstSeen: ms("first_seen").notNull(),
      lastSeen: ms("last_seen").notNull(),
    },
    (x) => [
      primaryKey({ columns: [x.project, x.id] }),
      index("last_seen_idx").on(x.project, x.lastSeen, x.id),
    ],
  );
  const groupMembers = mysqlTable(
    t.groupMembers,
    {
      project: key("project").notNull(),
      groupId: key("group_id").notNull(),
      personId: key("person_id").notNull(),
      firstSeen: ms("first_seen").notNull(),
      lastSeen: ms("last_seen").notNull(),
    },
    (x) => [
      primaryKey({ columns: [x.project, x.groupId, x.personId] }),
      index("person_idx").on(x.project, x.personId, x.lastSeen),
    ],
  );
  const dailyRollups = mysqlTable(
    t.dailyRollups,
    {
      project: key("project").notNull(),
      day: ms("day").notNull(),
      event: key("event").notNull(),
      count: ms("count").notNull(),
    },
    (x) => [primaryKey({ columns: [x.project, x.day, x.event] })],
  );
  const kv = mysqlKvTable(t.kv, { keyCollation: c });
  // One row per project, locked by every identity transaction (ADR 0015).
  const locks = mysqlTable(mysqlLocksTable(t), { project: key("project").notNull().primaryKey() });
  return { events, identities, persons, groups, groupMembers, dailyRollups, kv, locks };
}

type MysqlTables = ReturnType<typeof mysqlTables>;

/**
 * What {@link eventsMysqlSchema} returns: the store's tables as Drizzle tables. A named interface, so a host
 * that emits declarations (`export const schema = eventsMysqlSchema()`) can name it through
 * `@xtandard/events/store/mysql`.
 */
export interface EventsMysqlSchema {
  /** `<prefix>events`: the immutable event log, keyed `(project, id)`, unique `message_id`. */
  events: MysqlTables["events"];
  /** `<prefix>identities`: distinct id → person (the merge table). */
  identities: MysqlTables["identities"];
  /** `<prefix>persons`: persons and their traits. */
  persons: MysqlTables["persons"];
  /** `<prefix>groups`: groups (accounts) and their traits. */
  groups: MysqlTables["groups"];
  /** `<prefix>group_members`: person ↔ group membership. */
  groupMembers: MysqlTables["groupMembers"];
  /** `<prefix>daily_rollups`: per-day event counts. */
  dailyRollups: MysqlTables["dailyRollups"];
  /** `<prefix>locks`: one lock row per project (ADR 0015). */
  locks: MysqlTables["locks"];
  /** `<prefix>kv`: project config (the kit Drizzle KV storage's table). */
  kv: DrizzleKvTable;
}

/**
 * The store's tables as Drizzle `mysql-core` schema (same layout `migrate()` creates: InnoDB,
 * utf8mb4, a binary collation on ids and names, `json` columns, epoch-ms `bigint`s). Add them to
 * your schema to manage them with drizzle-kit; pass the same `collation` as the store.
 *
 * @example
 * ```ts
 * import { eventsMysqlSchema } from "@xtandard/events/store/mysql";
 * export const { events, identities, persons, groups, groupMembers, dailyRollups, kv, locks } = eventsMysqlSchema();
 * ```
 */
export function eventsMysqlSchema(
  tablePrefix: string = DEFAULT_TABLE_PREFIX,
  options: EventsMysqlSchemaOptions = {},
): EventsMysqlSchema {
  return mysqlTables(tablePrefix, options);
}

/** Options for {@link createMysqlEventStore}. */
export interface MysqlEventStoreOptions {
  /**
   * A Drizzle `mysql-core` database (`drizzle-orm/mysql2`). Pass a pool: on a single connection
   * the store serializes its transactions.
   */
  db: unknown;
  /** Table name prefix, `[a-z_][a-z0-9_]*`. Default `"xtandard_events_"`. */
  tablePrefix?: string;
  /**
   * Binary collation of every text column (and of JSON text in filters / breakdowns). Default
   * `"utf8mb4_bin"` (PAD SPACE: ids differing only by trailing spaces collide). For new tables
   * prefer a NO PAD one: `"utf8mb4_0900_bin"` (MySQL 8.0+) or `"utf8mb4_nopad_bin"` (MariaDB).
   */
  collation?: MysqlCollation;
  /** Override capability flags. */
  capabilities?: Partial<EventStoreCapabilities>;
  /** New person ids. Default `prs_` + ULID. */
  generateId?: () => string;
  /** Clock for identity ordering. Default `Date.now`. */
  now?: () => number;
}

/**
 * Create a MySQL / MariaDB {@link DrizzleEventStore} on a Drizzle `mysql-core` database. Call
 * `migrate()` once (idempotent) unless your migrations already include
 * {@link eventsMysqlSchema}.
 *
 * @example
 * ```ts
 * import { drizzle } from "drizzle-orm/mysql2";
 * import mysql from "mysql2/promise";
 * import { createMysqlEventStore } from "@xtandard/events/store/mysql";
 *
 * const pool = mysql.createPool(process.env.MYSQL_URL!);
 * const store = createMysqlEventStore({ db: drizzle({ client: pool }) });
 * await store.migrate();
 * ```
 */
export function createMysqlEventStore(options: MysqlEventStoreOptions): DrizzleEventStore {
  const tables = tableNames(options.tablePrefix);
  const collation = checkCollation(options.collation ?? "utf8mb4_bin");
  const store = createSqlEventStore({
    exec: mysqlExecutor(options.db as MysqlLikeDatabase),
    dialect: mysqlDialect(collation),
    tables,
    ddl: [...mysqlDdl(tables, collation), mysqlLocksDdl(tables, collation)],
    projectLock: mysqlProjectLock(tables),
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
        table: mysqlKvTable(tables.kv, { keyCollation: collation }),
        dialect: "mysql",
        subpath: "@xtandard/events/store/mysql",
      })),
  });
}

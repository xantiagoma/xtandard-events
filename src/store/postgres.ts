/**
 * The Postgres event store on any Drizzle `pg-core` database (node-postgres, postgres.js, PGlite,
 * Bun SQL). Tables are exported as Drizzle schema ({@link eventsPgSchema}) for hosts that run
 * drizzle-kit; `migrate()` creates them when missing.
 *
 * @module
 */

import { createDrizzleStorage, type DrizzleKvStorage } from "@xtandard/kit/storage/drizzle";
import { pgKvTable, textC } from "@xtandard/kit/drizzle/pg";
import {
  bigint,
  boolean,
  index,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import type { DrizzleKvTable } from "../drizzle/table.ts";
import type { EventStoreCapabilities } from "./contract.ts";
import type { DrizzleEventStore } from "./drizzle-types.ts";
import { pgDialect } from "./sql/dialect.ts";
import { pgExecutor, pgProjectLock, type PgLikeDatabase } from "./sql/exec.ts";
import { DEFAULT_TABLE_PREFIX, tableNames } from "./sql/schema.ts";
import { createSqlEventStore } from "./sql/store.ts";

const ms = (name: string) => bigint(name, { mode: "number" });

/** The `pg-core` tables, without the KV table (typed by {@link EventsPgSchema}). */
function pgTables(tablePrefix: string) {
  const t = tableNames(tablePrefix);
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
      primaryKey({ columns: [e.project, e.id] }),
      uniqueIndex(`${t.events}_message_idx`).on(e.project, e.messageId),
      index(`${t.events}_ts_idx`).on(e.project, e.timestamp, e.id),
      index(`${t.events}_event_idx`).on(e.project, e.event, e.timestamp),
      index(`${t.events}_distinct_idx`).on(e.project, e.distinctId, e.timestamp),
      index(`${t.events}_group_idx`).on(e.project, e.groupId, e.timestamp),
      index(`${t.events}_received_idx`).on(e.project, e.receivedAt, e.id),
    ],
  );
  const identities = pgTable(
    t.identities,
    {
      project: textC("project").notNull(),
      distinctId: textC("distinct_id").notNull(),
      personId: textC("person_id").notNull(),
      createdAt: ms("created_at").notNull(),
    },
    (x) => [
      primaryKey({ columns: [x.project, x.distinctId] }),
      index(`${t.identities}_person_idx`).on(x.project, x.personId),
    ],
  );
  const persons = pgTable(
    t.persons,
    {
      project: textC("project").notNull(),
      id: textC("id").notNull(),
      traits: jsonb("traits").notNull(),
      identified: boolean("identified").notNull().default(false),
      firstSeen: ms("first_seen").notNull(),
      lastSeen: ms("last_seen").notNull(),
      createdAt: ms("created_at").notNull(),
    },
    (x) => [
      primaryKey({ columns: [x.project, x.id] }),
      index(`${t.persons}_last_seen_idx`).on(x.project, x.lastSeen, x.id),
      index(`${t.persons}_first_seen_idx`).on(x.project, x.firstSeen),
    ],
  );
  const groups = pgTable(
    t.groups,
    {
      project: textC("project").notNull(),
      id: textC("id").notNull(),
      traits: jsonb("traits").notNull(),
      firstSeen: ms("first_seen").notNull(),
      lastSeen: ms("last_seen").notNull(),
    },
    (x) => [
      primaryKey({ columns: [x.project, x.id] }),
      index(`${t.groups}_last_seen_idx`).on(x.project, x.lastSeen, x.id),
    ],
  );
  const groupMembers = pgTable(
    t.groupMembers,
    {
      project: textC("project").notNull(),
      groupId: textC("group_id").notNull(),
      personId: textC("person_id").notNull(),
      firstSeen: ms("first_seen").notNull(),
      lastSeen: ms("last_seen").notNull(),
    },
    (x) => [
      primaryKey({ columns: [x.project, x.groupId, x.personId] }),
      index(`${t.groupMembers}_person_idx`).on(x.project, x.personId, x.lastSeen),
    ],
  );
  const dailyRollups = pgTable(
    t.dailyRollups,
    {
      project: textC("project").notNull(),
      day: ms("day").notNull(),
      event: textC("event").notNull(),
      count: ms("count").notNull(),
    },
    (x) => [primaryKey({ columns: [x.project, x.day, x.event] })],
  );
  return { events, identities, persons, groups, groupMembers, dailyRollups };
}

type PgTables = ReturnType<typeof pgTables>;

/**
 * What {@link eventsPgSchema} returns: the store's tables as Drizzle `pg-core` tables. A named
 * interface, so a host that emits declarations (`export const schema = eventsPgSchema()`) can name
 * it through `@xtandard/events/store/postgres`.
 */
export interface EventsPgSchema {
  /** `<prefix>events`: the immutable event log, keyed `(project, id)`, unique `message_id`. */
  events: PgTables["events"];
  /** `<prefix>identities`: distinct id → person (the merge table). */
  identities: PgTables["identities"];
  /** `<prefix>persons`: persons and their traits. */
  persons: PgTables["persons"];
  /** `<prefix>groups`: groups (accounts) and their traits. */
  groups: PgTables["groups"];
  /** `<prefix>group_members`: person ↔ group membership. */
  groupMembers: PgTables["groupMembers"];
  /** `<prefix>daily_rollups`: per-day event counts. */
  dailyRollups: PgTables["dailyRollups"];
  /** `<prefix>kv`: project config (the kit Drizzle KV storage's table). */
  kv: DrizzleKvTable;
}

/**
 * The store's tables as Drizzle `pg-core` schema (same layout `migrate()` creates). Add them to
 * your schema to manage them with drizzle-kit.
 *
 * @example
 * ```ts
 * import { eventsPgSchema } from "@xtandard/events/store/postgres";
 * export const { events, identities, persons, groups, groupMembers, dailyRollups, kv } = eventsPgSchema();
 * ```
 */
export function eventsPgSchema(tablePrefix: string = DEFAULT_TABLE_PREFIX): EventsPgSchema {
  return { ...pgTables(tablePrefix), kv: pgKvTable(tableNames(tablePrefix).kv) };
}

/** Options for {@link createPostgresEventStore}. */
export interface PostgresEventStoreOptions {
  /** A Drizzle `pg-core` database (node-postgres, postgres.js, PGlite, Bun SQL…). */
  db: unknown;
  /** Table name prefix, `[a-z_][a-z0-9_]*`. Default `"xtandard_events_"`. */
  tablePrefix?: string;
  /** Override capability flags. */
  capabilities?: Partial<EventStoreCapabilities>;
  /** New person ids. Default `prs_` + ULID. */
  generateId?: () => string;
  /** Clock for identity ordering. Default `Date.now`. */
  now?: () => number;
}

/**
 * Create a Postgres {@link EventStore} on a Drizzle `pg-core` database. Call `migrate()` once
 * (idempotent) unless your migrations already include {@link eventsPgSchema}.
 *
 * @example
 * ```ts
 * import { drizzle } from "drizzle-orm/node-postgres";
 * import { createPostgresEventStore } from "@xtandard/events/store/postgres";
 *
 * const store = createPostgresEventStore({ db: drizzle(process.env.DATABASE_URL!) });
 * await store.migrate();
 * ```
 */
export function createPostgresEventStore(options: PostgresEventStoreOptions): DrizzleEventStore {
  const tables = tableNames(options.tablePrefix);
  const store = createSqlEventStore({
    exec: pgExecutor(options.db as PgLikeDatabase),
    dialect: pgDialect,
    tables,
    projectLock: pgProjectLock(tables.events),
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
        table: pgKvTable(tables.kv),
        dialect: "pg",
        subpath: "@xtandard/events/store/postgres",
      })),
  });
}

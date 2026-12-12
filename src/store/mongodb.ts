/**
 * The MongoDB event store on the official `mongodb` driver (an optional peer). Events, the
 * identity collections and the daily rollups live in one database; every report is an
 * aggregation pipeline that reproduces `src/reports/reference.ts` (the conformance suite checks
 * it with the hand-computed fixtures). Needs MongoDB 6.0+ (`$setWindowFields` range windows,
 * `$getField`, `$top`); CI runs `mongo:7`.
 *
 * No multi-document transactions (they need a replica set): each write is a single-document
 * atomic operation, ordered so a crash leaves at worst a stale rollup count or an orphan person,
 * never a duplicate event or a dangling identity.
 *
 * @module
 */

import {
  isDuplicateKey,
  mongoConnection,
  mongoKvStorage,
} from "@xtandard/kit/storage/mongodb/internals";
import type { CompareAndSwapKvStorage } from "@xtandard/kit/storage";
import type {
  AnyBulkWriteOperation,
  Collection,
  Db,
  Document,
  IndexDescription,
  MongoClient,
} from "mongodb";
import { ACTIVITY_TYPES, type EventType, type JsonObject, type StoredEvent } from "../schema.ts";
import { decodeCursor, encodeCursor } from "../reports/cursor.ts";
import type { CompiledFilter } from "../reports/fields.ts";
import { listLimit, normalizeEventList, normalizeExport } from "../reports/list.ts";
import {
  buildPaths,
  byFirstCountThenValue,
  funnelSteps,
  type RawPathLink,
} from "../reports/reference.ts";
import {
  leafRange,
  normalizeCohortFilter,
  normalizeCohortMembers,
  pageMembers,
  type CohortScope,
  type NormalizedCohort,
} from "../reports/cohorts.ts";
import { bucketMs, dayStart, weekStart } from "../reports/time.ts";
import {
  ANY_EVENT,
  validateFunnel,
  validatePaths,
  validateRetention,
  validateTrends,
  type NormalizedFunnel,
  type NormalizedPaths,
  type NormalizedSeries,
  type NormalizedTrends,
} from "../reports/validate.ts";
import {
  DEFAULT_CAPABILITIES,
  OTHER_VALUE,
  type EventNameStat,
  type EventStore,
  type EventStoreCapabilities,
  type FunnelLine,
  type FunnelResult,
  type Group,
  type Page,
  type PathsResult,
  type Person,
  type TrendsLine,
} from "./contract.ts";
import {
  breakdownValue,
  bucketExpr,
  bucketKeyExpr,
  cases,
  exprMatch,
  filterExpr,
  matchEventExpr,
  matchEventQuery,
  numberValue,
  type Expr,
} from "./mongo/expr.ts";
import {
  activityTypeOf,
  canUseRollups,
  compareEventNames,
  diffRollups,
  EVENT_NAME_WINDOW_MS,
  newPersonId,
  NON_ACTIVITY_EVENTS,
  PROPERTY_KEY_SAMPLE,
  REPORTS_0_2,
} from "./shared.ts";

const SUBPATH = "@xtandard/events/store/mongodb";

/** The default collection-name prefix. */
export const DEFAULT_COLLECTION_PREFIX = "xtandard_events_";

const PREFIX = /^[A-Za-z_][A-Za-z0-9_]{0,40}$/;

/** The store's collection names. */
export interface MongoCollectionNames {
  events: string;
  identities: string;
  persons: string;
  groups: string;
  groupMembers: string;
  dailyRollups: string;
  /** The kit KV collection (`store.kv()`). */
  kv: string;
  /** Project write leases (`withProjectLock()`, ADR 0015): `{ _id: project, owner, expiresAt }`. */
  locks: string;
}

/** Collection names for `prefix` (`[A-Za-z_][A-Za-z0-9_]*`, else an `Error`). */
export function mongoCollectionNames(
  prefix: string = DEFAULT_COLLECTION_PREFIX,
): MongoCollectionNames {
  if (!PREFIX.test(prefix)) {
    throw new Error(
      `Invalid collectionPrefix ${JSON.stringify(prefix)}: use [A-Za-z_][A-Za-z0-9_]*`,
    );
  }
  return {
    events: `${prefix}events`,
    identities: `${prefix}identities`,
    persons: `${prefix}persons`,
    groups: `${prefix}groups`,
    groupMembers: `${prefix}group_members`,
    dailyRollups: `${prefix}daily_rollups`,
    kv: `${prefix}kv`,
    locks: `${prefix}locks`,
  };
}

/** Options for {@link createMongoEventStore}: a `db`, a `client` + `dbName`, or a `url`. */
export interface MongoEventStoreOptions {
  /** A database handle (`client.db("app")`). The client is never closed by the store. */
  db?: Db;
  /** A (connected or lazily connecting) `MongoClient`; with `dbName`. Never closed by the store. */
  client?: MongoClient;
  /** A connection string: the store creates the client lazily and `close()` closes it. */
  url?: string;
  /** Database name with `client` or `url`. Default `"xtandard_events"`. */
  dbName?: string;
  /** Collection-name prefix, `[A-Za-z_][A-Za-z0-9_]*`. Default `"xtandard_events_"`. */
  collectionPrefix?: string;
  /** Override capability flags (e.g. `{ rollups: false }`). */
  capabilities?: Partial<EventStoreCapabilities>;
  /** New person ids. Default `prs_` + ULID. */
  generateId?: () => string;
  /** Clock for identity `createdAt` ordering and new groups. Default `Date.now`. */
  now?: () => number;
  /**
   * How long a project write lease lasts without renewal (ms). The holder renews it every third
   * of this while it works; a crashed holder's lease lapses after it. Default 30 000.
   */
  lockLeaseMs?: number;
  /** How long a writer waits for another process's lease before failing (ms). Default 60 000. */
  lockTimeoutMs?: number;
}

/** A MongoDB-backed {@link EventStore} with its collection names and a KV storage on the same db. */
export interface MongoEventStore extends EventStore {
  /** The collection names in use. */
  readonly collections: MongoCollectionNames;
  /**
   * The kit MongoDB KV storage on the same database (collection `<prefix>kv`), for
   * `createEvents({ storage })` so one database holds everything (ADR 0002 §4).
   */
  kv(): CompareAndSwapKvStorage;
  /** Close the client when the store created it from a `url`; a no-op otherwise. */
  close(): Promise<void>;
}

// ─── Documents ──────────────────────────────────────────────────────────────────────────────

/** An event document: the {@link StoredEvent} fields verbatim (an `ObjectId` `_id`). */
type EventDoc = StoredEvent & Document;

interface IdentityDoc extends Document {
  project: string;
  distinctId: string;
  personId: string;
  createdAt: number;
}

interface PersonDoc extends Document {
  project: string;
  id: string;
  traits: JsonObject;
  identified: boolean;
  firstSeen: number;
  lastSeen: number;
  createdAt: number;
}

interface GroupDoc extends Document {
  project: string;
  id: string;
  traits: JsonObject;
  firstSeen: number;
  lastSeen: number;
}

interface MemberDoc extends Document {
  project: string;
  groupId: string;
  personId: string;
  firstSeen: number;
  lastSeen: number;
}

interface RollupDoc extends Document {
  project: string;
  day: number;
  event: string;
  count: number;
}

/** The indexes `migrate()` creates. */
const INDEXES: Record<keyof Omit<MongoCollectionNames, "kv">, IndexDescription[]> = {
  events: [
    { key: { project: 1, messageId: 1 }, name: "message_idx", unique: true },
    { key: { project: 1, timestamp: 1, id: 1 }, name: "ts_idx" },
    { key: { project: 1, event: 1, timestamp: 1 }, name: "event_idx" },
    { key: { project: 1, distinctId: 1, timestamp: 1 }, name: "distinct_idx" },
    { key: { project: 1, groupId: 1, timestamp: 1 }, name: "group_idx" },
    { key: { project: 1, receivedAt: 1, id: 1 }, name: "received_idx" },
  ],
  identities: [
    { key: { project: 1, distinctId: 1 }, name: "distinct_idx", unique: true },
    { key: { project: 1, personId: 1 }, name: "person_idx" },
  ],
  persons: [
    { key: { project: 1, id: 1 }, name: "id_idx", unique: true },
    { key: { project: 1, lastSeen: 1, id: 1 }, name: "last_seen_idx" },
    { key: { project: 1, firstSeen: 1 }, name: "first_seen_idx" },
  ],
  groups: [
    { key: { project: 1, id: 1 }, name: "id_idx", unique: true },
    { key: { project: 1, lastSeen: 1, id: 1 }, name: "last_seen_idx" },
  ],
  groupMembers: [
    { key: { project: 1, groupId: 1, personId: 1 }, name: "member_idx", unique: true },
    { key: { project: 1, personId: 1, lastSeen: 1 }, name: "person_idx" },
  ],
  dailyRollups: [{ key: { project: 1, day: 1, event: 1 }, name: "day_event_idx", unique: true }],
  // Lapsed leases are only garbage: acquiring checks `expiresAt` itself.
  locks: [{ key: { expiresAt: 1 }, name: "expires_idx", expireAfterSeconds: 3600 }],
};

/** A project write lease (ADR 0015). */
interface LockDoc extends Document {
  _id: string;
  owner: string;
  expiresAt: Date;
}

const EVENT_FIELDS = [
  "id",
  "project",
  "messageId",
  "type",
  "event",
  "distinctId",
  "userId",
  "anonymousId",
  "groupId",
  "timestamp",
  "receivedAt",
  "sentAt",
  "properties",
  "traits",
  "context",
  "ip",
  "country",
  "region",
  "city",
  "bot",
] as const;

const num = (v: unknown): number => (typeof v === "number" ? v : Number(v));
const strOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/** A stored document back to a {@link StoredEvent} (exact field set, nulls kept). */
const toEvent = (d: Document): StoredEvent => ({
  id: String(d.id),
  project: String(d.project),
  messageId: String(d.messageId),
  type: d.type as EventType,
  event: String(d.event),
  distinctId: String(d.distinctId),
  userId: strOrNull(d.userId),
  anonymousId: strOrNull(d.anonymousId),
  groupId: strOrNull(d.groupId),
  timestamp: num(d.timestamp),
  receivedAt: num(d.receivedAt),
  sentAt: d.sentAt === null || d.sentAt === undefined ? null : num(d.sentAt),
  properties: (d.properties ?? {}) as JsonObject,
  traits: (d.traits ?? null) as JsonObject | null,
  context: (d.context ?? {}) as JsonObject,
  ip: strOrNull(d.ip),
  country: strOrNull(d.country),
  region: strOrNull(d.region),
  city: strOrNull(d.city),
  bot: d.bot === true,
});

/** An event as a document (explicit nulls, so every typed read sees `null`, never "missing"). */
const toDoc = (e: StoredEvent): EventDoc => {
  const doc: Record<string, unknown> = {};
  for (const f of EVENT_FIELDS) doc[f] = e[f] ?? null;
  doc.properties = e.properties ?? {};
  doc.context = e.context ?? {};
  doc.bot = e.bot === true;
  return doc as EventDoc;
};

/** Per-document write errors of a bulk insert (the driver reports one or many). */
function writeErrorsOf(error: unknown): { index: number; code: unknown }[] | null {
  const w = (error as { writeErrors?: unknown } | null)?.writeErrors;
  if (w === undefined || w === null) return null;
  const list = Array.isArray(w) ? w : [w];
  return list.map((x) => {
    const e = x as { index?: unknown; code?: unknown; err?: { index?: unknown; code?: unknown } };
    return { index: num(e.index ?? e.err?.index), code: e.code ?? e.err?.code };
  });
}

/** Aggregation options: reports may spill to disk on big projects. */
const AGG = { allowDiskUse: true } as const;

/**
 * Create a MongoDB {@link MongoEventStore}. Call `migrate()` once (idempotent: it creates the
 * collections' indexes, including the unique ones idempotency relies on).
 *
 * @example
 * ```ts
 * import { MongoClient } from "mongodb";
 * import { createMongoEventStore } from "@xtandard/events/store/mongodb";
 *
 * const client = new MongoClient(process.env.MONGO_URL!);
 * const store = createMongoEventStore({ db: client.db("app") });
 * await store.migrate();
 * ```
 */
export function createMongoEventStore(options: MongoEventStoreOptions): MongoEventStore {
  const names = mongoCollectionNames(options.collectionPrefix);
  const capabilities: EventStoreCapabilities = {
    ...DEFAULT_CAPABILITIES,
    timeZones: true,
    // Reachable through aggregation pipelines (docs/STORE.md), not SQL.
    sql: false,
    // A lease document per project (mutual exclusion across processes; no rollback).
    identityLocks: true,
    ...REPORTS_0_2,
    ...options.capabilities,
  };
  const newId = options.generateId ?? newPersonId;
  const now = options.now ?? Date.now;
  const dbName = options.dbName ?? "xtandard_events";

  let conn: { collection<T extends Document>(name: string): Promise<Collection<T>> };
  let closeConn: () => Promise<void> = async () => {};
  if (options.db) {
    const db = options.db;
    conn = { collection: async <T extends Document>(n: string) => db.collection<T>(n) };
  } else if (options.client) {
    const db = options.client.db(dbName);
    conn = { collection: async <T extends Document>(n: string) => db.collection<T>(n) };
  } else if (options.url !== undefined) {
    const c = mongoConnection({ url: options.url, dbName }, SUBPATH);
    conn = c;
    closeConn = c.close;
  } else {
    throw new Error(`${SUBPATH} requires a \`db\`, a \`client\` (with \`dbName\`) or a \`url\``);
  }

  const C = {
    events: () => conn.collection<EventDoc>(names.events),
    identities: () => conn.collection<IdentityDoc>(names.identities),
    persons: () => conn.collection<PersonDoc>(names.persons),
    groups: () => conn.collection<GroupDoc>(names.groups),
    members: () => conn.collection<MemberDoc>(names.groupMembers),
    rollups: () => conn.collection<RollupDoc>(names.dailyRollups),
  };

  /**
   * `$lookup` the person of the distinct id at `field` and set `u` to it (or to the distinct id
   * when unmapped). Reports group rows by distinct id first, so each id is looked up once.
   */
  const resolveStages = (project: string, field: string): Document[] => [
    {
      $lookup: {
        from: names.identities,
        localField: field,
        foreignField: "distinctId",
        pipeline: [{ $match: { project } }, { $project: { _id: 0, personId: 1 } }],
        as: "_i",
      },
    },
    { $set: { u: { $ifNull: [{ $first: "$_i.personId" }, `$${field}`] } } },
    { $project: { _i: 0 } },
  ];

  /**
   * Set `u` (the person) on rows carrying `d` (a distinct id). The events matching `scope` (a
   * superset of the rows' events) are grouped by distinct id and resolved once each into mapping
   * rows, which a window over each distinct id's partition copies onto the rows (a sort-based
   * join: no per-row lookup and no per-id document that could grow past 16 MB).
   */
  const personOfRows = (project: string, scope: Document): Document[] => [
    {
      $unionWith: {
        coll: names.events,
        pipeline: [
          { $match: scope },
          { $group: { _id: "$distinctId" } },
          ...resolveStages(project, "_id"),
          { $project: { _id: 0, d: "$_id", pid: "$u", map: { $literal: true } } },
        ],
      },
    },
    {
      $setWindowFields: {
        partitionBy: "$d",
        output: { u: { $max: "$pid" } },
      },
    },
    { $match: { map: { $ne: true } } },
  ];

  async function distinctIdsOf(project: string, personId: string): Promise<string[]> {
    const rows = await (
      await C.identities()
    )
      .find({ project, personId })
      .project<{ distinctId: string }>({ _id: 0, distinctId: 1 })
      .toArray();
    return rows.map((r) => r.distinctId);
  }

  // ── persons / groups ─────────────────────────────────────────────────────────────────────

  async function personsFrom(project: string, rows: PersonDoc[]): Promise<Person[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const idRows = await (
      await C.identities()
    )
      .find({ project, personId: { $in: ids } })
      .sort({ createdAt: 1, distinctId: 1 })
      .project<{ personId: string; distinctId: string }>({ _id: 0, personId: 1, distinctId: 1 })
      .toArray();
    const groupRows = await (
      await C.members()
    )
      .find({ project, personId: { $in: ids } })
      .sort({ lastSeen: -1, groupId: 1 })
      .project<{ personId: string; groupId: string }>({ _id: 0, personId: 1, groupId: 1 })
      .toArray();
    const by = <K extends string>(rs: ({ personId: string } & Record<K, string>)[], key: K) => {
      const m = new Map<string, string[]>();
      for (const r of rs) {
        const l = m.get(r.personId);
        if (l) l.push(r[key]);
        else m.set(r.personId, [r[key]]);
      }
      return m;
    };
    const dids = by(idRows, "distinctId");
    const groups = by(groupRows, "groupId");
    return rows.map((r) => ({
      id: r.id,
      project,
      distinctIds: dids.get(r.id) ?? [],
      traits: r.traits ?? {},
      identified: r.identified === true,
      firstSeen: num(r.firstSeen),
      lastSeen: num(r.lastSeen),
      groups: groups.get(r.id) ?? [],
    }));
  }

  const toGroup = (project: string, r: Document): Group => ({
    id: String(r.id),
    project,
    traits: (r.traits ?? {}) as JsonObject,
    firstSeen: num(r.firstSeen),
    lastSeen: num(r.lastSeen),
    memberCount: num(r.memberCount ?? 0),
  });

  /** `$match` rows strictly before a `(lastSeen, id)` keyset cursor (newest first). */
  function keysetDesc(cursor: string | undefined): Document {
    if (!cursor) return {};
    const [n, id] = decodeCursor(cursor);
    return { $or: [{ lastSeen: { $lt: n } }, { lastSeen: n, id: { $lt: id } }] };
  }

  function pageOf<T extends { lastSeen: unknown; id: unknown }>(
    rows: T[],
    limit: number,
  ): { rows: T[]; next: string | null } {
    const kept = rows.slice(0, limit);
    const last = kept.at(-1);
    return {
      rows: kept,
      next:
        rows.length > limit && last ? encodeCursor([num(last.lastSeen), String(last.id)]) : null,
    };
  }

  /** Case-insensitive substring test of a string-typed value (other types never match). */
  const containsI = (expr: Expr, needle: string): Expr => ({
    $regexMatch: {
      input: { $cond: [{ $eq: [{ $type: expr }, "string"] }, expr, null] },
      regex: escapeRegex(needle),
      options: "si",
    },
  });

  /** An upsert that may race another one on a unique index: retried once as an update. */
  async function upsertRetry(run: () => Promise<unknown>): Promise<void> {
    try {
      await run();
    } catch (error) {
      if (!isDuplicateKey(error)) throw error;
      await run();
    }
  }

  // ── trends ───────────────────────────────────────────────────────────────────────────────

  /** The rows of one series: `b` (bucket), optionally `bv`, and the value `v` per math. */
  /** A trends query's cohort restriction (set by `trendsAgg` before the series run). */
  const trendsCohort = new WeakMap<NormalizedTrends, Document>();

  function seriesPipeline(q: NormalizedTrends, s: NormalizedSeries): Document[] {
    const stages: Document[] = [
      {
        $match: {
          project: q.project,
          bot: false,
          timestamp: { $gte: q.from, $lt: q.to },
          ...matchEventQuery(s.event),
          ...exprMatch(filterExpr(s.where)),
          ...trendsCohort.get(q),
        },
      },
    ];
    const v =
      s.math === "total"
        ? 1
        : s.math === "sum"
          ? numberValue(s.property!)
          : s.unit === "group"
            ? { $ifNull: ["$groupId", null] }
            : "$distinctId";
    stages.push({
      $project: {
        _id: 0,
        b: bucketKeyExpr("$timestamp", q.grid),
        ...(q.breakdown ? { bv: breakdownValue(q.breakdown.field) } : {}),
        v,
      },
    });
    return stages;
  }

  /**
   * Aggregate a series grouped by `by` (bucket and / or breakdown value). `uniques` groups twice:
   * by key + unit, then counts the non-null units per key.
   */
  async function aggregate(
    q: NormalizedTrends,
    s: NormalizedSeries,
    by: { bucket: boolean; bv: boolean },
    bvMatch: Document | null = null,
  ): Promise<{ b?: number; bv?: string; n: number }[]> {
    const key: Record<string, string> = {};
    if (by.bucket) key.b = "$b";
    if (by.bv) key.bv = "$bv";
    const stages = seriesPipeline(q, s);
    if (bvMatch) stages.push({ $match: { bv: bvMatch } });
    if (s.math === "uniques") {
      const keyOf = Object.fromEntries(Object.keys(key).map((k) => [k, `$_id.${k}`]));
      stages.push({ $group: { _id: { ...key, v: "$v" } } });
      // Person uniques: resolve each distinct id once (with its keys), then dedupe by person.
      if (s.unit === "person") {
        stages.push(
          { $group: { _id: "$_id.v", k: { $push: keyOf } } },
          ...resolveStages(q.project, "_id"),
          { $unwind: "$k" },
          {
            $group: {
              _id: { ...Object.fromEntries(Object.keys(key).map((k) => [k, `$k.${k}`])), v: "$u" },
            },
          },
        );
      }
      stages.push({
        $group: {
          _id: Object.fromEntries(Object.keys(key).map((k) => [k, `$_id.${k}`])),
          n: { $sum: { $cond: [{ $eq: ["$_id.v", null] }, 0, 1] } },
        },
      });
    } else {
      stages.push({ $group: { _id: key, n: { $sum: s.math === "total" ? 1 : "$v" } } });
    }
    const rows = await (await C.events()).aggregate(stages, AGG).toArray();
    return rows.map((r) => ({
      ...(r._id?.b === undefined ? {} : { b: num(r._id.b) }),
      ...(r._id?.bv === undefined ? {} : { bv: String(r._id.bv) }),
      n: num(r.n ?? 0),
    }));
  }

  function lineFrom(
    q: NormalizedTrends,
    index: number,
    bucketRows: { b?: number; n: number }[],
    total: number,
    breakdown?: string,
  ): TrendsLine {
    const { grid } = q;
    const values = Array.from({ length: grid.count }, () => 0);
    for (const r of bucketRows) {
      const i = grid.indexOfKey(r.b!);
      if (i >= 0 && i < grid.count) values[i] = r.n;
    }
    return {
      series: index,
      label: q.series[index]!.label,
      ...(breakdown === undefined ? {} : { breakdown }),
      buckets: values.map((value, i) => ({ at: grid.labels[i]!, value })),
      total,
    };
  }

  async function trendsAgg(q: NormalizedTrends): Promise<TrendsLine[]> {
    if (q.cohort) trendsCohort.set(q, (await cohortScope(q.project, q.cohort)).match);
    const lines: TrendsLine[] = [];
    for (const [index, s] of q.series.entries()) {
      if (!q.breakdown) {
        const buckets = await aggregate(q, s, { bucket: true, bv: false });
        const [total] = await aggregate(q, s, { bucket: false, bv: false });
        lines.push(lineFrom(q, index, buckets, total?.n ?? 0));
        continue;
      }
      const totals = (await aggregate(q, s, { bucket: false, bv: true }))
        .map((r) => ({ bv: r.bv!, n: r.n }))
        .sort((a, b) => b.n - a.n || cmpStr(a.bv, b.bv));
      if (totals.length === 0) continue;
      const top = totals.slice(0, q.breakdown.limit);
      const topValues = top.map((t) => t.bv);
      const bucketRows = await aggregate(q, s, { bucket: true, bv: true }, { $in: topValues });
      const seriesLines = top.map((t) =>
        lineFrom(
          q,
          index,
          bucketRows.filter((r) => r.bv === t.bv),
          t.n,
          t.bv,
        ),
      );
      if (totals.length > top.length) {
        const notTop = { $nin: topValues };
        const otherBuckets = await aggregate(q, s, { bucket: true, bv: false }, notTop);
        const [otherTotal] = await aggregate(q, s, { bucket: false, bv: false }, notTop);
        seriesLines.push(lineFrom(q, index, otherBuckets, otherTotal?.n ?? 0, OTHER_VALUE));
      }
      seriesLines.sort((a, b) => b.total - a.total || cmpStr(a.breakdown ?? "", b.breakdown ?? ""));
      lines.push(...seriesLines);
    }
    return lines;
  }

  async function trendsRollups(q: NormalizedTrends): Promise<TrendsLine[]> {
    const rows = await (
      await C.rollups()
    )
      .aggregate([
        { $match: { project: q.project, day: { $gte: q.from, $lt: q.to } } },
        { $group: { _id: { day: "$day", event: "$event" }, n: { $sum: "$count" } } },
      ])
      .toArray();
    // rollups are UTC days: only a UTC grid reaches here (canUseRollups)
    const { grid } = q;
    return q.series.map((s, index) => {
      const values = Array.from({ length: grid.count }, () => 0);
      let total = 0;
      for (const r of rows) {
        if (s.event !== ANY_EVENT && String(r._id.event) !== s.event) continue;
        const day = num(r._id.day);
        const i = grid.indexOfKey(q.interval === "day" ? day : weekStart(day));
        const n = num(r.n);
        if (i >= 0) values[i]! += n;
        total += n;
      }
      return {
        series: index,
        label: s.label,
        buckets: values.map((value, i) => ({ at: grid.labels[i]!, value })),
        total,
      };
    });
  }

  /** A step / return / entry match: name, `where`, not a bot. */
  const stepMatch = (
    project: string,
    event: string,
    where: CompiledFilter | null,
    extra: Document = {},
  ): Document => ({
    project,
    bot: false,
    ...matchEventQuery(event),
    ...extra,
    ...exprMatch(filterExpr(where)),
  });

  // ── cohorts, unordered funnels, paths (ADR 0016) ─────────────────────────────────────────

  /**
   * Per person, the count of a `did` / `didNot` leaf's events in its range (unmapped distinct
   * ids count for no one): one aggregation per leaf.
   */
  async function leafCounts(
    project: string,
    leaf: Extract<NormalizedCohort, { type: "did" | "didNot" }>,
    asOf: number,
  ): Promise<Map<string, number>> {
    const { from, to } = leafRange(leaf, asOf);
    const rows = await (
      await C.events()
    )
      .aggregate(
        [
          {
            $match: stepMatch(project, leaf.event, leaf.where, {
              timestamp: from === null ? { $lt: to } : { $gte: from, $lt: to },
            }),
          },
          { $group: { _id: "$distinctId", n: { $sum: 1 } } },
          {
            $lookup: {
              from: names.identities,
              localField: "_id",
              foreignField: "distinctId",
              pipeline: [{ $match: { project } }, { $project: { _id: 0, personId: 1 } }],
              as: "_i",
            },
          },
          { $unwind: "$_i" },
          { $group: { _id: "$_i.personId", n: { $sum: "$n" } } },
        ],
        AGG,
      )
      .toArray();
    return new Map(rows.map((r) => [String(r._id), num(r.n)]));
  }

  /**
   * The person ids matching a cohort as of `asOf`: each leaf is one query (events grouped per
   * person, or a persons match on traits); `and` / `or` are set algebra here.
   */
  async function cohortMemberIds(
    project: string,
    filter: NormalizedCohort,
    asOf: number,
  ): Promise<Set<string>> {
    let universe: Promise<Set<string>> | undefined;
    const all = () =>
      (universe ??= C.persons()
        .then((c) => c.find({ project }).project<{ id: string }>({ _id: 0, id: 1 }).toArray())
        .then((rows) => new Set(rows.map((r) => r.id))));
    const evaluate = async (f: NormalizedCohort): Promise<Set<string>> => {
      switch (f.type) {
        case "and":
        case "or": {
          const parts = await Promise.all(f.filters.map(evaluate));
          if (f.type === "or") return new Set(parts.flatMap((s) => [...s]));
          const [first, ...rest] = parts;
          return new Set([...first!].filter((id) => rest.every((s) => s.has(id))));
        }
        case "traits": {
          const rows = await (
            await C.persons()
          )
            .find({ project, ...exprMatch(filterExpr(f.where)) })
            .project<{ id: string }>({ _id: 0, id: 1 })
            .toArray();
          return new Set(rows.map((r) => r.id));
        }
        case "did":
        case "didNot": {
          const [counts, persons] = await Promise.all([leafCounts(project, f, asOf), all()]);
          return new Set(
            [...persons].filter((id) =>
              f.type === "did" ? (counts.get(id) ?? 0) >= f.atLeast : !counts.has(id),
            ),
          );
        }
      }
    };
    return evaluate(filter);
  }

  /** The cohort restriction of a report: `{ ids, match }` (`match` limits events' distinct ids). */
  async function cohortScope(
    project: string,
    scope: CohortScope | null,
  ): Promise<{ ids: string[] | null; match: Document }> {
    if (scope === null) return { ids: null, match: {} };
    const ids = [...(await cohortMemberIds(project, scope.filter, scope.asOf))];
    const rows = await (
      await C.identities()
    )
      .find({ project, personId: { $in: ids } })
      .project<{ distinctId: string }>({ _id: 0, distinctId: 1 })
      .toArray();
    return { ids, match: { distinctId: { $in: rows.map((r) => r.distinctId) } } };
  }

  /**
   * The unordered funnel (ADR 0016): every step event in `[from, to)` anchors; per step, a range
   * window `[0, unbounded]` over the unit's events sorted by time gives the first step-k time at
   * or after the anchor; the completed times sorted give the chain. Rows `{ _id: bv, n…, d… }`.
   */
  async function unorderedFunnelRows(q: NormalizedFunnel, cm: Document): Promise<Document[]> {
    const n = q.steps.length;
    const W = q.windowMs;
    const unit = q.unit === "group" ? { u: "$groupId" } : { d: "$distinctId" };
    const scope: Document = {
      project: q.project,
      bot: false,
      timestamp: { $gte: q.from, $lt: q.to + W },
      ...(q.unit === "group" ? { groupId: { $ne: null } } : {}),
      ...cm,
      $or: q.steps.map((s) => matchEventQuery(s.event)),
    };
    const ks = Array.from({ length: n }, (_, k) => k);
    const sums: Document = { n0: { $sum: 1 } };
    for (let k = 1; k < n; k++) {
      const done = { $gte: ["$depth", k + 1] };
      sums[`n${k}`] = { $sum: { $cond: [done, 1, 0] } };
      sums[`d${k}`] = {
        $sum: {
          $cond: [
            done,
            { $subtract: [{ $arrayElemAt: ["$ts", k] }, { $arrayElemAt: ["$ts", k - 1] }] },
            0,
          ],
        },
      };
    }
    const stages: Document[] = [
      { $match: scope },
      {
        $project: {
          _id: 0,
          ...unit,
          t: "$timestamp",
          id: 1,
          bv: q.breakdown ? breakdownValue(q.breakdown.field) : "",
          ...Object.fromEntries(
            q.steps.map((s, k) => [
              `s${k}`,
              {
                $cond: [
                  { $and: [matchEventExpr(s.event), filterExpr(s.where) ?? true] },
                  "$timestamp",
                  null,
                ],
              },
            ]),
          ),
        },
      },
      ...(q.unit === "person" ? personOfRows(q.project, scope) : []),
      {
        $setWindowFields: {
          partitionBy: "$u",
          sortBy: { t: 1 },
          output: Object.fromEntries(
            ks.map((k) => [`f${k}`, { $min: `$s${k}`, window: { range: [0, "unbounded"] } }]),
          ),
        },
      },
      // Anchors: step events in [from, to).
      { $match: { t: { $lt: q.to }, $or: ks.map((k) => ({ [`s${k}`]: { $ne: null } })) } },
      {
        $set: {
          ts: {
            $sortArray: {
              input: {
                $filter: {
                  input: ks.map((k) => ({
                    $cond: [
                      {
                        $and: [
                          { $ne: [{ $ifNull: [`$f${k}`, null] }, null] },
                          { $lte: [`$f${k}`, { $add: ["$t", W] }] },
                        ],
                      },
                      `$f${k}`,
                      null,
                    ],
                  })),
                  cond: { $ne: ["$$this", null] },
                },
              },
              sortBy: 1,
            },
          },
        },
      },
      { $set: { depth: { $size: "$ts" } } },
      {
        $group: {
          _id: "$u",
          best: {
            $top: {
              sortBy: { depth: -1, t: 1, id: 1 },
              output: { depth: "$depth", bv: "$bv", ts: "$ts" },
            },
          },
        },
      },
      { $replaceWith: "$best" },
      { $group: { _id: "$bv", ...sums } },
    ];
    return (await C.events()).aggregate(stages, AGG).toArray();
  }

  /**
   * Paths (ADR 0016): the unit's anchor is a `$min` window over `{ t, id }`; `$documentNumber`
   * numbers the sequence, `$shift` collapses repeats and reads the next step; a `$facet` returns
   * the step-0 counts and the raw links, relabeled by `buildPaths`.
   */
  async function pathsAgg(q: NormalizedPaths, cm: Document): Promise<PathsResult> {
    const after = q.direction === "after";
    const W = q.windowMs;
    const unit = q.unit === "group" ? { u: "$groupId" } : { d: "$distinctId" };
    const scope: Document = {
      project: q.project,
      bot: false,
      type: { $in: [...ACTIVITY_TYPES] },
      timestamp: after ? { $gte: q.from, $lt: q.to + W } : { $gte: q.from - W, $lt: q.to },
      ...(q.unit === "group" ? { groupId: { $ne: null } } : {}),
      ...(q.exclude.length ? { event: { $nin: q.exclude } } : {}),
      ...cm,
      ...exprMatch(filterExpr(q.where)),
    };
    const isAnchor = {
      $and: [
        q.anchor === null ? true : matchEventExpr(q.anchor),
        { $gte: ["$timestamp", q.from] },
        { $lt: ["$timestamp", q.to] },
      ],
    };
    // `$documentNumber` takes one sort key: `o = { t, id }` compares field by field.
    const order = { o: after ? 1 : -1 };
    const [cmpT, cmpId, edge] = after
      ? (["$gt", "$gte", { $lte: ["$t", { $add: ["$an.t", W] }] }] as const)
      : (["$lt", "$lte", { $gte: ["$t", { $subtract: ["$an.t", W] }] }] as const);
    const stages: Document[] = [
      { $match: scope },
      {
        $project: {
          _id: 0,
          ...unit,
          t: "$timestamp",
          id: 1,
          ev: "$event",
          o: { t: "$timestamp", id: "$id" },
          a: { $cond: [isAnchor, { t: "$timestamp", id: "$id" }, null] },
        },
      },
      ...(q.unit === "person" ? personOfRows(q.project, scope) : []),
      {
        $setWindowFields: {
          partitionBy: "$u",
          output: { an: { $min: "$a", window: { documents: ["unbounded", "unbounded"] } } },
        },
      },
      { $match: { an: { $ne: null } } },
      {
        $match: {
          $expr: {
            $and: [
              {
                $or: [
                  { [cmpT]: ["$t", "$an.t"] },
                  { $and: [{ $eq: ["$t", "$an.t"] }, { [cmpId]: ["$id", "$an.id"] }] },
                ],
              },
              edge,
            ],
          },
        },
      },
      {
        $setWindowFields: {
          partitionBy: "$u",
          sortBy: order,
          output: {
            rn0: { $documentNumber: {} },
            pv: { $shift: { output: "$ev", by: -1, default: null } },
          },
        },
      },
      ...(q.collapseRepeats
        ? [
            {
              $match: {
                $expr: { $not: [{ $and: [{ $gt: ["$rn0", 1] }, { $eq: ["$pv", "$ev"] }] }] },
              },
            },
          ]
        : []),
      {
        $setWindowFields: {
          partitionBy: "$u",
          sortBy: order,
          output: { rn: { $documentNumber: {} } },
        },
      },
      { $set: { step: { $subtract: ["$rn", 1] } } },
      { $match: { step: { $lt: q.steps } } },
      {
        $setWindowFields: {
          partitionBy: "$u",
          sortBy: { step: 1 },
          output: {
            nev: { $shift: { output: "$ev", by: 1, default: null } },
            nt: { $shift: { output: "$t", by: 1, default: null } },
          },
        },
      },
      {
        $facet: {
          s0: [{ $match: { step: 0 } }, { $group: { _id: "$ev", n: { $sum: 1 } } }],
          links: [
            { $match: { nev: { $ne: null } } },
            {
              $group: {
                _id: { step: "$step", a: "$ev", b: "$nev" },
                n: { $sum: 1 },
                s: { $sum: { $abs: { $subtract: ["$nt", "$t"] } } },
              },
            },
          ],
        },
      },
    ];
    const [out] = await (await C.events()).aggregate(stages, AGG).toArray();
    const step0 = new Map<string, number>(
      ((out?.s0 ?? []) as Document[]).map((r) => [String(r._id), num(r.n)]),
    );
    const links: RawPathLink[] = ((out?.links ?? []) as Document[]).map((r) => ({
      step: num(r._id.step),
      from: String(r._id.a),
      to: String(r._id.b),
      count: num(r.n),
      sumMs: num(r.s),
    }));
    return buildPaths(q, step0, links);
  }

  /** The persons of one account, for `cohortMembers({ groupId })`. */
  async function groupPersonIds(project: string, groupId: string): Promise<Set<string>> {
    const rows = await (
      await C.members()
    )
      .find({ project, groupId })
      .project<{ personId: string }>({ _id: 0, personId: 1 })
      .toArray();
    return new Set(rows.map((r) => r.personId));
  }

  // ── the store ────────────────────────────────────────────────────────────────────────────

  let kv: CompareAndSwapKvStorage | undefined;

  const store: MongoEventStore = {
    capabilities,
    collections: names,

    kv: () =>
      (kv ??= mongoKvStorage(() =>
        conn.collection<{ _id: string; value: unknown }>(names.kv),
      ) as CompareAndSwapKvStorage),

    async migrate() {
      for (const [key, indexes] of Object.entries(INDEXES)) {
        const name = names[key as keyof typeof INDEXES];
        await (await conn.collection(name)).createIndexes(indexes);
      }
    },

    async insertEvents(events) {
      const seen = new Set<string>();
      const fresh: StoredEvent[] = [];
      const dupInBatch = new Set<number>();
      events.forEach((e, i) => {
        const k = `${e.project}\u0000${e.messageId}`;
        if (seen.has(k)) dupInBatch.add(i);
        else {
          seen.add(k);
          fresh.push(e);
        }
      });
      if (fresh.length === 0) {
        return { inserted: [], duplicates: events.map((e) => e.messageId) };
      }
      const rejected = new Set<number>();
      try {
        await (
          await C.events()
        ).insertMany(fresh.map(toDoc), { ordered: false, ignoreUndefined: true });
      } catch (error) {
        const errors = writeErrorsOf(error);
        if (!errors || errors.some((w) => w.code !== 11000)) throw error;
        for (const w of errors) rejected.add(w.index);
      }
      const insertedKeys = new Set<string>();
      fresh.forEach((e, i) => {
        if (!rejected.has(i)) insertedKeys.add(`${e.project}\u0000${e.messageId}`);
      });
      if (capabilities.rollups) {
        const counts = new Map<string, RollupDoc>();
        fresh.forEach((e, i) => {
          if (rejected.has(i) || e.bot || !ACTIVITY_TYPES.includes(e.type)) return;
          const day = dayStart(e.timestamp);
          const k = `${e.project}\u0000${day}\u0000${e.event}`;
          const c = counts.get(k);
          if (c) c.count++;
          else counts.set(k, { project: e.project, day, event: e.event, count: 1 });
        });
        if (counts.size > 0) {
          await (
            await C.rollups()
          ).bulkWrite(
            [...counts.values()].map(
              (c): AnyBulkWriteOperation<RollupDoc> => ({
                updateOne: {
                  filter: { project: c.project, day: c.day, event: c.event },
                  update: { $inc: { count: c.count } },
                  upsert: true,
                },
              }),
            ),
            { ordered: false },
          );
        }
      }
      const inserted: string[] = [];
      const duplicates: string[] = [];
      events.forEach((e, i) => {
        if (!dupInBatch.has(i) && insertedKeys.has(`${e.project}\u0000${e.messageId}`)) {
          inserted.push(e.messageId);
        } else duplicates.push(e.messageId);
      });
      return { inserted, duplicates };
    },

    async resolve(project, distinctIds) {
      const out = new Map<string, string>();
      const ids = [...new Set(distinctIds)];
      const c = await C.identities();
      for (let i = 0; i < ids.length; i += 1000) {
        const rows = await c
          .find({ project, distinctId: { $in: ids.slice(i, i + 1000) } })
          .project<{ distinctId: string; personId: string }>({
            _id: 0,
            distinctId: 1,
            personId: 1,
          })
          .toArray();
        for (const r of rows) out.set(r.distinctId, r.personId);
      }
      return out;
    },

    async ensurePerson(project, distinctId, seenAt) {
      const identities = await C.identities();
      const existing = await identities.findOne({ project, distinctId });
      if (existing) return { personId: existing.personId, created: false };
      // Person first, then claim the distinct id on its unique index: whoever sees the identity
      // also finds its person. The loser of a race removes its unclaimed person.
      const id = newId();
      const persons = await C.persons();
      await persons.insertOne({
        project,
        id,
        traits: {},
        identified: false,
        firstSeen: seenAt,
        lastSeen: seenAt,
        createdAt: now(),
      });
      try {
        await identities.insertOne({ project, distinctId, personId: id, createdAt: now() });
        return { personId: id, created: true };
      } catch (error) {
        if (!isDuplicateKey(error)) throw error;
        await persons.deleteOne({ project, id });
        const row = await identities.findOne({ project, distinctId });
        return { personId: row!.personId, created: false };
      }
    },

    async linkIdentity(project, distinctId, personId) {
      const identities = await C.identities();
      let before: IdentityDoc | null = null;
      await upsertRetry(async () => {
        const r: unknown = await identities.findOneAndUpdate(
          { project, distinctId },
          { $set: { personId }, $setOnInsert: { createdAt: now() } },
          { upsert: true, returnDocument: "before" },
        );
        // Driver 6 returns the document; driver 5 a `{ value, ok, lastErrorObject }` result.
        before = (
          r !== null && typeof r === "object" && "lastErrorObject" in r
            ? (r as unknown as { value: IdentityDoc | null }).value
            : r
        ) as IdentityDoc | null;
      });
      // Re-pointing the last id of another person leaves it empty: delete it (and memberships).
      const previous = (before as IdentityDoc | null)?.personId;
      if (previous === undefined || previous === personId) return;
      if ((await identities.countDocuments({ project, personId: previous }, { limit: 1 })) > 0) {
        return;
      }
      await (await C.members()).deleteMany({ project, personId: previous });
      await (await C.persons()).deleteOne({ project, id: previous });
    },

    async mergePersons(project, from, into) {
      if (from === into) return;
      await (
        await C.identities()
      ).updateMany({ project, personId: from }, { $set: { personId: into } });
      const members = await C.members();
      const moved = await members.find({ project, personId: from }).toArray();
      if (moved.length > 0) {
        await members.bulkWrite(
          moved.map(
            (m): AnyBulkWriteOperation<MemberDoc> => ({
              updateOne: {
                filter: { project, groupId: m.groupId, personId: into },
                update: { $min: { firstSeen: m.firstSeen }, $max: { lastSeen: m.lastSeen } },
                upsert: true,
              },
            }),
          ),
          { ordered: false },
        );
        await members.deleteMany({ project, personId: from });
      }
      const persons = await C.persons();
      const f = await persons.findOne({ project, id: from });
      if (!f) return;
      const t = await persons.findOne({ project, id: into });
      if (t) {
        await persons.updateOne(
          { project, id: into },
          {
            $set: {
              traits: { ...f.traits, ...t.traits },
              identified: t.identified || f.identified,
              firstSeen: Math.min(t.firstSeen, f.firstSeen),
              lastSeen: Math.max(t.lastSeen, f.lastSeen),
            },
          },
        );
      } else {
        const { traits, identified, firstSeen, lastSeen, createdAt } = f;
        await upsertRetry(() =>
          persons.updateOne(
            { project, id: into },
            { $setOnInsert: { traits, identified, firstSeen, lastSeen, createdAt } },
            { upsert: true },
          ),
        );
      }
      await persons.deleteOne({ project, id: from });
    },

    async updatePerson(project, personId, patch) {
      // One atomic pipeline update: setOnce fills absent keys, set overwrites.
      const set: Document = {
        traits: {
          $mergeObjects: [
            { $literal: patch.setOnce ?? {} },
            "$traits",
            { $literal: patch.set ?? {} },
          ],
        },
      };
      if (patch.identified !== undefined) set.identified = { $literal: patch.identified };
      if (patch.seenAt !== undefined) {
        set.firstSeen = { $min: ["$firstSeen", patch.seenAt] };
        set.lastSeen = { $max: ["$lastSeen", patch.seenAt] };
      }
      await (await C.persons()).updateOne({ project, id: personId }, [{ $set: set }]);
    },

    async getPerson(project, personId) {
      const row = await (await C.persons()).findOne({ project, id: personId });
      return row ? ((await personsFrom(project, [row]))[0] ?? null) : null;
    },

    async listPersons(q) {
      const limit = listLimit(q.limit);
      const stages: Document[] = [
        { $match: { project: q.project, ...keysetDesc(q.cursor) } },
        { $sort: { lastSeen: -1, id: -1 } },
      ];
      if (q.groupId !== undefined) {
        stages.push(
          {
            $lookup: {
              from: names.groupMembers,
              localField: "id",
              foreignField: "personId",
              pipeline: [{ $match: { project: q.project, groupId: q.groupId } }, { $limit: 1 }],
              as: "_m",
            },
          },
          { $match: { "_m.0": { $exists: true } } },
        );
      }
      if (q.search) {
        const needle = q.search;
        stages.push(
          {
            $lookup: {
              from: names.identities,
              localField: "id",
              foreignField: "personId",
              pipeline: [
                { $match: { project: q.project } },
                { $match: { $expr: containsI("$distinctId", needle) } },
                { $limit: 1 },
              ],
              as: "_d",
            },
          },
          {
            $match: {
              $or: [
                { "_d.0": { $exists: true } },
                { $expr: containsI("$traits.email", needle) },
                { $expr: containsI("$traits.name", needle) },
              ],
            },
          },
        );
      }
      stages.push({ $limit: limit + 1 }, { $project: { _m: 0, _d: 0 } });
      const rows = (await (await C.persons()).aggregate(stages, AGG).toArray()) as PersonDoc[];
      const page = pageOf(rows, limit);
      return { items: await personsFrom(q.project, page.rows), next: page.next };
    },

    async upsertGroup(project, groupId, patch) {
      const groups = await C.groups();
      const t = patch.seenAt;
      // Insert-or-update in one pipeline: a new group starts at seenAt (or now).
      const set: Document = {
        traits: { $mergeObjects: ["$traits", { $literal: patch.set ?? {} }] },
        firstSeen: {
          $ifNull: [t === undefined ? "$firstSeen" : { $min: ["$firstSeen", t] }, t ?? now()],
        },
        lastSeen: {
          $ifNull: [t === undefined ? "$lastSeen" : { $max: ["$lastSeen", t] }, t ?? now()],
        },
      };
      await upsertRetry(() =>
        groups.updateOne({ project, id: groupId }, [{ $set: set }], { upsert: true }),
      );
    },

    async addGroupMember(project, groupId, personId, seenAt) {
      await upsertRetry(async () =>
        (await C.groups()).updateOne(
          { project, id: groupId },
          { $setOnInsert: { traits: {}, firstSeen: seenAt, lastSeen: seenAt } },
          { upsert: true },
        ),
      );
      await upsertRetry(async () =>
        (await C.members()).updateOne(
          { project, groupId, personId },
          { $min: { firstSeen: seenAt }, $max: { lastSeen: seenAt } },
          { upsert: true },
        ),
      );
    },

    async currentGroup(project, personId) {
      const [row] = await (
        await C.members()
      )
        .find({ project, personId })
        .sort({ lastSeen: -1, groupId: 1 })
        .limit(1)
        .toArray();
      return row ? row.groupId : null;
    },

    async getGroup(project, groupId) {
      const row = await (await C.groups()).findOne({ project, id: groupId });
      if (!row) return null;
      const memberCount = await (await C.members()).countDocuments({ project, groupId });
      return toGroup(project, { ...row, memberCount });
    },

    async listGroups(q) {
      const limit = listLimit(q.limit);
      const match: Document = { project: q.project, ...keysetDesc(q.cursor) };
      const search = q.search
        ? {
            $expr: {
              $or: [containsI("$id", q.search), containsI("$traits.name", q.search)],
            },
          }
        : {};
      const rows = await (
        await C.groups()
      )
        .aggregate(
          [
            { $match: { ...match, ...search } },
            { $sort: { lastSeen: -1, id: -1 } },
            { $limit: limit + 1 },
            {
              $lookup: {
                from: names.groupMembers,
                localField: "id",
                foreignField: "groupId",
                pipeline: [{ $match: { project: q.project } }, { $count: "n" }],
                as: "_c",
              },
            },
            { $set: { memberCount: { $ifNull: [{ $first: "$_c.n" }, 0] } } },
          ],
          AGG,
        )
        .toArray();
      const page = pageOf(rows as (Document & { lastSeen: number; id: string })[], limit);
      return { items: page.rows.map((r) => toGroup(q.project, r)), next: page.next };
    },

    async events(query): Promise<Page<StoredEvent>> {
      const q = normalizeEventList(query);
      const match: Document = { project: q.project };
      if (!q.includeBots) match.bot = false;
      const and: Document[] = [];
      if (q.personId !== null) {
        and.push({ distinctId: { $in: await distinctIdsOf(q.project, q.personId) } });
      }
      if (q.groupId !== null) match.groupId = q.groupId;
      if (q.distinctId !== null) and.push({ distinctId: q.distinctId });
      if (q.events !== null) match.event = { $in: q.events };
      if (q.types !== null) match.type = { $in: q.types };
      const ts: Document = {};
      if (q.from !== null) ts.$gte = q.from;
      if (q.to !== null) ts.$lt = q.to;
      if (q.from !== null || q.to !== null) match.timestamp = ts;
      Object.assign(match, exprMatch(filterExpr(q.where)));
      const events = await C.events();
      const fetch = (extra: Document | null, sort: Document, limit: number) =>
        events
          .find({
            ...match,
            ...(and.length || extra ? { $and: [...and, ...(extra ? [extra] : [])] } : {}),
          })
          .sort(sort)
          .limit(limit)
          .toArray();
      if (q.after !== null) {
        if (q.after === "now") {
          const [last] = await fetch(null, { receivedAt: -1, id: -1 }, 1);
          return {
            items: [],
            next: encodeCursor(last ? [num(last.receivedAt), String(last.id)] : [0, ""]),
          };
        }
        const [r, id] = q.after;
        const rows = await fetch(
          { $or: [{ receivedAt: { $gt: r } }, { receivedAt: r, id: { $gt: id } }] },
          { receivedAt: 1, id: 1 },
          q.limit,
        );
        const items = rows.map(toEvent);
        const last = items.at(-1);
        return { items, next: encodeCursor(last ? [last.receivedAt, last.id] : q.after) };
      }
      const seek = q.cursor
        ? {
            $or: [
              { timestamp: { $lt: q.cursor[0] } },
              { timestamp: q.cursor[0], id: { $lt: q.cursor[1] } },
            ],
          }
        : null;
      const rows = await fetch(seek, { timestamp: -1, id: -1 }, q.limit + 1);
      const items = rows.slice(0, q.limit).map(toEvent);
      const last = items.at(-1);
      return {
        items,
        next: rows.length > q.limit && last ? encodeCursor([last.timestamp, last.id]) : null,
      };
    },

    async trends(query) {
      const q = validateTrends(query, capabilities);
      if (capabilities.rollups && canUseRollups(q)) {
        return { lines: await trendsRollups(q), fromRollups: true };
      }
      return { lines: await trendsAgg(q) };
    },

    async funnel(query) {
      const q = validateFunnel(query, capabilities);
      const n = q.steps.length;
      const W = q.windowMs;
      const { match: cm } = await cohortScope(q.project, q.cohort);
      // Rows carry `u` (account) or `d` (distinct id, resolved to a person after the union).
      const unit = q.unit === "group" ? { u: "$groupId" } : { d: "$distinctId" };
      const unitMatch = { ...(q.unit === "group" ? { groupId: { $ne: null } } : {}), ...cm };
      const first = q.steps[0]!;
      // Candidate rows: first-step events in [from, to), carrying the chain t0 … t(n-1).
      const candidates: Document[] = [
        {
          $match: stepMatch(q.project, first.event, first.where, {
            timestamp: { $gte: q.from, $lt: q.to },
            ...unitMatch,
          }),
        },
        {
          $project: {
            _id: 0,
            ...unit,
            c: { $literal: true },
            id: 1,
            t0: "$timestamp",
            bv: q.breakdown ? breakdownValue(q.breakdown.field) : "",
          },
        },
      ];
      // Event rows: events of steps 1 … n-1 in (from, to + window), with `s<k>` = their time
      // when they match step k (an event may match several steps).
      const later = q.steps.slice(1);
      const events: Document[] = [
        {
          $match: {
            project: q.project,
            bot: false,
            timestamp: { $gt: q.from, $lt: q.to + W },
            ...unitMatch,
            $or: later.map((s) => matchEventQuery(s.event)),
          },
        },
        {
          $project: {
            _id: 0,
            ...unit,
            t: "$timestamp",
            ...Object.fromEntries(
              later.map((s, j) => [
                `s${j + 1}`,
                {
                  $cond: [
                    { $and: [matchEventExpr(s.event), filterExpr(s.where) ?? true] },
                    "$timestamp",
                    null,
                  ],
                },
              ]),
            ),
          },
        },
      ];
      // A key no event reaches: a broken chain sorts past every event (its window is empty).
      const NEVER = 9e15;
      const stages: Document[] = [
        ...candidates,
        { $unionWith: { coll: names.events, pipeline: events } },
        ...(q.unit === "person"
          ? personOfRows(q.project, {
              project: q.project,
              bot: false,
              timestamp: { $gte: q.from, $lt: q.to + W },
              ...cm,
              $or: q.steps.map((s) => matchEventQuery(s.event)),
            })
          : []),
      ];
      // Step k: each chain row (key = t(k-1)) takes the earliest step-k event time >= key + 1
      // (strictly later; times are integer ms), kept when <= t0 + window. One range window per
      // step over the rows of a unit sorted by key.
      for (let k = 1; k < n; k++) {
        const prev = `$t${k - 1}`;
        stages.push(
          {
            $set: {
              key: { $cond: ["$c", { $ifNull: [prev, NEVER] }, "$t"] },
            },
          },
          {
            $setWindowFields: {
              partitionBy: "$u",
              sortBy: { key: 1 },
              output: {
                nx: { $min: `$s${k}`, window: { range: [1, "unbounded"] } },
              },
            },
          },
          {
            $set: {
              [`t${k}`]: {
                $cond: [
                  {
                    $and: [
                      "$c",
                      { $ne: [{ $ifNull: ["$nx", null] }, null] },
                      { $lte: ["$nx", { $add: ["$t0", W] }] },
                    ],
                  },
                  "$nx",
                  null,
                ],
              },
            },
          },
        );
      }
      const depth = cases(
        Array.from({ length: n - 1 }, (_, j) => [{ $eq: [`$t${j + 1}`, null] }, j + 1] as const),
        n,
      );
      const sums: Document = { n0: { $sum: 1 } };
      for (let k = 1; k < n; k++) {
        sums[`n${k}`] = { $sum: { $cond: [{ $gte: ["$depth", k + 1] }, 1, 0] } };
        sums[`d${k}`] = {
          $sum: {
            $cond: [{ $gte: ["$depth", k + 1] }, { $subtract: [`$t${k}`, `$t${k - 1}`] }, 0],
          },
        };
      }
      const chainFields = Object.fromEntries(
        Array.from({ length: n }, (_, k) => [`t${k}`, `$t${k}`]),
      );
      stages.push(
        { $match: { c: true } },
        { $set: { depth } },
        // The unit's chain: deepest, then earliest t0, then smallest first-step event id.
        {
          $group: {
            _id: "$u",
            best: {
              $top: {
                sortBy: { depth: -1, t0: 1, id: 1 },
                output: { depth: "$depth", bv: "$bv", ...chainFields },
              },
            },
          },
        },
        { $replaceWith: "$best" },
        { $group: { _id: "$bv", ...sums } },
      );
      const rows =
        q.order === "unordered"
          ? await unorderedFunnelRows(q, cm)
          : await (await C.events()).aggregate(stages, AGG).toArray();
      const parsed = rows.map((r) => ({
        bv: String(r._id),
        counts: Array.from({ length: n }, (_, k) => num(r[`n${k}`] ?? 0)),
        sums: Array.from({ length: n }, (_, k) => (k === 0 ? 0 : num(r[`d${k}`] ?? 0))),
      }));
      const line = (xs: typeof parsed, breakdown?: string): FunnelLine => ({
        ...(breakdown === undefined ? {} : { breakdown }),
        steps: funnelSteps(
          q,
          Array.from({ length: n }, (_, k) => xs.reduce((a, x) => a + x.counts[k]!, 0)),
          Array.from({ length: n }, (_, k) => xs.reduce((a, x) => a + x.sums[k]!, 0)),
        ),
      });
      const result: FunnelResult = { overall: line(parsed) };
      if (!q.breakdown) return result;
      const ranked = [...parsed].sort((a, b) => b.counts[0]! - a.counts[0]! || cmpStr(a.bv, b.bv));
      const lines = ranked.slice(0, q.breakdown.limit).map((x) => line([x], x.bv));
      const rest = ranked.slice(q.breakdown.limit);
      if (rest.length > 0) lines.push(line(rest, OTHER_VALUE));
      result.breakdown = lines.sort(byFirstCountThenValue);
      return result;
    },

    async retention(query) {
      const q = validateRetention(query, capabilities);
      // keys are local wall-clock ms floored to a day / week: period k = (key − cohort key) / P
      const P = bucketMs(q.interval);
      const { grid } = q;
      const { ids, match: cm } = await cohortScope(q.project, q.cohort);
      // Entry rows {u, e}: the person's firstSeen, or its first startEvent over all history.
      const entry =
        q.startEvent === null
          ? {
              coll: names.persons,
              pipeline: [
                {
                  $match: {
                    project: q.project,
                    firstSeen: { $gte: q.from, $lt: q.to },
                    ...(ids === null ? {} : { id: { $in: ids } }),
                  },
                },
                { $project: { _id: 0, u: "$id", e: "$firstSeen" } },
              ],
            }
          : {
              coll: names.events,
              pipeline: [
                { $match: stepMatch(q.project, q.startEvent, q.where, cm) },
                { $group: { _id: "$distinctId", e: { $min: "$timestamp" } } },
                ...resolveStages(q.project, "_id"),
                { $group: { _id: "$u", e: { $min: "$e" } } },
                { $match: { e: { $gte: q.from, $lt: q.to } } },
                { $project: { _id: 0, u: "$_id", e: 1 } },
              ],
            };
      const stages: Document[] = [
        // Return rows {u, b, mt}: per person and bucket, the latest return time.
        {
          $match: stepMatch(q.project, q.returnEvent, q.where, {
            timestamp: { $gte: grid.starts[0]!, $lt: grid.end },
            ...cm,
          }),
        },
        {
          $group: {
            _id: { d: "$distinctId", b: bucketKeyExpr("$timestamp", grid) },
            mt: { $max: "$timestamp" },
          },
        },
        { $group: { _id: "$_id.d", r: { $push: { b: "$_id.b", mt: "$mt" } } } },
        ...resolveStages(q.project, "_id"),
        { $unwind: "$r" },
        { $group: { _id: { u: "$u", b: "$r.b" }, mt: { $max: "$r.mt" } } },
        { $project: { _id: 0, u: "$_id.u", r: { b: "$_id.b", mt: "$mt" } } },
        { $unionWith: entry },
        { $group: { _id: "$u", e: { $min: "$e" }, r: { $push: "$r" } } },
        { $match: { e: { $ne: null } } },
        { $set: { cs: bucketKeyExpr("$e", grid) } },
        {
          $facet: {
            sizes: [{ $group: { _id: "$cs", n: { $sum: 1 } } }],
            cells: [
              { $unwind: "$r" },
              // Cell k: a return in [cs + kP, cs + (k+1)P) at or after the entry.
              {
                $match: {
                  $expr: {
                    $and: [
                      { $gte: ["$r.b", "$cs"] },
                      { $lt: ["$r.b", { $add: ["$cs", q.periods * P] }] },
                      { $gte: ["$r.mt", "$e"] },
                    ],
                  },
                },
              },
              {
                $group: {
                  _id: { cs: "$cs", k: { $divide: [{ $subtract: ["$r.b", "$cs"] }, P] } },
                  n: { $sum: 1 },
                },
              },
            ],
          },
        },
      ];
      const [out] = await (await C.events()).aggregate(stages, AGG).toArray();
      const cohorts = grid.labels.slice(0, grid.count).map((at) => ({
        at,
        size: 0,
        counts: Array.from({ length: q.periods }, () => 0),
      }));
      const indexOf = (key: number): number => {
        const i = grid.indexOfKey(key);
        return i < grid.count ? i : -1;
      };
      for (const r of (out?.sizes ?? []) as Document[]) {
        const i = indexOf(num(r._id));
        if (i >= 0) cohorts[i]!.size = num(r.n);
      }
      for (const r of (out?.cells ?? []) as Document[]) {
        const i = indexOf(num(r._id.cs));
        const k = num(r._id.k);
        if (i >= 0 && k >= 0 && k < q.periods) cohorts[i]!.counts[k] = num(r.n);
      }
      return { interval: q.interval, periods: q.periods, cohorts };
    },

    async paths(query) {
      const q = validatePaths(query, capabilities);
      return pathsAgg(q, (await cohortScope(q.project, q.cohort)).match);
    },

    async cohortMembers(project, filter, options) {
      const f = normalizeCohortFilter(filter, capabilities.maxRangeDays);
      const q = normalizeCohortMembers(options, now());
      const ids = await cohortMemberIds(project, f, q.asOf);
      const group = q.groupId === null ? null : await groupPersonIds(project, q.groupId);
      return pageMembers(ids, q, (id) => group?.has(id) ?? false);
    },

    async cohortCount(project, filter, options) {
      const f = normalizeCohortFilter(filter, capabilities.maxRangeDays);
      const q = normalizeCohortMembers(options, now());
      const ids = await cohortMemberIds(project, f, q.asOf);
      if (q.groupId === null) return ids.size;
      const group = await groupPersonIds(project, q.groupId);
      let n = 0;
      for (const id of ids) if (group.has(id)) n++;
      return n;
    },

    async eventNames(project) {
      const out: EventNameStat[] = [];
      if (capabilities.rollups) {
        const rows = await (
          await C.rollups()
        )
          .aggregate([
            { $match: { project, count: { $gt: 0 } } },
            { $group: { _id: "$event", n: { $sum: "$count" }, last: { $max: "$day" } } },
          ])
          .toArray();
        for (const r of rows) {
          const event = String(r._id);
          out.push({ event, type: activityTypeOf(event), count: num(r.n), lastSeen: num(r.last) });
        }
      }
      // The bounded scan: the window up to the latest non-bot event (one index walk).
      const events = await C.events();
      const [latest] = await events
        .find({ project, bot: false })
        .sort({ timestamp: -1 })
        .limit(1)
        .project<{ timestamp: number }>({ _id: 0, timestamp: 1 })
        .toArray();
      if (latest) {
        const since = num(latest.timestamp) - EVENT_NAME_WINDOW_MS;
        const rows = await events
          .aggregate([
            {
              $match: {
                project,
                bot: false,
                timestamp: { $gte: since },
                ...(capabilities.rollups ? { event: { $in: [...NON_ACTIVITY_EVENTS] } } : {}),
              },
            },
            {
              $group: {
                _id: { event: "$event", type: "$type" },
                n: { $sum: 1 },
                last: { $max: "$timestamp" },
              },
            },
          ])
          .toArray();
        for (const r of rows) {
          out.push({
            event: String(r._id.event),
            type: r._id.type as EventType,
            count: num(r.n),
            lastSeen: num(r.last),
          });
        }
      }
      return out.sort(compareEventNames);
    },

    async propertyKeys(project, event, groupId) {
      const rows = await (
        await C.events()
      )
        .aggregate([
          {
            $match: {
              project,
              bot: false,
              ...(event === undefined ? {} : { event }),
              ...(groupId === undefined ? {} : { groupId }),
            },
          },
          { $sort: { timestamp: -1, id: -1 } },
          { $limit: PROPERTY_KEY_SAMPLE },
          {
            $project: {
              _id: 0,
              k: {
                $cond: [
                  { $eq: [{ $type: "$properties" }, "object"] },
                  { $map: { input: { $objectToArray: "$properties" }, in: "$$this.k" } },
                  [],
                ],
              },
            },
          },
          { $unwind: "$k" },
          { $group: { _id: "$k" } },
        ])
        .toArray();
      return rows.map((r) => String(r._id)).sort(cmpStr);
    },

    async deletePerson(project, personId) {
      const ids = await distinctIdsOf(project, personId);
      const events = await C.events();
      const scope = { project, distinctId: { $in: ids } };
      const count = ids.length === 0 ? 0 : await events.countDocuments(scope);
      if (capabilities.rollups && count > 0) {
        const rows = await events
          .aggregate([
            { $match: { ...scope, bot: false, type: { $in: [...ACTIVITY_TYPES] } } },
            {
              $group: {
                _id: { day: bucketExpr("$timestamp", "day"), event: "$event" },
                n: { $sum: 1 },
              },
            },
          ])
          .toArray();
        if (rows.length > 0) {
          const rollups = await C.rollups();
          await rollups.bulkWrite(
            rows.map(
              (r): AnyBulkWriteOperation<RollupDoc> => ({
                updateOne: {
                  filter: { project, day: num(r._id.day), event: String(r._id.event) },
                  update: { $inc: { count: -num(r.n) } },
                },
              }),
            ),
            { ordered: false },
          );
          await rollups.deleteMany({ project, count: { $lte: 0 } });
        }
      }
      if (count > 0) await events.deleteMany(scope);
      await (await C.identities()).deleteMany({ project, personId });
      await (await C.members()).deleteMany({ project, personId });
      await (await C.persons()).deleteOne({ project, id: personId });
      return { events: count, identities: ids.length };
    },

    exportEvents(query) {
      const q = normalizeExport(query);
      return (async function* () {
        const match: Document = { project: q.project };
        const ts: Document = {};
        if (q.from !== null) ts.$gte = q.from;
        if (q.to !== null) ts.$lt = q.to;
        if (q.from !== null || q.to !== null) match.timestamp = ts;
        if (q.personId !== null) {
          match.distinctId = { $in: await distinctIdsOf(q.project, q.personId) };
        }
        const events = await C.events();
        let after: [number, string] | null = null;
        for (;;) {
          const seek: Document = after
            ? {
                $or: [
                  { timestamp: { $gt: after[0] } },
                  { timestamp: after[0], id: { $gt: after[1] } },
                ],
              }
            : {};
          const rows = await events
            .find({ $and: [match, seek] })
            .sort({ timestamp: 1, id: 1 })
            .limit(500)
            .toArray();
          for (const r of rows) yield toEvent(r);
          if (rows.length < 500) return;
          const last = toEvent(rows.at(-1)!);
          after = [last.timestamp, last.id];
        }
      })();
    },

    async deleteProject(project) {
      for (const c of Object.values(C)) await (await c()).deleteMany({ project });
    },

    async close() {
      await closeConn();
    },
  };

  // ── multi-writer (ADR 0015) ──────────────────────────────────────────────────────────────

  const leaseMs = Math.max(1000, options.lockLeaseMs ?? 30_000);
  const lockTimeoutMs = options.lockTimeoutMs ?? 60_000;
  const locks = () => conn.collection<LockDoc>(names.locks);
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  // Server time (`$$NOW`) for expiry, so app servers' clock skew doesn't matter.
  const renewed = [{ $set: { expiresAt: { $add: ["$$NOW", leaseMs] } } }];

  /** Take the project's lease: insert it, or take it over once lapsed. Returns the owner token. */
  async function acquire(project: string): Promise<string> {
    const owner = newPersonId().replace(/^prs_/, "lck_");
    const c = await locks();
    const deadline = Date.now() + lockTimeoutMs;
    for (let attempt = 0; ; attempt++) {
      const take = [{ $set: { owner, expiresAt: { $add: ["$$NOW", leaseMs] } } }];
      // Take over a lapsed lease (atomic per document: one taker wins).
      const lapsed = await c.updateOne(
        { _id: project, $expr: { $lte: ["$expiresAt", "$$NOW"] } },
        take,
      );
      if (lapsed.modifiedCount === 1) return owner;
      try {
        // Or create it: the filter never matches a held lease, so the upsert inserts — and the
        // insert fails on `_id` while another process holds it.
        await c.updateOne({ _id: project, owner: "" }, take, { upsert: true });
        return owner;
      } catch (error) {
        if (!isDuplicateKey(error)) throw error;
      }
      if (Date.now() > deadline) {
        throw new Error(
          `${SUBPATH}: timed out after ${lockTimeoutMs} ms waiting for the write lock of project ${JSON.stringify(project)}`,
        );
      }
      await sleep(Math.min(2 ** attempt * 5, 200) * (0.5 + Math.random()));
    }
  }

  store.withProjectLock = async (project, fn) => {
    const owner = await acquire(project);
    let lost = false;
    const timer = setInterval(() => {
      void locks()
        .then((c) => c.updateOne({ _id: project, owner }, renewed))
        .then((r) => {
          if (r.matchedCount === 0) lost = true;
        })
        .catch(() => undefined);
    }, leaseMs / 3);
    try {
      // The view: this store, re-entrant for the locked project.
      const view: EventStore = Object.create(store) as EventStore;
      view.withProjectLock = (p, f) => (p === project ? f(view) : store.withProjectLock!(p, f));
      return await fn(view);
    } finally {
      clearInterval(timer);
      await (await locks()).deleteOne({ _id: project, owner }).catch(() => undefined);
      if (lost) {
        console.warn(
          `[${SUBPATH}] the write lease of project ${JSON.stringify(project)} lapsed while held (a stall longer than lockLeaseMs): run reconcilePersons() and rebuildRollups()`,
        );
      }
    }
  };

  store.reconcilePersons = async (project, opts = {}) => {
    const graceMs = opts.graceMs ?? 60_000;
    const persons = await C.persons();
    const identities = await C.identities();
    // Identities whose person is missing (a crash, or a lapsed lease): give them a person again.
    const dangling = await identities
      .aggregate<{ _id: string; ids: string[] }>(
        [
          { $match: { project } },
          {
            $lookup: {
              from: names.persons,
              let: { p: "$personId" },
              pipeline: [
                {
                  $match: {
                    $expr: { $and: [{ $eq: ["$project", project] }, { $eq: ["$id", "$$p"] }] },
                  },
                },
                { $project: { _id: 1 } },
              ],
              as: "person",
            },
          },
          { $match: { person: { $size: 0 } } },
          { $group: { _id: "$personId", ids: { $push: "$distinctId" } } },
        ],
        AGG,
      )
      .toArray();
    const events = await C.events();
    let danglingIdentities = 0;
    for (const d of dangling) {
      danglingIdentities += d.ids.length;
      const [range] = await events
        .aggregate<{ first: number; last: number }>([
          { $match: { project, distinctId: { $in: d.ids } } },
          { $group: { _id: null, first: { $min: "$timestamp" }, last: { $max: "$timestamp" } } },
        ])
        .toArray();
      const t = now();
      await upsertRetry(() =>
        persons.updateOne(
          { project, id: d._id },
          {
            $setOnInsert: {
              traits: {},
              identified: false,
              firstSeen: range?.first ?? t,
              lastSeen: range?.last ?? t,
              createdAt: t,
            },
          },
          { upsert: true },
        ),
      );
    }
    // Persons no identity maps to (a crash between creating a person and claiming its id).
    const empty = await persons
      .aggregate<{ id: string }>(
        [
          { $match: { project, createdAt: { $lte: now() - graceMs } } },
          {
            $lookup: {
              from: names.identities,
              let: { p: "$id" },
              pipeline: [
                {
                  $match: {
                    $expr: {
                      $and: [{ $eq: ["$project", project] }, { $eq: ["$personId", "$$p"] }],
                    },
                  },
                },
                { $limit: 1 },
                { $project: { _id: 1 } },
              ],
              as: "ids",
            },
          },
          { $match: { ids: { $size: 0 } } },
          { $project: { _id: 0, id: 1 } },
        ],
        AGG,
      )
      .toArray();
    for (const p of empty) {
      // Re-check: a writer may have linked an id since the scan.
      if ((await identities.countDocuments({ project, personId: p.id }, { limit: 1 })) > 0) {
        continue;
      }
      await (await C.members()).deleteMany({ project, personId: p.id });
      await persons.deleteOne({ project, id: p.id });
    }
    const [unresolved] = await events
      .aggregate<{ n: number }>(
        [
          { $match: { project, bot: false } },
          { $group: { _id: "$distinctId", n: { $sum: 1 } } },
          {
            $lookup: {
              from: names.identities,
              let: { d: "$_id" },
              pipeline: [
                {
                  $match: {
                    $expr: {
                      $and: [{ $eq: ["$project", project] }, { $eq: ["$distinctId", "$$d"] }],
                    },
                  },
                },
                { $limit: 1 },
                { $project: { _id: 1 } },
              ],
              as: "ids",
            },
          },
          { $match: { ids: { $size: 0 } } },
          { $group: { _id: null, n: { $sum: "$n" } } },
        ],
        AGG,
      )
      .toArray();
    return {
      emptyPersons: empty.length,
      danglingIdentities,
      unresolvedEvents: unresolved?.n ?? 0,
    };
  };

  if (capabilities.rollups) {
    store.rebuildRollups = async (project) => {
      const fresh = (
        await (
          await C.events()
        )
          .aggregate<{ _id: { day: number; event: string }; n: number }>(
            [
              { $match: { project, bot: false, type: { $in: [...ACTIVITY_TYPES] } } },
              {
                $group: {
                  _id: { day: bucketExpr("$timestamp", "day"), event: "$event" },
                  n: { $sum: 1 },
                },
              },
            ],
            AGG,
          )
          .toArray()
      ).map((r) => ({ day: num(r._id.day), event: String(r._id.event), count: num(r.n) }));
      const rollups = await C.rollups();
      const current = (await rollups.find({ project }).toArray()).map((r) => ({
        day: num(r.day),
        event: String(r.event),
        count: num(r.count),
      }));
      const fixes = diffRollups(current, fresh);
      if (fixes.length > 0) {
        await rollups.bulkWrite(
          fixes.map(
            (f): AnyBulkWriteOperation<RollupDoc> =>
              f.count === 0
                ? { deleteMany: { filter: { project, day: f.day, event: f.event } } }
                : {
                    // `$inc` by the difference: an insert racing the rebuild still counts.
                    updateOne: {
                      filter: { project, day: f.day, event: f.event },
                      update: { $inc: { count: f.delta } },
                      upsert: true,
                    },
                  },
          ),
          { ordered: false },
        );
      }
      return { rows: fresh.length, fixed: fixes.length };
    };
  }
  return store;
}

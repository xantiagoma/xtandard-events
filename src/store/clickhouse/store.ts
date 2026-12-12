/**
 * The ClickHouse event store over the HTTP interface (`fetch` only; ADR 0003, 0013). Reports are
 * ClickHouse SQL from `./sql.ts` (shared with the Tinybird / Analytics Engine stores); the
 * identity tables are `ReplacingMergeTree`s read with `FINAL`.
 *
 * ClickHouse has no transactions and no unique constraints, so the store serializes its writes
 * **per project in this process** (an async mutex): `insertEvents` reads the batch's message ids
 * before inserting (dedupe), and the identity primitives read, then insert a new row version.
 * Two processes writing the same project can race (see `docs/STORE.md`, "ClickHouse"; ADR
 * 0015): `identityLocks` is false, and `reconcilePersons()` repairs what a race leaves (merges
 * leave a `$merged_into` breadcrumb on the tombstone for it); `rebuildRollups()` recounts the
 * rollups, which are not written atomically with the events.
 *
 * @module
 */

import { escapeLike } from "@xtandard/lib/filters";
import { ACTIVITY_TYPES, type EventType, type JsonObject, type StoredEvent } from "../../schema.ts";
import { decodeCursor, encodeCursor } from "../../reports/cursor.ts";
import { listLimit, normalizeEventList, normalizeExport } from "../../reports/list.ts";
import { dayStart, weekStart } from "../../reports/time.ts";
import {
  ANY_EVENT,
  validateFunnel,
  validatePaths,
  validateRetention,
  validateTrends,
  type NormalizedTrends,
} from "../../reports/validate.ts";
import {
  memberCursor,
  normalizeCohortFilter,
  normalizeCohortMembers,
  type NormalizedCohort,
  type NormalizedCohortMembers,
} from "../../reports/cohorts.ts";
import {
  DEFAULT_CAPABILITIES,
  type EventNameStat,
  type EventStore,
  type EventStoreCapabilities,
  type Group,
  type Page,
  type Person,
  type TrendsLine,
} from "../contract.ts";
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
} from "../shared.ts";
import { createClickhouseHttp, type ClickhouseHttp, type ClickhouseHttpOptions } from "./http.ts";
import { clickhouseSchema, clickhouseTableNames, type ClickhouseTableNames } from "./schema.ts";
import {
  bucketExpr,
  chFunnel,
  chPaths,
  chRetention,
  cohortPredicate,
  chTrends,
  EVENT_COLUMNS,
  EVENT_SELECT,
  eventListWhere,
  eventRow,
  jsonText,
  NOT_BOT,
  num,
  paramBinder,
  tableRef,
  toStoredEvent,
  truthy,
  type ChBinder,
  type ChReportSource,
  type ChRow,
} from "./sql.ts";

/** Options for {@link createClickhouseEventStore}. */
export interface ClickhouseEventStoreOptions extends ClickhouseHttpOptions {
  /** Table name prefix, `[a-z_][a-z0-9_]*`. Default `"xtandard_events_"`. */
  tablePrefix?: string;
  /** Override capability flags. */
  capabilities?: Partial<EventStoreCapabilities>;
  /** New person ids. Default `prs_` + ULID. */
  generateId?: () => string;
  /** Clock for identity `created_at` and row versions. Default `Date.now`. */
  now?: () => number;
}

/** The ClickHouse {@link EventStore}, plus its table names and raw client. */
export interface ClickhouseEventStore extends EventStore {
  /** The table names in use. */
  readonly tables: ClickhouseTableNames;
  /** The HTTP client (run your own SQL against the same database). */
  readonly http: ClickhouseHttp;
}

const parse = (v: unknown): JsonObject =>
  v === null || v === undefined || v === "" ? {} : (JSON.parse(String(v)) as JsonObject);
const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** A per-key async mutex (writes of one project run one at a time in this process). */
function keyedMutex() {
  const tails = new Map<string, Promise<unknown>>();
  return async function lock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = tails.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => undefined);
    tails.set(key, tail);
    try {
      return await run;
    } finally {
      if (tails.get(key) === tail) tails.delete(key);
    }
  };
}

const IDENTITY_COLUMNS = [
  "project",
  "distinct_id",
  "person_id",
  "created_at",
  "version",
  "is_deleted",
];
const PERSON_COLUMNS = [
  "project",
  "id",
  "traits",
  "identified",
  "first_seen",
  "last_seen",
  "created_at",
  "version",
  "is_deleted",
];
const GROUP_COLUMNS = [
  "project",
  "id",
  "traits",
  "first_seen",
  "last_seen",
  "version",
  "is_deleted",
];
const MEMBER_COLUMNS = [
  "project",
  "group_id",
  "person_id",
  "first_seen",
  "last_seen",
  "version",
  "is_deleted",
];
const ROLLUP_COLUMNS = ["project", "day", "event", "count"];

const CHUNK = 1000;

/** The trait a merge tombstone carries: the person the deleted one was merged into. */
const MERGED_INTO = "$merged_into";

/**
 * Create a ClickHouse {@link EventStore}. Call `migrate()` once (idempotent) unless you created
 * the tables yourself from {@link clickhouseSchema}.
 *
 * @example
 * ```ts
 * import { createClickhouseEventStore } from "@xtandard/events/store/clickhouse";
 *
 * const store = createClickhouseEventStore({
 *   url: process.env.CLICKHOUSE_URL!,
 *   username: process.env.CLICKHOUSE_USER,
 *   password: process.env.CLICKHOUSE_PASSWORD,
 * });
 * await store.migrate();
 * ```
 */
export function createClickhouseEventStore(
  options: ClickhouseEventStoreOptions,
): ClickhouseEventStore {
  const http = createClickhouseHttp(options);
  const tables = clickhouseTableNames(options.tablePrefix);
  const capabilities: EventStoreCapabilities = {
    ...DEFAULT_CAPABILITIES,
    timeZones: true,
    ...REPORTS_0_2,
    ...options.capabilities,
  };
  const newId = options.generateId ?? newPersonId;
  const now = options.now ?? Date.now;
  const lock = keyedMutex();
  const T = {
    events: tableRef(tables.events),
    identities: tableRef(tables.identities),
    persons: tableRef(tables.persons),
    groups: tableRef(tables.groups),
    members: tableRef(tables.groupMembers),
    rollups: tableRef(tables.dailyRollups),
  };

  // Row versions: microseconds since the epoch, strictly increasing in this process.
  let lastVersion = 0;
  const version = (): number => (lastVersion = Math.max(lastVersion + 1, now() * 1000));

  const select = (sql: string, p: ChBinder): Promise<ChRow[]> => http.select(sql, p.params);

  /** The cohort-members condition on persons row `p` (ADR 0016), optionally in one group. */
  function membersWhere(
    project: string,
    f: NormalizedCohort,
    q: NormalizedCohortMembers,
    p: ChBinder,
  ): string {
    const inGroup =
      q.groupId === null
        ? ""
        : ` AND p.id IN (SELECT person_id FROM ${T.members} FINAL WHERE project = ${p.str(project)} AND group_id = ${p.str(q.groupId)})`;
    return `${cohortPredicate(src, project, f, q.asOf, p)}${inGroup}`;
  }

  const src: ChReportSource = {
    events: T.events,
    identities: (project, p) =>
      `SELECT distinct_id, person_id FROM ${T.identities} FINAL WHERE project = ${p.str(project)}`,
    persons: (project, p) =>
      `SELECT id, first_seen FROM ${T.persons} FINAL WHERE project = ${p.str(project)}`,
    personTraits: (project, p) =>
      `SELECT id, traits FROM ${T.persons} FINAL WHERE project = ${p.str(project)}`,
    binder: paramBinder,
    select: (sql, params) => http.select(sql, params),
  };

  // ── identity rows ────────────────────────────────────────────────────────────────────────

  async function identityRow(project: string, distinctId: string): Promise<ChRow | undefined> {
    const p = paramBinder();
    const [row] = await select(
      `SELECT person_id, created_at FROM ${T.identities} FINAL WHERE project = ${p.str(project)} AND distinct_id = ${p.str(distinctId)}`,
      p,
    );
    return row;
  }

  async function personRow(project: string, id: string): Promise<ChRow | undefined> {
    const p = paramBinder();
    const [row] = await select(
      `SELECT * FROM ${T.persons} FINAL WHERE project = ${p.str(project)} AND id = ${p.str(id)}`,
      p,
    );
    return row;
  }

  async function memberRows(project: string, personId: string): Promise<ChRow[]> {
    const p = paramBinder();
    return select(
      `SELECT group_id, first_seen, last_seen FROM ${T.members} FINAL WHERE project = ${p.str(project)} AND person_id = ${p.str(personId)}`,
      p,
    );
  }

  const putIdentity = (project: string, distinctId: string, personId: string, createdAt: number) =>
    http.insert(T.identities, IDENTITY_COLUMNS, [
      {
        project,
        distinct_id: distinctId,
        person_id: personId,
        created_at: createdAt,
        version: version(),
        is_deleted: 0,
      },
    ]);

  const putPerson = (
    project: string,
    r: {
      id: string;
      traits: JsonObject;
      identified: boolean;
      first: number;
      last: number;
      created: number;
    },
  ) =>
    http.insert(T.persons, PERSON_COLUMNS, [
      {
        project,
        id: r.id,
        traits: JSON.stringify(r.traits),
        identified: r.identified,
        first_seen: r.first,
        last_seen: r.last,
        created_at: r.created,
        version: version(),
        is_deleted: 0,
      },
    ]);

  /** Delete a person (a tombstone version); a merge leaves `$merged_into` for `reconcilePersons`. */
  const tombstonePerson = (project: string, id: string, mergedInto?: string) =>
    http.insert(T.persons, PERSON_COLUMNS, [
      {
        project,
        id,
        traits: mergedInto === undefined ? "{}" : JSON.stringify({ [MERGED_INTO]: mergedInto }),
        identified: false,
        first_seen: 0,
        last_seen: 0,
        created_at: 0,
        version: version(),
        is_deleted: 1,
      },
    ]);

  const putMembers = (
    project: string,
    rows: { group: string; person: string; first: number; last: number; deleted?: boolean }[],
  ) =>
    http.insert(
      T.members,
      MEMBER_COLUMNS,
      rows.map((m) => ({
        project,
        group_id: m.group,
        person_id: m.person,
        first_seen: m.first,
        last_seen: m.last,
        version: version(),
        is_deleted: m.deleted ? 1 : 0,
      })),
    );

  async function personsFrom(project: string, rows: ChRow[]): Promise<Person[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => String(r.id));
    const p = paramBinder();
    const [idRows, groupRows] = await Promise.all([
      select(
        `SELECT person_id, distinct_id FROM ${T.identities} FINAL WHERE project = ${p.str(project)} AND has(${p.strs(ids)}, person_id) ORDER BY created_at ASC, distinct_id ASC`,
        p,
      ),
      select(
        `SELECT person_id, group_id FROM ${T.members} FINAL WHERE project = ${p.str(project)} AND has(${p.strs(ids)}, person_id) ORDER BY last_seen DESC, group_id ASC`,
        p,
      ),
    ]);
    const by = (rs: ChRow[], key: string) => {
      const m = new Map<string, string[]>();
      for (const r of rs) {
        const k = String(r.person_id);
        const l = m.get(k);
        if (l) l.push(String(r[key]));
        else m.set(k, [String(r[key])]);
      }
      return m;
    };
    const dids = by(idRows, "distinct_id");
    const groups = by(groupRows, "group_id");
    return rows.map((r) => ({
      id: String(r.id),
      project,
      distinctIds: dids.get(String(r.id)) ?? [],
      traits: parse(r.traits),
      identified: truthy(r.identified),
      firstSeen: num(r.first_seen),
      lastSeen: num(r.last_seen),
      groups: groups.get(String(r.id)) ?? [],
    }));
  }

  const toGroup = (project: string, r: ChRow): Group => ({
    id: String(r.id),
    project,
    traits: parse(r.traits),
    firstSeen: num(r.first_seen),
    lastSeen: num(r.last_seen),
    memberCount: num(r.member_count ?? 0),
  });

  const groupSelect = (project: string, p: ChBinder) =>
    `SELECT g.id AS id, g.traits AS traits, g.first_seen AS first_seen, g.last_seen AS last_seen, coalesce(m.n, 0) AS member_count FROM ${T.groups} AS g FINAL LEFT JOIN (SELECT group_id, count() AS n FROM ${T.members} FINAL WHERE project = ${p.str(project)} GROUP BY group_id) AS m ON m.group_id = g.id WHERE g.project = ${p.str(project)}`;

  function keysetDesc(cursor: string | undefined, a: string, p: ChBinder): string {
    if (!cursor) return "(1 = 1)";
    const [n, id] = decodeCursor(cursor);
    return `(${a}.last_seen < ${p.int(n)} OR (${a}.last_seen = ${p.int(n)} AND ${a}.id < ${p.str(id)}))`;
  }

  function page(rows: ChRow[], limit: number): { rows: ChRow[]; next: string | null } {
    const kept = rows.slice(0, limit);
    const last = kept.at(-1);
    return {
      rows: kept,
      next:
        rows.length > limit && last ? encodeCursor([num(last.last_seen), String(last.id)]) : null,
    };
  }

  // ── rollups ──────────────────────────────────────────────────────────────────────────────

  async function trendsRollups(q: NormalizedTrends): Promise<TrendsLine[]> {
    const p = paramBinder();
    const rows = await select(
      `SELECT day, event, sum(count) AS n FROM ${T.rollups} WHERE project = ${p.str(q.project)} AND day >= ${p.int(q.from)} AND day < ${p.int(q.to)} GROUP BY day, event`,
      p,
    );
    // rollups are UTC days: only a UTC grid reaches here (canUseRollups)
    const { grid } = q;
    return q.series.map((s, index) => {
      const values = Array.from({ length: grid.count }, () => 0);
      let total = 0;
      for (const r of rows) {
        if (s.event !== ANY_EVENT && String(r.event) !== s.event) continue;
        const day = num(r.day);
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

  async function insertProject(project: string, events: StoredEvent[]): Promise<Set<string>> {
    const existing = new Set<string>();
    const ids = events.map((e) => e.messageId);
    for (let i = 0; i < ids.length; i += CHUNK) {
      const p = paramBinder();
      const rows = await select(
        `SELECT DISTINCT message_id FROM ${T.events} WHERE project = ${p.str(project)} AND has(${p.strs(ids.slice(i, i + CHUNK))}, message_id)`,
        p,
      );
      for (const r of rows) existing.add(String(r.message_id));
    }
    const fresh = events.filter((e) => !existing.has(e.messageId));
    await http.insert(T.events, EVENT_COLUMNS, fresh.map(eventRow));
    if (capabilities.rollups) {
      const counts = new Map<
        string,
        { project: string; day: number; event: string; count: number }
      >();
      for (const e of fresh) {
        if (e.bot || !ACTIVITY_TYPES.includes(e.type)) continue;
        const day = dayStart(e.timestamp);
        const k = `${day}\u0000${e.event}`;
        const c = counts.get(k);
        if (c) c.count++;
        else counts.set(k, { project, day, event: e.event, count: 1 });
      }
      await http.insert(T.rollups, ROLLUP_COLUMNS, [...counts.values()]);
    }
    return new Set(fresh.map((e) => e.messageId));
  }

  const store: ClickhouseEventStore = {
    capabilities,
    tables,
    http,

    async migrate() {
      for (const stmt of clickhouseSchema({ tablePrefix: options.tablePrefix })) {
        await http.command(stmt);
      }
    },

    async insertEvents(events) {
      // in-batch duplicates first, then one locked read-before-insert per project
      const seen = new Set<string>();
      const byProject = new Map<string, StoredEvent[]>();
      const dupInBatch = new Set<number>();
      events.forEach((e, i) => {
        const k = `${e.project}\u0000${e.messageId}`;
        if (seen.has(k)) return void dupInBatch.add(i);
        seen.add(k);
        const list = byProject.get(e.project);
        if (list) list.push(e);
        else byProject.set(e.project, [e]);
      });
      const inserted = new Set<string>();
      for (const [project, list] of byProject) {
        const keys = await lock(project, () => insertProject(project, list));
        for (const m of keys) inserted.add(`${project}\u0000${m}`);
      }
      const out = { inserted: [] as string[], duplicates: [] as string[] };
      events.forEach((e, i) => {
        if (!dupInBatch.has(i) && inserted.has(`${e.project}\u0000${e.messageId}`)) {
          out.inserted.push(e.messageId);
        } else out.duplicates.push(e.messageId);
      });
      return out;
    },

    async resolve(project, distinctIds) {
      const out = new Map<string, string>();
      const ids = [...new Set(distinctIds)];
      for (let i = 0; i < ids.length; i += CHUNK) {
        const p = paramBinder();
        const rows = await select(
          `SELECT distinct_id, person_id FROM ${T.identities} FINAL WHERE project = ${p.str(project)} AND has(${p.strs(ids.slice(i, i + CHUNK))}, distinct_id)`,
          p,
        );
        for (const r of rows) out.set(String(r.distinct_id), String(r.person_id));
      }
      return out;
    },

    ensurePerson(project, distinctId, seenAt) {
      return lock(project, async () => {
        const existing = await identityRow(project, distinctId);
        if (existing) return { personId: String(existing.person_id), created: false };
        const id = newId();
        const t = now();
        // person first: a reader never sees an identity pointing at a missing person
        await putPerson(project, {
          id,
          traits: {},
          identified: false,
          first: seenAt,
          last: seenAt,
          created: t,
        });
        await putIdentity(project, distinctId, id, t);
        // Another process may have claimed the id at the same time: the highest row version
        // wins. The loser hands its (still empty) person over; reconcilePersons() catches a
        // loser that read before the winner wrote.
        const winner = await identityRow(project, distinctId);
        if (winner && String(winner.person_id) !== id) {
          await tombstonePerson(project, id);
          return { personId: String(winner.person_id), created: false };
        }
        return { personId: id, created: true };
      });
    },

    linkIdentity(project, distinctId, personId) {
      return lock(project, async () => {
        const row = await identityRow(project, distinctId);
        const previous = row ? String(row.person_id) : null;
        if (previous === personId) return;
        await putIdentity(project, distinctId, personId, row ? num(row.created_at) : now());
        if (previous === null) return;
        // Re-pointing the last id of another person leaves it empty: delete it (and memberships).
        const p = paramBinder();
        const [left] = await select(
          `SELECT count() AS n FROM ${T.identities} FINAL WHERE project = ${p.str(project)} AND person_id = ${p.str(previous)}`,
          p,
        );
        if (num(left?.n ?? 0) > 0) return;
        const members = await memberRows(project, previous);
        await putMembers(
          project,
          members.map((m) => ({
            group: String(m.group_id),
            person: previous,
            first: 0,
            last: 0,
            deleted: true,
          })),
        );
        await tombstonePerson(project, previous);
      });
    },

    mergePersons(project, from, into) {
      if (from === into) return Promise.resolve();
      return lock(project, async () => {
        const p = paramBinder();
        const ids = await select(
          `SELECT distinct_id, created_at FROM ${T.identities} FINAL WHERE project = ${p.str(project)} AND person_id = ${p.str(from)}`,
          p,
        );
        const v = version();
        await http.insert(
          T.identities,
          IDENTITY_COLUMNS,
          ids.map((r) => ({
            project,
            distinct_id: String(r.distinct_id),
            person_id: into,
            created_at: num(r.created_at),
            version: v,
            is_deleted: 0,
          })),
        );
        const fromMembers = await memberRows(project, from);
        if (fromMembers.length > 0) {
          const intoMembers = new Map(
            (await memberRows(project, into)).map((m) => [String(m.group_id), m]),
          );
          await putMembers(project, [
            ...fromMembers.map((m) => {
              const t = intoMembers.get(String(m.group_id));
              return {
                group: String(m.group_id),
                person: into,
                first: t ? Math.min(num(t.first_seen), num(m.first_seen)) : num(m.first_seen),
                last: t ? Math.max(num(t.last_seen), num(m.last_seen)) : num(m.last_seen),
              };
            }),
            ...fromMembers.map((m) => ({
              group: String(m.group_id),
              person: from,
              first: 0,
              last: 0,
              deleted: true,
            })),
          ]);
        }
        const f = await personRow(project, from);
        if (!f) return;
        const t = await personRow(project, into);
        await putPerson(project, {
          id: into,
          traits: t ? { ...parse(f.traits), ...parse(t.traits) } : parse(f.traits),
          identified: truthy(t?.identified) || truthy(f.identified),
          first: t ? Math.min(num(t.first_seen), num(f.first_seen)) : num(f.first_seen),
          last: t ? Math.max(num(t.last_seen), num(f.last_seen)) : num(f.last_seen),
          created: t ? num(t.created_at) : num(f.created_at),
        });
        await tombstonePerson(project, from, into);
      });
    },

    updatePerson(project, personId, patch) {
      return lock(project, async () => {
        const row = await personRow(project, personId);
        if (!row) return;
        const traits = parse(row.traits);
        if (patch.setOnce) {
          for (const [k, v] of Object.entries(patch.setOnce)) if (!(k in traits)) traits[k] = v;
        }
        if (patch.set) Object.assign(traits, patch.set);
        const first = num(row.first_seen);
        const last = num(row.last_seen);
        await putPerson(project, {
          id: personId,
          traits,
          identified: patch.identified ?? truthy(row.identified),
          first: patch.seenAt === undefined ? first : Math.min(first, patch.seenAt),
          last: patch.seenAt === undefined ? last : Math.max(last, patch.seenAt),
          created: num(row.created_at),
        });
      });
    },

    async getPerson(project, personId) {
      const row = await personRow(project, personId);
      return row ? ((await personsFrom(project, [row]))[0] ?? null) : null;
    },

    async listPersons(q) {
      const limit = listLimit(q.limit);
      const p = paramBinder();
      const conds = [`p.project = ${p.str(q.project)}`];
      if (q.search) {
        const pattern = p.str(`%${escapeLike(q.search.toLowerCase())}%`);
        const like = (x: string) => `(lowerUTF8(${x}) LIKE ${pattern})`;
        conds.push(
          `(${like(jsonText("p.traits", ["email"], p))} OR ${like(jsonText("p.traits", ["name"], p))} OR p.id IN (SELECT person_id FROM ${T.identities} FINAL WHERE project = ${p.str(q.project)} AND ${like("distinct_id")}))`,
        );
      }
      if (q.groupId !== undefined) {
        conds.push(
          `p.id IN (SELECT person_id FROM ${T.members} FINAL WHERE project = ${p.str(q.project)} AND group_id = ${p.str(q.groupId)})`,
        );
      }
      conds.push(keysetDesc(q.cursor, "p", p));
      const rows = await select(
        `SELECT * FROM ${T.persons} AS p FINAL WHERE ${conds.join(" AND ")} ORDER BY p.last_seen DESC, p.id DESC LIMIT ${limit + 1}`,
        p,
      );
      const pg = page(rows, limit);
      return { items: await personsFrom(q.project, pg.rows), next: pg.next };
    },

    upsertGroup(project, groupId, patch) {
      return lock(project, async () => {
        const p = paramBinder();
        const [row] = await select(
          `SELECT traits, first_seen, last_seen FROM ${T.groups} FINAL WHERE project = ${p.str(project)} AND id = ${p.str(groupId)}`,
          p,
        );
        const t = patch.seenAt ?? now();
        const first = row ? num(row.first_seen) : t;
        const last = row ? num(row.last_seen) : t;
        await http.insert(T.groups, GROUP_COLUMNS, [
          {
            project,
            id: groupId,
            traits: JSON.stringify({ ...(row ? parse(row.traits) : {}), ...patch.set }),
            first_seen: row && patch.seenAt !== undefined ? Math.min(first, patch.seenAt) : first,
            last_seen: row && patch.seenAt !== undefined ? Math.max(last, patch.seenAt) : last,
            version: version(),
            is_deleted: 0,
          },
        ]);
      });
    },

    addGroupMember(project, groupId, personId, seenAt) {
      return lock(project, async () => {
        const p = paramBinder();
        const [group] = await select(
          `SELECT id FROM ${T.groups} FINAL WHERE project = ${p.str(project)} AND id = ${p.str(groupId)}`,
          p,
        );
        if (!group) {
          await http.insert(T.groups, GROUP_COLUMNS, [
            {
              project,
              id: groupId,
              traits: "{}",
              first_seen: seenAt,
              last_seen: seenAt,
              version: version(),
              is_deleted: 0,
            },
          ]);
        }
        const q = paramBinder();
        const [m] = await select(
          `SELECT first_seen, last_seen FROM ${T.members} FINAL WHERE project = ${q.str(project)} AND group_id = ${q.str(groupId)} AND person_id = ${q.str(personId)}`,
          q,
        );
        await putMembers(project, [
          {
            group: groupId,
            person: personId,
            first: m ? Math.min(num(m.first_seen), seenAt) : seenAt,
            last: m ? Math.max(num(m.last_seen), seenAt) : seenAt,
          },
        ]);
      });
    },

    async currentGroup(project, personId) {
      const p = paramBinder();
      const [row] = await select(
        `SELECT group_id FROM ${T.members} FINAL WHERE project = ${p.str(project)} AND person_id = ${p.str(personId)} ORDER BY last_seen DESC, group_id ASC LIMIT 1`,
        p,
      );
      return row ? String(row.group_id) : null;
    },

    async getGroup(project, groupId) {
      const p = paramBinder();
      const [row] = await select(`${groupSelect(project, p)} AND g.id = ${p.str(groupId)}`, p);
      return row ? toGroup(project, row) : null;
    },

    async listGroups(q) {
      const limit = listLimit(q.limit);
      const p = paramBinder();
      const conds: string[] = [];
      if (q.search) {
        const pattern = p.str(`%${escapeLike(q.search.toLowerCase())}%`);
        conds.push(
          `(lowerUTF8(g.id) LIKE ${pattern} OR lowerUTF8(${jsonText("g.traits", ["name"], p)}) LIKE ${pattern})`,
        );
      }
      conds.push(keysetDesc(q.cursor, "g", p));
      const rows = await select(
        `${groupSelect(q.project, p)} AND ${conds.join(" AND ")} ORDER BY g.last_seen DESC, g.id DESC LIMIT ${limit + 1}`,
        p,
      );
      const pg = page(rows, limit);
      return { items: pg.rows.map((r) => toGroup(q.project, r)), next: pg.next };
    },

    async events(query): Promise<Page<StoredEvent>> {
      const q = normalizeEventList(query);
      const p = paramBinder();
      const base = `FROM ${T.events} AS e WHERE ${eventListWhere(src, q, p)}`;
      if (q.after !== null) {
        if (q.after === "now") {
          const [last] = await select(
            `SELECT e.received_at AS received_at, e.id AS id ${base} ORDER BY e.received_at DESC, e.id DESC LIMIT 1`,
            p,
          );
          return {
            items: [],
            next: encodeCursor(last ? [num(last.received_at), String(last.id)] : [0, ""]),
          };
        }
        const [r, id] = q.after;
        const rows = await select(
          `SELECT ${EVENT_SELECT} ${base} AND (e.received_at > ${p.int(r)} OR (e.received_at = ${p.int(r)} AND e.id > ${p.str(id)})) ORDER BY e.received_at ASC, e.id ASC LIMIT ${q.limit}`,
          p,
        );
        const items = rows.map(toStoredEvent);
        const last = items.at(-1);
        return { items, next: encodeCursor(last ? [last.receivedAt, last.id] : q.after) };
      }
      const seek = q.cursor
        ? ` AND (e.timestamp < ${p.int(q.cursor[0])} OR (e.timestamp = ${p.int(q.cursor[0])} AND e.id < ${p.str(q.cursor[1])}))`
        : "";
      const rows = await select(
        `SELECT ${EVENT_SELECT} ${base}${seek} ORDER BY e.timestamp DESC, e.id DESC LIMIT ${q.limit + 1}`,
        p,
      );
      const items = rows.slice(0, q.limit).map(toStoredEvent);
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
      return { lines: await chTrends(src, q) };
    },

    funnel: (query) => chFunnel(src, validateFunnel(query, capabilities)),

    retention: (query) => chRetention(src, validateRetention(query, capabilities)),

    paths: (query) => chPaths(src, validatePaths(query, capabilities)),

    async cohortMembers(project, filter, options) {
      const f = normalizeCohortFilter(filter, capabilities.maxRangeDays);
      const q = normalizeCohortMembers(options, now());
      const p = paramBinder();
      const after = q.after === null ? "" : ` AND p.id > ${p.str(q.after)}`;
      const rows = await select(
        `SELECT p.id AS id FROM (${src.personTraits!(project, p)}) AS p WHERE ${membersWhere(project, f, q, p)}${after} ORDER BY p.id ASC LIMIT ${p.int(q.limit + 1)}`,
        p,
      );
      const items = rows.slice(0, q.limit).map((r) => String(r.id));
      return { items, next: rows.length > q.limit ? memberCursor(items.at(-1)!) : null };
    },

    async cohortCount(project, filter, options) {
      const f = normalizeCohortFilter(filter, capabilities.maxRangeDays);
      const q = normalizeCohortMembers(options, now());
      const p = paramBinder();
      const [row] = await select(
        `SELECT count() AS n FROM (${src.personTraits!(project, p)}) AS p WHERE ${membersWhere(project, f, q, p)}`,
        p,
      );
      return num(row?.n ?? 0);
    },

    async eventNames(project) {
      const out: EventNameStat[] = [];
      if (capabilities.rollups) {
        const p = paramBinder();
        const rows = await select(
          `SELECT event, sum(c) AS n, max(day) AS last_day FROM (SELECT event, day, sum(count) AS c FROM ${T.rollups} WHERE project = ${p.str(project)} GROUP BY event, day HAVING c > 0) GROUP BY event`,
          p,
        );
        for (const r of rows) {
          const event = String(r.event);
          out.push({
            event,
            type: activityTypeOf(event),
            count: num(r.n),
            lastSeen: num(r.last_day),
          });
        }
      }
      // The bounded scan: the window up to the latest non-bot event.
      const p = paramBinder();
      const [latest] = await select(
        `SELECT count() AS c, max(e.timestamp) AS mx FROM ${T.events} AS e WHERE e.project = ${p.str(project)} AND ${NOT_BOT}`,
        p,
      );
      if (latest && num(latest.c) > 0) {
        const q = paramBinder();
        const names = capabilities.rollups
          ? ` AND has(${q.strs(NON_ACTIVITY_EVENTS)}, e.event)`
          : "";
        const rows = await select(
          `SELECT e.event AS event, e.type AS type, count() AS n, max(e.timestamp) AS last_seen FROM ${T.events} AS e WHERE e.project = ${q.str(project)}${names} AND e.timestamp >= ${q.int(num(latest.mx) - EVENT_NAME_WINDOW_MS)} AND ${NOT_BOT} GROUP BY e.event, e.type`,
          q,
        );
        for (const r of rows) {
          out.push({
            event: String(r.event),
            type: r.type as EventType,
            count: num(r.n),
            lastSeen: num(r.last_seen),
          });
        }
      }
      return out.sort(compareEventNames);
    },

    async propertyKeys(project, event, groupId) {
      const p = paramBinder();
      const conds = [`e.project = ${p.str(project)}`, NOT_BOT];
      if (event !== undefined) conds.push(`e.event = ${p.str(event)}`);
      if (groupId !== undefined) conds.push(`e.group_id = ${p.str(groupId)}`);
      const rows = await select(
        `SELECT DISTINCT arrayJoin(JSONExtractKeys(s.properties)) AS key FROM (SELECT e.properties AS properties FROM ${T.events} AS e WHERE ${conds.join(" AND ")} ORDER BY e.timestamp DESC, e.id DESC LIMIT ${PROPERTY_KEY_SAMPLE}) AS s`,
        p,
      );
      return rows.map((r) => String(r.key)).sort(cmpStr);
    },

    deletePerson(project, personId) {
      return lock(project, async () => {
        const p = paramBinder();
        const idRows = await select(
          `SELECT distinct_id FROM ${T.identities} FINAL WHERE project = ${p.str(project)} AND person_id = ${p.str(personId)}`,
          p,
        );
        const ids = idRows.map((r) => String(r.distinct_id));
        let events = 0;
        if (ids.length > 0) {
          const q = paramBinder();
          const inIds = `e.project = ${q.str(project)} AND has(${q.strs(ids)}, e.distinct_id)`;
          const [count] = await select(
            `SELECT count() AS n FROM ${T.events} AS e WHERE ${inIds}`,
            q,
          );
          events = num(count?.n ?? 0);
          if (capabilities.rollups && events > 0) {
            const rows = await select(
              `SELECT ${bucketExpr("e.timestamp", "day")} AS day, e.event AS event, count() AS n FROM ${T.events} AS e WHERE ${inIds} AND ${NOT_BOT} AND has(${q.strs(ACTIVITY_TYPES)}, e.type) GROUP BY day, event`,
              q,
            );
            await http.insert(
              T.rollups,
              ROLLUP_COLUMNS,
              rows.map((r) => ({
                project,
                day: num(r.day),
                event: String(r.event),
                count: -num(r.n),
              })),
            );
          }
          if (events > 0) {
            const d = paramBinder();
            await http.command(
              `DELETE FROM ${T.events} WHERE project = ${d.str(project)} AND has(${d.strs(ids)}, distinct_id)`,
              d.params,
            );
          }
        }
        // Every version of every row: GDPR erase, not a tombstone.
        const d = paramBinder();
        const proj = d.str(project);
        const person = d.str(personId);
        await http.command(
          `DELETE FROM ${T.identities} WHERE project = ${proj} AND (person_id = ${person} OR has(${d.strs(ids)}, distinct_id))`,
          d.params,
        );
        await http.command(
          `DELETE FROM ${T.members} WHERE project = ${proj} AND person_id = ${person}`,
          d.params,
        );
        await http.command(
          `DELETE FROM ${T.persons} WHERE project = ${proj} AND id = ${person}`,
          d.params,
        );
        return { events, identities: ids.length };
      });
    },

    exportEvents(query) {
      const q = normalizeExport(query);
      return (async function* () {
        let after: [number, string] | null = null;
        for (;;) {
          const p = paramBinder();
          const seek = after
            ? ` AND (e.timestamp > ${p.int(after[0])} OR (e.timestamp = ${p.int(after[0])} AND e.id > ${p.str(after[1])}))`
            : "";
          const rows = await select(
            `SELECT ${EVENT_SELECT} FROM ${T.events} AS e WHERE ${eventListWhere(src, q, p)}${seek} ORDER BY e.timestamp ASC, e.id ASC LIMIT 500`,
            p,
          );
          for (const r of rows) yield toStoredEvent(r);
          if (rows.length < 500) return;
          const last = toStoredEvent(rows.at(-1)!);
          after = [last.timestamp, last.id];
        }
      })();
    },

    deleteProject(project) {
      return lock(project, async () => {
        for (const t of Object.values(T)) {
          const p = paramBinder();
          await http.command(`DELETE FROM ${t} WHERE project = ${p.str(project)}`, p.params);
        }
      });
    },

    reconcilePersons(project, opts = {}) {
      const graceMs = opts.graceMs ?? 60_000;
      return lock(project, async () => {
        // 1. Identities whose person is missing: a link raced a merge (follow the merge
        //    tombstones to the live person) or an erase / a creation race (re-create the person).
        const p = paramBinder();
        const dangling = await select(
          `SELECT distinct_id, person_id, created_at FROM ${T.identities} FINAL WHERE project = ${p.str(project)} AND person_id NOT IN (SELECT id FROM ${T.persons} FINAL WHERE project = ${p.str(project)})`,
          p,
        );
        const byPerson = new Map<string, ChRow[]>();
        for (const r of dangling) {
          const k = String(r.person_id);
          const l = byPerson.get(k);
          if (l) l.push(r);
          else byPerson.set(k, [r]);
        }
        for (const [missing, rows] of byPerson) {
          let target: string | null = null;
          let at = missing;
          for (let hop = 0; hop < 16; hop++) {
            const q = paramBinder();
            const [stone] = await select(
              `SELECT count() AS n, argMax(traits, version) AS traits, argMax(is_deleted, version) AS deleted FROM ${T.persons} WHERE project = ${q.str(project)} AND id = ${q.str(at)}`,
              q,
            );
            if (!stone || num(stone.n ?? 0) === 0) break;
            if (num(stone.deleted ?? 1) === 0 && at !== missing) {
              target = at;
              break;
            }
            const next = parse(stone.traits)[MERGED_INTO];
            if (typeof next !== "string" || next === at) break;
            at = next;
          }
          if (target !== null) {
            const v = version();
            await http.insert(
              T.identities,
              IDENTITY_COLUMNS,
              rows.map((r) => ({
                project,
                distinct_id: String(r.distinct_id),
                person_id: target,
                created_at: num(r.created_at),
                version: v,
                is_deleted: 0,
              })),
            );
            continue;
          }
          const q = paramBinder();
          const [range] = await select(
            `SELECT count() AS n, min(timestamp) AS first, max(timestamp) AS last FROM ${T.events} WHERE project = ${q.str(project)} AND has(${q.strs(rows.map((r) => String(r.distinct_id)))}, distinct_id)`,
            q,
          );
          const t = now();
          const seen = range && num(range.n ?? 0) > 0;
          await putPerson(project, {
            id: missing,
            traits: {},
            identified: false,
            first: seen ? num(range.first) : t,
            last: seen ? num(range.last) : t,
            created: t,
          });
        }

        // 2. Persons no identity maps to (lost a creation race, emptied by a racing re-point).
        const e = paramBinder();
        const empty = await select(
          `SELECT id FROM ${T.persons} FINAL WHERE project = ${e.str(project)} AND created_at <= ${e.int(now() - graceMs)} AND id NOT IN (SELECT person_id FROM ${T.identities} FINAL WHERE project = ${e.str(project)})`,
          e,
        );
        for (const r of empty) {
          const id = String(r.id);
          const members = await memberRows(project, id);
          if (members.length > 0) {
            await putMembers(
              project,
              members.map((m) => ({
                group: String(m.group_id),
                person: id,
                first: 0,
                last: 0,
                deleted: true,
              })),
            );
          }
          await tombstonePerson(project, id);
        }

        // 3. Non-bot events whose distinct id maps to no person: counted only.
        const u = paramBinder();
        const [unresolved] = await select(
          `SELECT count() AS n FROM ${T.events} AS e WHERE e.project = ${u.str(project)} AND ${NOT_BOT} AND e.distinct_id NOT IN (SELECT distinct_id FROM ${T.identities} FINAL WHERE project = ${u.str(project)})`,
          u,
        );
        return {
          emptyPersons: empty.length,
          danglingIdentities: dangling.length,
          unresolvedEvents: num(unresolved?.n ?? 0),
        };
      });
    },

    ...(capabilities.rollups
      ? {
          rebuildRollups(project: string) {
            return lock(project, async () => {
              const p = paramBinder();
              const current = await select(
                `SELECT day, event, sum(count) AS n FROM ${T.rollups} WHERE project = ${p.str(project)} GROUP BY day, event`,
                p,
              );
              const q = paramBinder();
              const fresh = await select(
                `SELECT ${bucketExpr("e.timestamp", "day")} AS day, e.event AS event, count() AS n FROM ${T.events} AS e WHERE e.project = ${q.str(project)} AND ${NOT_BOT} AND has(${q.strs(ACTIVITY_TYPES)}, e.type) GROUP BY day, event`,
                q,
              );
              const row = (r: ChRow) => ({
                day: num(r.day),
                event: String(r.event),
                count: num(r.n),
              });
              const fixes = diffRollups(current.map(row), fresh.map(row));
              // SummingMergeTree: a correction row adds the difference (zero sums disappear).
              if (fixes.length > 0) {
                await http.insert(
                  T.rollups,
                  ROLLUP_COLUMNS,
                  fixes.map((f) => ({ project, day: f.day, event: f.event, count: f.delta })),
                );
              }
              return { rows: fresh.length, fixed: fixes.length };
            });
          },
        }
      : {}),
  };
  return store;
}

/**
 * The SQL event store shared by `store/postgres` and `store/sqlite`: one implementation over an
 * {@link Executor} and a {@link Dialect}. Reports are bounded SQL (CTE chains + window
 * functions) that reproduce `src/reports/reference.ts`; the conformance suite checks it.
 *
 * @module
 */

import { escapeLike } from "@xtandard/lib/filters";
import { sql, type SQL } from "drizzle-orm";
import { ACTIVITY_TYPES, type EventType, type JsonObject, type StoredEvent } from "../../schema.ts";
import { decodeCursor, encodeCursor } from "../../reports/cursor.ts";
import type { CompiledFilter } from "../../reports/fields.ts";
import { listLimit, normalizeEventList, normalizeExport } from "../../reports/list.ts";
import {
  buildPaths,
  byFirstCountThenValue,
  funnelSteps,
  type RawPathLink,
} from "../../reports/reference.ts";
import {
  memberCursor,
  normalizeCohortFilter,
  normalizeCohortMembers,
  type CohortScope,
  type NormalizedCohort,
  type NormalizedCohortMembers,
} from "../../reports/cohorts.ts";
import { bucketMs, dayStart, weekStart } from "../../reports/time.ts";
import {
  ANY_EVENT,
  validateFunnel,
  validatePaths,
  validateRetention,
  validateTrends,
  type NormalizedPaths,
  type NormalizedSeries,
  type NormalizedTrends,
} from "../../reports/validate.ts";
import {
  DEFAULT_CAPABILITIES,
  OTHER_VALUE,
  type EventStore,
  type EventNameStat,
  type EventStoreCapabilities,
  type FunnelLine,
  type Group,
  type Page,
  type PathsResult,
  type Person,
  type TrendsLine,
} from "../contract.ts";
import {
  activityTypeOf,
  canUseRollups,
  compareEventNames,
  EVENT_NAME_WINDOW_MS,
  newPersonId,
  NON_ACTIVITY_EVENTS,
  PROPERTY_KEY_SAMPLE,
  REPORTS_0_2,
} from "../shared.ts";
import {
  cohortEventCond,
  cohortPredicate,
  pathsSql,
  unorderedFunnelSql,
  type SqlReportContext,
} from "./reports2.ts";
import {
  breakdownExpr,
  bucketExpr,
  bucketKeyExpr,
  castText,
  excluded,
  filterExpr,
  idiv,
  matchExpr,
  materialized,
  numberExpr,
  onConflict,
  PERSON_EXPR,
  type Dialect,
} from "./dialect.ts";
import type { Executor } from "./exec.ts";
import { ddl, type TableNames } from "./schema.ts";

/** Options for {@link createSqlEventStore}. */
export interface SqlEventStoreOptions {
  exec: Executor;
  dialect: Dialect;
  tables: TableNames;
  capabilities?: Partial<EventStoreCapabilities>;
  /** New person ids. Default: `prs_` + ULID. */
  generateId?: () => string;
  /** Clock for identity `created_at`. Default `Date.now`. */
  now?: () => number;
  /** The statements `migrate()` runs. Default: `ddl(dialect.engine, tables)`. */
  ddl?: readonly string[];
  /**
   * Keep the `(project, message_id)` idempotency keys in this table (`PRIMARY KEY (project,
   * message_id)`) instead of a unique index on the events table — for layouts whose events table
   * can't carry one (TimescaleDB hypertables). Needs `RETURNING`.
   */
  messageKeysTable?: string;
  /**
   * Take the project's cross-process write lock inside the transaction `exec` runs (held until
   * it ends): enables `withProjectLock()` and `capabilities.identityLocks` (ADR 0015).
   */
  projectLock?: (exec: Executor, project: string) => Promise<void>;
}

type Row = Record<string, unknown>;

const num = (v: unknown): number => (typeof v === "number" ? v : Number(v));
const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : num(v));
const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const parseJson = (v: unknown): JsonObject | null =>
  v === null || v === undefined
    ? null
    : typeof v === "string"
      ? (JSON.parse(v) as JsonObject)
      : (v as JsonObject);
const truthy = (v: unknown): boolean => v === true || v === 1 || v === "1" || v === "t";
const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const EVENT_COLUMNS = sql.raw(
  "e.id, e.project, e.message_id, e.type, e.event, e.distinct_id, e.user_id, e.anonymous_id, e.group_id, e.timestamp, e.received_at, e.sent_at, e.properties, e.traits, e.context, e.ip, e.country, e.region, e.city, e.bot",
);

const toEvent = (r: Row): StoredEvent => ({
  id: String(r.id),
  project: String(r.project),
  messageId: String(r.message_id),
  type: r.type as EventType,
  event: String(r.event),
  distinctId: String(r.distinct_id),
  userId: str(r.user_id),
  anonymousId: str(r.anonymous_id),
  groupId: str(r.group_id),
  timestamp: num(r.timestamp),
  receivedAt: num(r.received_at),
  sentAt: numOrNull(r.sent_at),
  properties: parseJson(r.properties) ?? {},
  traits: parseJson(r.traits),
  context: parseJson(r.context) ?? {},
  ip: str(r.ip),
  country: str(r.country),
  region: str(r.region),
  city: str(r.city),
  bot: truthy(r.bot),
});

const ACTIVITY_SQL = sql.raw(`(${ACTIVITY_TYPES.map((t) => `'${t}'`).join(", ")})`);
const BOOKKEEPING_SQL = sql.raw(`(${NON_ACTIVITY_EVENTS.map((e) => `'${e}'`).join(", ")})`);

const list = (values: readonly unknown[]): SQL =>
  sql.join(
    values.map((v) => sql`${v}`),
    sql`, `,
  );

/** Create the shared SQL {@link EventStore}. */
export function createSqlEventStore(options: SqlEventStoreOptions): EventStore {
  const { exec, dialect: d, tables, projectLock } = options;
  const capabilities: EventStoreCapabilities = {
    ...DEFAULT_CAPABILITIES,
    timeZones: true,
    ...REPORTS_0_2,
    identityLocks: projectLock !== undefined,
    transactions: projectLock !== undefined,
    ...options.capabilities,
  };
  const newId = options.generateId ?? newPersonId;
  const now = options.now ?? Date.now;
  const T = {
    events: sql.raw(tables.events),
    identities: sql.raw(tables.identities),
    persons: sql.raw(tables.persons),
    groups: sql.raw(tables.groups),
    members: sql.raw(tables.groupMembers),
    rollups: sql.raw(tables.dailyRollups),
    ...(options.messageKeysTable ? { messageKeys: sql.raw(options.messageKeysTable) } : {}),
  };
  // SQLite caps bound parameters per statement (999 on old builds): 40 rows × 20 columns.
  const chunkRows = d.engine === "sqlite" ? 40 : 500;
  const mat = materialized(d);
  const notBot = d.notBot("e");
  const identityJoin = sql`LEFT JOIN ${T.identities} i ON i.project = e.project AND i.distinct_id = e.distinct_id`;
  const rc: SqlReportContext = { d, T, mat, notBot, identityJoin };
  /** The cohort restriction of a report on events row `e` (`TRUE` without one). */
  const inCohort = (project: string, scope: CohortScope | null): SQL =>
    cohortEventCond(rc, project, scope);

  // ── persons / groups helpers ──────────────────────────────────────────────────────────────

  async function personsFrom(ex: Executor, project: string, rows: Row[]): Promise<Person[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => String(r.id));
    const idRows = await ex.all(
      sql`SELECT person_id, distinct_id FROM ${T.identities} WHERE project = ${project} AND person_id IN (${list(ids)}) ORDER BY created_at ASC, distinct_id ASC`,
    );
    const groupRows = await ex.all(
      sql`SELECT person_id, group_id FROM ${T.members} WHERE project = ${project} AND person_id IN (${list(ids)}) ORDER BY last_seen DESC, group_id ASC`,
    );
    const by = (rs: Row[], key: string) => {
      const m = new Map<string, string[]>();
      for (const r of rs) {
        const k = String(r.person_id);
        const v = String(r[key]);
        const l = m.get(k);
        if (l) l.push(v);
        else m.set(k, [v]);
      }
      return m;
    };
    const dids = by(idRows, "distinct_id");
    const groups = by(groupRows, "group_id");
    return rows.map((r) => ({
      id: String(r.id),
      project,
      distinctIds: dids.get(String(r.id)) ?? [],
      traits: parseJson(r.traits) ?? {},
      identified: truthy(r.identified),
      firstSeen: num(r.first_seen),
      lastSeen: num(r.last_seen),
      groups: groups.get(String(r.id)) ?? [],
    }));
  }

  const toGroup = (project: string, r: Row): Group => ({
    id: String(r.id),
    project,
    traits: parseJson(r.traits) ?? {},
    firstSeen: num(r.first_seen),
    lastSeen: num(r.last_seen),
    memberCount: num(r.member_count ?? 0),
  });

  const groupSelect = sql`SELECT g.id, g.traits, g.first_seen, g.last_seen, (SELECT COUNT(*) FROM ${T.members} m WHERE m.project = g.project AND m.group_id = g.id) AS member_count FROM ${T.groups} g`;

  function keysetDesc(cursor: string | undefined, a: string): SQL {
    if (!cursor) return sql`(1 = 1)`;
    const [n, id] = decodeCursor(cursor);
    return sql`(${sql.raw(`${a}.last_seen`)} < ${n} OR (${sql.raw(`${a}.last_seen`)} = ${n} AND ${sql.raw(`${a}.id`)} < ${id}))`;
  }

  function pageOf<T>(
    rows: Row[],
    limit: number,
    map: (r: Row) => T,
  ): { rows: Row[]; next: string | null } {
    const more = rows.length > limit;
    const kept = rows.slice(0, limit);
    const last = kept.at(-1);
    void map;
    return {
      rows: kept,
      next: more && last ? encodeCursor([num(last.last_seen), String(last.id)]) : null,
    };
  }

  // ── trends ───────────────────────────────────────────────────────────────────────────────

  function seriesSource(q: NormalizedTrends, s: NormalizedSeries, withBreakdown: boolean): SQL {
    const needPerson = s.math === "uniques" && s.unit === "person";
    const value =
      s.math === "total"
        ? sql`1`
        : s.math === "sum"
          ? numberExpr(d, s.property!)
          : s.unit === "group"
            ? sql`e.group_id`
            : PERSON_EXPR;
    const bv =
      withBreakdown && q.breakdown ? sql`, ${breakdownExpr(d, q.breakdown.field)} AS bv` : sql``;
    return sql`SELECT ${bucketKeyExpr(sql`e.timestamp`, q.grid, d)} AS b${bv}, ${value} AS v FROM ${T.events} e ${needPerson ? identityJoin : sql``} WHERE e.project = ${q.project} AND ${notBot} AND e.timestamp >= ${q.from} AND e.timestamp < ${q.to} AND ${matchExpr(s.event)} AND ${filterExpr(d, s.where)} AND ${inCohort(q.project, q.cohort)}`;
  }

  const aggOf = (s: NormalizedSeries): SQL =>
    s.math === "total"
      ? sql`COUNT(*)`
      : s.math === "sum"
        ? sql`SUM(x.v)`
        : sql`COUNT(DISTINCT x.v)`;

  async function aggregate(
    q: NormalizedTrends,
    s: NormalizedSeries,
    by: { bucket: boolean; bv: boolean },
    bvCond: SQL = sql`(1 = 1)`,
  ): Promise<Row[]> {
    const cols: SQL[] = [];
    if (by.bucket) cols.push(sql`x.b`);
    if (by.bv) cols.push(sql`x.bv`);
    const select = cols.length ? sql`${sql.join(cols, sql`, `)}, ` : sql``;
    const group = cols.length ? sql` GROUP BY ${sql.join(cols, sql`, `)}` : sql``;
    return exec.all(
      sql`SELECT ${select}${aggOf(s)} AS n FROM (${seriesSource(q, s, q.breakdown !== null)}) x WHERE ${bvCond}${group}`,
    );
  }

  function lineFrom(
    q: NormalizedTrends,
    index: number,
    bucketRows: Row[],
    total: number,
    breakdown?: string,
  ): TrendsLine {
    const { grid } = q;
    const values = Array.from({ length: grid.count }, () => 0);
    for (const r of bucketRows) {
      const i = grid.indexOfKey(num(r.b));
      if (i >= 0 && i < grid.count) values[i] = num(r.n ?? 0);
    }
    return {
      series: index,
      label: q.series[index]!.label,
      ...(breakdown === undefined ? {} : { breakdown }),
      buckets: values.map((value, i) => ({ at: grid.labels[i]!, value })),
      total,
    };
  }

  async function trendsSql(q: NormalizedTrends): Promise<TrendsLine[]> {
    const lines: TrendsLine[] = [];
    for (const [index, s] of q.series.entries()) {
      if (!q.breakdown) {
        const buckets = await aggregate(q, s, { bucket: true, bv: false });
        const [total] = await aggregate(q, s, { bucket: false, bv: false });
        lines.push(lineFrom(q, index, buckets, num(total?.n ?? 0)));
        continue;
      }
      const totals = (await aggregate(q, s, { bucket: false, bv: true }))
        .map((r) => ({ bv: String(r.bv), n: num(r.n ?? 0) }))
        .sort((a, b) => b.n - a.n || cmpStr(a.bv, b.bv));
      if (totals.length === 0) continue;
      const top = totals.slice(0, q.breakdown.limit);
      const topValues = top.map((t) => t.bv);
      const bucketRows = await aggregate(
        q,
        s,
        { bucket: true, bv: true },
        sql`x.bv IN (${list(topValues)})`,
      );
      const seriesLines = top.map((t) =>
        lineFrom(
          q,
          index,
          bucketRows.filter((r) => String(r.bv) === t.bv),
          t.n,
          t.bv,
        ),
      );
      if (totals.length > top.length) {
        const notTop = sql`x.bv NOT IN (${list(topValues)})`;
        const otherBuckets = await aggregate(q, s, { bucket: true, bv: false }, notTop);
        const [otherTotal] = await aggregate(q, s, { bucket: false, bv: false }, notTop);
        seriesLines.push(lineFrom(q, index, otherBuckets, num(otherTotal?.n ?? 0), OTHER_VALUE));
      }
      seriesLines.sort((a, b) => b.total - a.total || cmpStr(a.breakdown ?? "", b.breakdown ?? ""));
      lines.push(...seriesLines);
    }
    return lines;
  }

  async function trendsRollups(q: NormalizedTrends): Promise<TrendsLine[]> {
    const rows = await exec.all(
      sql`SELECT day, event, SUM(count) AS n FROM ${T.rollups} WHERE project = ${q.project} AND day >= ${q.from} AND day < ${q.to} GROUP BY day, event`,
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

  // ── event-list conditions ────────────────────────────────────────────────────────────────

  function personIdsSub(project: string, personId: string): SQL {
    return sql`(SELECT distinct_id FROM ${T.identities} WHERE project = ${project} AND person_id = ${personId})`;
  }

  function stepSource(
    project: string,
    unit: "person" | "group",
    event: string,
    where: CompiledFilter | null,
    range: SQL,
    extra: SQL,
  ): SQL {
    const u = unit === "group" ? sql`e.group_id` : PERSON_EXPR;
    const unitCond = unit === "group" ? sql` AND e.group_id IS NOT NULL` : sql``;
    return sql`SELECT ${u} AS u, e.timestamp AS t${extra} FROM ${T.events} e ${unit === "person" ? identityJoin : sql``} WHERE e.project = ${project} AND ${notBot} AND ${matchExpr(event)} AND ${filterExpr(d, where)} AND ${range}${unitCond}`;
  }

  const rowValues = (e: StoredEvent): SQL =>
    sql`(${e.id}, ${e.project}, ${e.messageId}, ${e.type}, ${e.event}, ${e.distinctId}, ${e.userId}, ${e.anonymousId}, ${e.groupId}, ${e.timestamp}, ${e.receivedAt}, ${e.sentAt}, ${d.json(e.properties ?? {})}, ${e.traits === null || e.traits === undefined ? null : d.json(e.traits)}, ${d.json(e.context ?? {})}, ${e.ip}, ${e.country}, ${e.region}, ${e.city}, ${d.bool(e.bot === true)})`;

  // ── ADR 0016 helpers ─────────────────────────────────────────────────────────────────────

  function membersConds(project: string, f: NormalizedCohort, q: NormalizedCohortMembers): SQL[] {
    const conds = [sql`p.project = ${project}`, cohortPredicate(rc, project, f, q.asOf)];
    if (q.groupId !== null) {
      conds.push(
        sql`p.id IN (SELECT gm.person_id FROM ${T.members} gm WHERE gm.project = ${project} AND gm.group_id = ${q.groupId})`,
      );
    }
    return conds;
  }

  function pathsFromRows(q: NormalizedPaths, rows: Row[]): PathsResult {
    const step0 = new Map<string, number>();
    const links: RawPathLink[] = [];
    for (const r of rows) {
      if (num(r.kind) === 0) step0.set(String(r.a), num(r.n));
      else {
        links.push({
          step: num(r.step),
          from: String(r.a),
          to: String(r.b),
          count: num(r.n),
          sumMs: num(r.s ?? 0),
        });
      }
    }
    return buildPaths(q, step0, links);
  }

  const store: EventStore = {
    capabilities,

    async migrate() {
      for (const stmt of options.ddl ?? ddl(d.engine, tables)) await exec.all(sql.raw(stmt));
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
      const insertedKeys = await exec.tx(async (ex) => {
        const keys = new Set<string>();
        for (let i = 0; i < fresh.length; i += chunkRows) {
          const chunk = fresh.slice(i, i + chunkRows);
          const values = sql.join(
            chunk.map((e) => rowValues(e)),
            sql`, `,
          );
          const columns = sql`INSERT INTO ${T.events} (id, project, message_id, type, event, distinct_id, user_id, anonymous_id, group_id, timestamp, received_at, sent_at, properties, traits, context, ip, country, region, city, bot) VALUES`;
          const insert = sql`${columns} ${values} ${onConflict(d, "project, message_id", null)}`;
          let rows: Row[];
          if (T.messageKeys) {
            // Claim the keys first; only the claimed events are inserted (same transaction).
            rows = await ex.all(
              sql`INSERT INTO ${T.messageKeys} (project, message_id) VALUES ${sql.join(
                chunk.map((e) => sql`(${e.project}, ${e.messageId})`),
                sql`, `,
              )} ${onConflict(d, "project, message_id", null)} RETURNING project, message_id`,
            );
            const claimed = new Set(
              rows.map((r) => `${String(r.project)}\u0000${String(r.message_id)}`),
            );
            const mine = chunk.filter((e) => claimed.has(`${e.project}\u0000${e.messageId}`));
            if (mine.length > 0) {
              await ex.all(
                sql`${columns} ${sql.join(
                  mine.map((e) => rowValues(e)),
                  sql`, `,
                )}`,
              );
            }
          } else if (d.returning !== false) {
            rows = await ex.all(sql`${insert} RETURNING project, message_id`);
          } else {
            // No RETURNING: an event row is ours when it carries our id (ids are unique ULIDs).
            await ex.all(insert);
            const keys = sql.join(
              chunk.map((e) => sql`(${e.project}, ${e.id})`),
              sql`, `,
            );
            const found = await ex.all(
              sql`SELECT project, message_id, id FROM ${T.events} WHERE (project, id) IN (${keys})`,
            );
            const ours = new Set(chunk.map((e) => `${e.project}\u0000${e.id}\u0000${e.messageId}`));
            rows = found.filter((r) =>
              ours.has(`${String(r.project)}\u0000${String(r.id)}\u0000${String(r.message_id)}`),
            );
          }
          for (const r of rows) keys.add(`${String(r.project)}\u0000${String(r.message_id)}`);
        }
        if (capabilities.rollups) {
          const counts = new Map<
            string,
            { project: string; day: number; event: string; n: number }
          >();
          for (const e of fresh) {
            if (e.bot || !ACTIVITY_TYPES.includes(e.type)) continue;
            if (!keys.has(`${e.project}\u0000${e.messageId}`)) continue;
            const day = dayStart(e.timestamp);
            const k = `${e.project}\u0000${day}\u0000${e.event}`;
            const c = counts.get(k);
            if (c) c.n++;
            else counts.set(k, { project: e.project, day, event: e.event, n: 1 });
          }
          const all = [...counts.values()];
          for (let i = 0; i < all.length; i += chunkRows) {
            const values = sql.join(
              all
                .slice(i, i + chunkRows)
                .map((c) => sql`(${c.project}, ${c.day}, ${c.event}, ${c.n})`),
              sql`, `,
            );
            await ex.all(
              sql`INSERT INTO ${T.rollups} (project, day, event, count) VALUES ${values} ${onConflict(d, "project, day, event", sql`count = ${T.rollups}.count + ${excluded(d, "count")}`)}`,
            );
          }
        }
        return keys;
      });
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
      for (let i = 0; i < ids.length; i += 500) {
        const rows = await exec.all(
          sql`SELECT distinct_id, person_id FROM ${T.identities} WHERE project = ${project} AND distinct_id IN (${list(ids.slice(i, i + 500))})`,
        );
        for (const r of rows) out.set(String(r.distinct_id), String(r.person_id));
      }
      return out;
    },

    ensurePerson(project, distinctId, seenAt) {
      return exec.tx(async (ex) => {
        const select = sql`SELECT person_id FROM ${T.identities} WHERE project = ${project} AND distinct_id = ${distinctId}`;
        const [existing] = await ex.all(select);
        if (existing) return { personId: String(existing.person_id), created: false };
        const id = newId();
        const insert = sql`INSERT INTO ${T.identities} (project, distinct_id, person_id, created_at) VALUES (${project}, ${distinctId}, ${id}, ${now()}) ${onConflict(d, "project, distinct_id", null)}`;
        let created: boolean;
        if (d.returning !== false) {
          created = (await ex.all(sql`${insert} RETURNING person_id`)).length > 0;
        } else {
          await ex.all(insert);
          const [row] = await ex.all(select);
          created = row !== undefined && String(row.person_id) === id;
        }
        if (!created) {
          const [row] = await ex.all(select);
          return { personId: String(row!.person_id), created: false };
        }
        await ex.all(
          sql`INSERT INTO ${T.persons} (project, id, traits, identified, first_seen, last_seen, created_at) VALUES (${project}, ${id}, ${d.json({})}, ${d.bool(false)}, ${seenAt}, ${seenAt}, ${now()})`,
        );
        return { personId: id, created: true };
      });
    },

    async linkIdentity(project, distinctId, personId) {
      await exec.tx(async (ex) => {
        const [row] = await ex.all(
          sql`SELECT person_id FROM ${T.identities} WHERE project = ${project} AND distinct_id = ${distinctId}`,
        );
        await ex.all(
          sql`INSERT INTO ${T.identities} (project, distinct_id, person_id, created_at) VALUES (${project}, ${distinctId}, ${personId}, ${now()}) ${onConflict(d, "project, distinct_id", sql`person_id = ${excluded(d, "person_id")}`)}`,
        );
        // Re-pointing the last id of another person leaves it empty: delete it (and memberships).
        const previous = row ? String(row.person_id) : null;
        if (previous === null || previous === personId) return;
        const [left] = await ex.all(
          sql`SELECT COUNT(*) AS n FROM ${T.identities} WHERE project = ${project} AND person_id = ${previous}`,
        );
        if (num(left?.n) > 0) return;
        await ex.all(
          sql`DELETE FROM ${T.members} WHERE project = ${project} AND person_id = ${previous}`,
        );
        await ex.all(sql`DELETE FROM ${T.persons} WHERE project = ${project} AND id = ${previous}`);
      });
    },

    async mergePersons(project, from, into) {
      if (from === into) return;
      await exec.tx(async (ex) => {
        await ex.all(
          sql`UPDATE ${T.identities} SET person_id = ${into} WHERE project = ${project} AND person_id = ${from}`,
        );
        await ex.all(
          sql`INSERT INTO ${T.members} (project, group_id, person_id, first_seen, last_seen) SELECT src.project, src.group_id, ${castText(d, sql`${into}`)}, src.first_seen, src.last_seen FROM ${T.members} src WHERE src.project = ${project} AND src.person_id = ${from} ${onConflict(d, "project, group_id, person_id", sql`first_seen = ${d.least(sql`${T.members}.first_seen`, excluded(d, "first_seen"))}, last_seen = ${d.greatest(sql`${T.members}.last_seen`, excluded(d, "last_seen"))}`)}`,
        );
        await ex.all(
          sql`DELETE FROM ${T.members} WHERE project = ${project} AND person_id = ${from}`,
        );
        const [f] = await ex.all(
          sql`SELECT * FROM ${T.persons} WHERE project = ${project} AND id = ${from}`,
        );
        if (!f) return;
        const [t] = await ex.all(
          sql`SELECT * FROM ${T.persons} WHERE project = ${project} AND id = ${into}`,
        );
        if (t) {
          const traits = { ...parseJson(f.traits), ...parseJson(t.traits) };
          await ex.all(
            sql`UPDATE ${T.persons} SET traits = ${d.json(traits)}, identified = ${d.bool(truthy(t.identified) || truthy(f.identified))}, first_seen = ${Math.min(num(t.first_seen), num(f.first_seen))}, last_seen = ${Math.max(num(t.last_seen), num(f.last_seen))} WHERE project = ${project} AND id = ${into}`,
          );
        } else {
          await ex.all(
            sql`INSERT INTO ${T.persons} (project, id, traits, identified, first_seen, last_seen, created_at) VALUES (${project}, ${into}, ${d.json(parseJson(f.traits) ?? {})}, ${d.bool(truthy(f.identified))}, ${num(f.first_seen)}, ${num(f.last_seen)}, ${num(f.created_at)})`,
          );
        }
        await ex.all(sql`DELETE FROM ${T.persons} WHERE project = ${project} AND id = ${from}`);
      });
    },

    async updatePerson(project, personId, patch) {
      await exec.tx(async (ex) => {
        const [row] = await ex.all(
          sql`SELECT traits, identified FROM ${T.persons} WHERE project = ${project} AND id = ${personId}`,
        );
        if (!row) return;
        const traits = parseJson(row.traits) ?? {};
        if (patch.setOnce) {
          for (const [k, v] of Object.entries(patch.setOnce)) if (!(k in traits)) traits[k] = v;
        }
        if (patch.set) Object.assign(traits, patch.set);
        const identified = patch.identified ?? truthy(row.identified);
        const seen =
          patch.seenAt === undefined
            ? sql``
            : sql`, first_seen = ${d.least(sql`first_seen`, sql`${patch.seenAt}`)}, last_seen = ${d.greatest(sql`last_seen`, sql`${patch.seenAt}`)}`;
        await ex.all(
          sql`UPDATE ${T.persons} SET traits = ${d.json(traits)}, identified = ${d.bool(identified)}${seen} WHERE project = ${project} AND id = ${personId}`,
        );
      });
    },

    async getPerson(project, personId) {
      const rows = await exec.all(
        sql`SELECT * FROM ${T.persons} WHERE project = ${project} AND id = ${personId}`,
      );
      return (await personsFrom(exec, project, rows))[0] ?? null;
    },

    async listPersons(q) {
      const limit = listLimit(q.limit);
      const conds: SQL[] = [sql`p.project = ${q.project}`];
      if (q.search) {
        const pattern = `%${escapeLike(q.search.toLowerCase())}%`;
        const like = (x: SQL) => d.like(sql`lower(${x})`, pattern);
        conds.push(
          sql`(${like(d.jsonText(sql`p.traits`, ["email"]))} OR ${like(d.jsonText(sql`p.traits`, ["name"]))} OR EXISTS (SELECT 1 FROM ${T.identities} x WHERE x.project = p.project AND x.person_id = p.id AND ${like(sql`x.distinct_id`)}))`,
        );
      }
      if (q.groupId !== undefined) {
        conds.push(
          sql`p.id IN (SELECT person_id FROM ${T.members} WHERE project = ${q.project} AND group_id = ${q.groupId})`,
        );
      }
      conds.push(keysetDesc(q.cursor, "p"));
      const rows = await exec.all(
        sql`SELECT * FROM ${T.persons} p WHERE ${sql.join(conds, sql` AND `)} ORDER BY p.last_seen DESC, p.id DESC LIMIT ${limit + 1}`,
      );
      const page = pageOf(rows, limit, (r) => r);
      return { items: await personsFrom(exec, q.project, page.rows), next: page.next };
    },

    async upsertGroup(project, groupId, patch) {
      await exec.tx(async (ex) => {
        const [row] = await ex.all(
          sql`SELECT traits FROM ${T.groups} WHERE project = ${project} AND id = ${groupId}`,
        );
        if (!row) {
          const t = patch.seenAt ?? now();
          await ex.all(
            sql`INSERT INTO ${T.groups} (project, id, traits, first_seen, last_seen) VALUES (${project}, ${groupId}, ${d.json(patch.set ?? {})}, ${t}, ${t})`,
          );
          return;
        }
        const traits = { ...parseJson(row.traits), ...patch.set };
        const seen =
          patch.seenAt === undefined
            ? sql``
            : sql`, first_seen = ${d.least(sql`first_seen`, sql`${patch.seenAt}`)}, last_seen = ${d.greatest(sql`last_seen`, sql`${patch.seenAt}`)}`;
        await ex.all(
          sql`UPDATE ${T.groups} SET traits = ${d.json(traits)}${seen} WHERE project = ${project} AND id = ${groupId}`,
        );
      });
    },

    async addGroupMember(project, groupId, personId, seenAt) {
      await exec.tx(async (ex) => {
        await ex.all(
          sql`INSERT INTO ${T.groups} (project, id, traits, first_seen, last_seen) VALUES (${project}, ${groupId}, ${d.json({})}, ${seenAt}, ${seenAt}) ${onConflict(d, "project, id", null)}`,
        );
        await ex.all(
          sql`INSERT INTO ${T.members} (project, group_id, person_id, first_seen, last_seen) VALUES (${project}, ${groupId}, ${personId}, ${seenAt}, ${seenAt}) ${onConflict(d, "project, group_id, person_id", sql`first_seen = ${d.least(sql`${T.members}.first_seen`, excluded(d, "first_seen"))}, last_seen = ${d.greatest(sql`${T.members}.last_seen`, excluded(d, "last_seen"))}`)}`,
        );
      });
    },

    async currentGroup(project, personId) {
      const [row] = await exec.all(
        sql`SELECT group_id FROM ${T.members} WHERE project = ${project} AND person_id = ${personId} ORDER BY last_seen DESC, group_id ASC LIMIT 1`,
      );
      return row ? String(row.group_id) : null;
    },

    async getGroup(project, groupId) {
      const [row] = await exec.all(
        sql`${groupSelect} WHERE g.project = ${project} AND g.id = ${groupId}`,
      );
      return row ? toGroup(project, row) : null;
    },

    async listGroups(q) {
      const limit = listLimit(q.limit);
      const conds: SQL[] = [sql`g.project = ${q.project}`];
      if (q.search) {
        const pattern = `%${escapeLike(q.search.toLowerCase())}%`;
        conds.push(
          sql`(${d.like(sql`lower(g.id)`, pattern)} OR ${d.like(sql`lower(${d.jsonText(sql`g.traits`, ["name"])})`, pattern)})`,
        );
      }
      conds.push(keysetDesc(q.cursor, "g"));
      const rows = await exec.all(
        sql`${groupSelect} WHERE ${sql.join(conds, sql` AND `)} ORDER BY g.last_seen DESC, g.id DESC LIMIT ${limit + 1}`,
      );
      const page = pageOf(rows, limit, (r) => r);
      return { items: page.rows.map((r) => toGroup(q.project, r)), next: page.next };
    },

    async events(query): Promise<Page<StoredEvent>> {
      const q = normalizeEventList(query);
      const conds: SQL[] = [sql`e.project = ${q.project}`];
      if (!q.includeBots) conds.push(notBot);
      if (q.personId !== null)
        conds.push(sql`e.distinct_id IN ${personIdsSub(q.project, q.personId)}`);
      if (q.groupId !== null) conds.push(sql`e.group_id = ${q.groupId}`);
      if (q.distinctId !== null) conds.push(sql`e.distinct_id = ${q.distinctId}`);
      if (q.events !== null)
        conds.push(q.events.length ? sql`e.event IN (${list(q.events)})` : sql`(1 = 0)`);
      if (q.types !== null)
        conds.push(q.types.length ? sql`e.type IN (${list(q.types)})` : sql`(1 = 0)`);
      if (q.from !== null) conds.push(sql`e.timestamp >= ${q.from}`);
      if (q.to !== null) conds.push(sql`e.timestamp < ${q.to}`);
      if (q.where) conds.push(filterExpr(d, q.where));
      const base = sql`FROM ${T.events} e WHERE ${sql.join(conds, sql` AND `)}`;
      if (q.after !== null) {
        if (q.after === "now") {
          const [last] = await exec.all(
            sql`SELECT e.received_at, e.id ${base} ORDER BY e.received_at DESC, e.id DESC LIMIT 1`,
          );
          return {
            items: [],
            next: encodeCursor(last ? [num(last.received_at), String(last.id)] : [0, ""]),
          };
        }
        const [r, id] = q.after;
        const rows = await exec.all(
          sql`SELECT ${EVENT_COLUMNS} ${base} AND (e.received_at > ${r} OR (e.received_at = ${r} AND e.id > ${id})) ORDER BY e.received_at ASC, e.id ASC LIMIT ${q.limit}`,
        );
        const items = rows.map(toEvent);
        const last = items.at(-1);
        return { items, next: encodeCursor(last ? [last.receivedAt, last.id] : q.after) };
      }
      const seek = q.cursor
        ? sql` AND (e.timestamp < ${q.cursor[0]} OR (e.timestamp = ${q.cursor[0]} AND e.id < ${q.cursor[1]}))`
        : sql``;
      const rows = await exec.all(
        sql`SELECT ${EVENT_COLUMNS} ${base}${seek} ORDER BY e.timestamp DESC, e.id DESC LIMIT ${q.limit + 1}`,
      );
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
      return { lines: await trendsSql(q) };
    },

    async funnel(query) {
      const q = validateFunnel(query, capabilities);
      const n = q.steps.length;
      const W = q.windowMs;
      const cc = inCohort(q.project, q.cohort);
      const bv = q.breakdown ? breakdownExpr(d, q.breakdown.field) : sql`''`;
      const ctes: SQL[] = [];
      q.steps.forEach((step, k) => {
        const range =
          k === 0
            ? sql`e.timestamp >= ${q.from} AND e.timestamp < ${q.to} AND ${cc}`
            : sql`e.timestamp > ${q.from} AND e.timestamp < ${q.to + W} AND ${cc}`;
        const extra = k === 0 ? sql`, e.id AS id, ${bv} AS bv` : sql``;
        ctes.push(
          sql`${sql.raw(`s${k}`)} AS ${mat}(${stepSource(q.project, q.unit, step.event, step.where, range, extra)})`,
        );
      });
      ctes.push(sql`c0 AS ${mat}(SELECT u, t AS t0, id, bv FROM s0)`);
      // Step k: the earliest step-k event strictly after t(k-1), kept when <= t0 + window. Chain
      // rows and step-k events are interleaved per unit and scanned newest first with a running
      // MIN (a frame from UNBOUNDED PRECEDING, so incremental): at equal times the chain row
      // sorts first (kind DESC), so same-millisecond events never count as "later".
      for (let k = 1; k < n; k++) {
        const carried = ["t0", "id", "bv", ...Array.from({ length: k - 1 }, (_, j) => `t${j + 1}`)];
        const prev = k === 1 ? "t0" : `t${k - 1}`;
        const cols = carried.join(", ");
        const nulls = carried.map(() => "NULL").join(", ");
        ctes.push(
          sql`${sql.raw(`u${k}`)} AS ${mat}(SELECT u, ${sql.raw(prev)} AS tt, 1 AS kind, ${sql.raw(cols)} FROM ${sql.raw(`c${k - 1}`)} WHERE ${sql.raw(prev)} IS NOT NULL UNION ALL SELECT u, t AS tt, 0 AS kind, ${sql.raw(nulls)} FROM ${sql.raw(`s${k}`)})`,
        );
        ctes.push(
          sql`${sql.raw(`c${k}`)} AS ${mat}(SELECT u, ${sql.raw(cols)}, CASE WHEN nx <= t0 + ${W} THEN nx END AS ${sql.raw(`t${k}`)} FROM (SELECT ${sql.raw(`u${k}`)}.*, MIN(CASE WHEN kind = 0 THEN tt END) OVER (PARTITION BY u ORDER BY tt DESC, kind DESC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS nx FROM ${sql.raw(`u${k}`)}) z WHERE kind = 1 UNION ALL SELECT u, ${sql.raw(cols)}, NULL FROM ${sql.raw(`c${k - 1}`)} WHERE ${sql.raw(prev)} IS NULL)`,
        );
      }
      const depthCases = Array.from(
        { length: n - 1 },
        (_, j) => `WHEN t${j + 1} IS NULL THEN ${j + 1}`,
      ).join(" ");
      ctes.push(
        sql`d AS (SELECT c.*, CASE ${sql.raw(depthCases)} ELSE ${sql.raw(String(n))} END AS depth FROM ${sql.raw(`c${n - 1}`)} c)`,
      );
      ctes.push(
        sql`r AS (SELECT d.*, ROW_NUMBER() OVER (PARTITION BY d.u ORDER BY d.depth DESC, d.t0 ASC, d.id ASC) AS rn FROM d)`,
      );
      const cols = [`COUNT(*) AS n0`];
      for (let k = 1; k < n; k++) {
        cols.push(`SUM(CASE WHEN depth >= ${k + 1} THEN 1 ELSE 0 END) AS n${k}`);
        cols.push(`SUM(CASE WHEN depth >= ${k + 1} THEN t${k} - t${k - 1} ELSE 0 END) AS d${k}`);
      }
      const rows = await exec.all(
        q.order === "unordered"
          ? unorderedFunnelSql(rc, q, cc)
          : sql`WITH ${sql.join(ctes, sql`, `)} SELECT bv, ${sql.raw(cols.join(", "))} FROM r WHERE rn = 1 GROUP BY bv`,
      );
      const parsed = rows.map((r) => ({
        bv: String(r.bv),
        counts: Array.from({ length: n }, (_, k) => num(r[`n${k}`] ?? 0)),
        sums: Array.from({ length: n }, (_, k) => (k === 0 ? 0 : num(r[`d${k}`] ?? 0))),
      }));
      const sumUp = (xs: typeof parsed) => ({
        counts: Array.from({ length: n }, (_, k) => xs.reduce((a, x) => a + x.counts[k]!, 0)),
        sums: Array.from({ length: n }, (_, k) => xs.reduce((a, x) => a + x.sums[k]!, 0)),
      });
      const line = (xs: typeof parsed, breakdown?: string): FunnelLine => {
        const t = sumUp(xs);
        return {
          ...(breakdown === undefined ? {} : { breakdown }),
          steps: funnelSteps(q, t.counts, t.sums),
        };
      };
      const result = { overall: line(parsed) } as Awaited<ReturnType<EventStore["funnel"]>>;
      if (!q.breakdown) return result;
      const ranked = [...parsed].sort((a, b) => b.counts[0]! - a.counts[0]! || cmpStr(a.bv, b.bv));
      const lines = ranked.slice(0, q.breakdown.limit).map((x) => line([x], x.bv));
      const rest = ranked.slice(q.breakdown.limit);
      if (rest.length > 0) lines.push(line(rest, OTHER_VALUE));
      result.breakdown = lines.sort(byFirstCountThenValue);
      return result;
    },

    async paths(query) {
      const q = validatePaths(query, capabilities);
      const rows = await exec.all(pathsSql(rc, q, inCohort(q.project, q.cohort)));
      return pathsFromRows(q, rows);
    },

    async cohortMembers(project, filter, options) {
      const f = normalizeCohortFilter(filter, capabilities.maxRangeDays);
      const q = normalizeCohortMembers(options, now());
      const conds = membersConds(project, f, q);
      if (q.after !== null) conds.push(sql`p.id > ${q.after}`);
      const rows = await exec.all(
        sql`SELECT p.id FROM ${T.persons} p WHERE ${sql.join(conds, sql` AND `)} ORDER BY p.id ASC LIMIT ${q.limit + 1}`,
      );
      const items = rows.slice(0, q.limit).map((r) => String(r.id));
      return { items, next: rows.length > q.limit ? memberCursor(items.at(-1)!) : null };
    },

    async cohortCount(project, filter, options) {
      const f = normalizeCohortFilter(filter, capabilities.maxRangeDays);
      const q = normalizeCohortMembers(options, now());
      const [row] = await exec.all(
        sql`SELECT COUNT(*) AS n FROM ${T.persons} p WHERE ${sql.join(membersConds(project, f, q), sql` AND `)}`,
      );
      return num(row?.n ?? 0);
    },

    async retention(query) {
      const q = validateRetention(query, capabilities);
      const { grid } = q;
      const cc = inCohort(q.project, q.cohort);
      // keys are local wall-clock ms floored to a day / week, so period k is (key − cohort key) / P
      const P = bucketMs(q.interval);
      const entry =
        q.startEvent === null
          ? sql`SELECT p.id AS u, p.first_seen AS t FROM ${T.persons} p WHERE p.project = ${q.project} AND p.first_seen >= ${q.from} AND p.first_seen < ${q.to}${q.cohort ? sql` AND ${cohortPredicate(rc, q.project, q.cohort.filter, q.cohort.asOf)}` : sql``}`
          : sql`SELECT y.u, y.t FROM (SELECT z.u, MIN(z.t) AS t FROM (SELECT ${PERSON_EXPR} AS u, e.timestamp AS t FROM ${T.events} e ${identityJoin} WHERE e.project = ${q.project} AND ${notBot} AND ${matchExpr(q.startEvent)} AND ${filterExpr(d, q.where)} AND ${cc}) z GROUP BY z.u) y WHERE y.t >= ${q.from} AND y.t < ${q.to}`;
      const ret = sql`SELECT ${PERSON_EXPR} AS u, e.timestamp AS t, ${bucketKeyExpr(sql`e.timestamp`, grid, d)} AS rk FROM ${T.events} e ${identityJoin} WHERE e.project = ${q.project} AND ${notBot} AND ${matchExpr(q.returnEvent)} AND ${filterExpr(d, q.where)} AND ${cc} AND e.timestamp >= ${grid.starts[0]!} AND e.timestamp < ${grid.end}`;
      const Psql = sql.raw(String(P));
      const rows = await exec.all(
        sql`WITH en AS ${mat}(${entry}), c AS ${mat}(SELECT en.u, en.t, ${bucketKeyExpr(sql`en.t`, grid, d)} AS cs FROM en), rt AS ${mat}(${ret})
SELECT cs, -1 AS k, COUNT(*) AS n FROM c GROUP BY cs
UNION ALL
SELECT z.cs, z.k, COUNT(*) AS n FROM (SELECT DISTINCT c.u, c.cs, ${idiv(d, sql`rt.rk - c.cs`, Psql)} AS k FROM c JOIN rt ON rt.u = c.u AND rt.t >= c.t AND rt.rk < c.cs + ${q.periods * P}) z GROUP BY z.cs, z.k`,
      );
      const cohorts = grid.labels.slice(0, grid.count).map((at) => ({
        at,
        size: 0,
        counts: Array.from({ length: q.periods }, () => 0),
      }));
      for (const r of rows) {
        const i = grid.indexOfKey(num(r.cs));
        if (i < 0 || i >= grid.count) continue;
        const k = num(r.k);
        if (k < 0) cohorts[i]!.size = num(r.n);
        else if (k < q.periods) cohorts[i]!.counts[k] = num(r.n);
      }
      return { interval: q.interval, periods: q.periods, cohorts };
    },

    async eventNames(project) {
      const out: EventNameStat[] = [];
      if (capabilities.rollups) {
        const rows = await exec.all(
          sql`SELECT r.event, SUM(r.count) AS n, MAX(r.day) AS last_day FROM ${T.rollups} r WHERE r.project = ${project} AND r.count > 0 GROUP BY r.event`,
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
      // The bounded scan: the window up to the latest non-bot event (one index lookup).
      const [latest] = await exec.all(
        sql`SELECT MAX(e.timestamp) AS mx FROM ${T.events} e WHERE e.project = ${project} AND ${notBot}`,
      );
      if (latest?.mx !== null && latest?.mx !== undefined) {
        const since = num(latest.mx) - EVENT_NAME_WINDOW_MS;
        const names = capabilities.rollups ? sql` AND e.event IN ${BOOKKEEPING_SQL}` : sql``;
        const rows = await exec.all(
          sql`SELECT e.event, e.type, COUNT(*) AS n, MAX(e.timestamp) AS last_seen FROM ${T.events} e WHERE e.project = ${project}${names} AND e.timestamp >= ${since} AND ${notBot} GROUP BY e.event, e.type`,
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
      const eventCond = event === undefined ? sql`` : sql` AND e.event = ${event}`;
      const groupCond = groupId === undefined ? sql`` : sql` AND e.group_id = ${groupId}`;
      const rows = await exec.all(
        sql`SELECT DISTINCT k.key FROM (SELECT e.properties FROM ${T.events} e WHERE e.project = ${project} AND ${notBot}${eventCond}${groupCond} ORDER BY e.timestamp DESC, e.id DESC LIMIT ${PROPERTY_KEY_SAMPLE}) s, ${d.jsonKeys(sql`s.properties`, "k")}`,
      );
      return rows.map((r) => String(r.key)).sort(cmpStr);
    },

    deletePerson(project, personId) {
      return exec.tx(async (ex) => {
        const ids = personIdsSub(project, personId);
        const [idCount] = await ex.all(
          sql`SELECT COUNT(*) AS n FROM ${T.identities} WHERE project = ${project} AND person_id = ${personId}`,
        );
        const [evCount] = await ex.all(
          sql`SELECT COUNT(*) AS n FROM ${T.events} e WHERE e.project = ${project} AND e.distinct_id IN ${ids}`,
        );
        if (capabilities.rollups) {
          const rows = await ex.all(
            sql`SELECT z.day, z.event, COUNT(*) AS n FROM (SELECT ${bucketExpr(sql`e.timestamp`, "day", d)} AS day, e.event FROM ${T.events} e WHERE e.project = ${project} AND e.distinct_id IN ${ids} AND ${notBot} AND e.type IN ${ACTIVITY_SQL}) z GROUP BY z.day, z.event`,
          );
          for (const r of rows) {
            await ex.all(
              sql`UPDATE ${T.rollups} SET count = count - ${num(r.n)} WHERE project = ${project} AND day = ${num(r.day)} AND event = ${String(r.event)}`,
            );
          }
          if (rows.length)
            await ex.all(sql`DELETE FROM ${T.rollups} WHERE project = ${project} AND count <= 0`);
        }
        if (T.messageKeys) {
          // Forget the erased events' keys too (a resend may insert them again, as elsewhere).
          await ex.all(
            sql`DELETE FROM ${T.messageKeys} WHERE project = ${project} AND message_id IN (SELECT e.message_id FROM ${T.events} e WHERE e.project = ${project} AND e.distinct_id IN ${ids})`,
          );
        }
        await ex.all(
          sql`DELETE FROM ${T.events} WHERE project = ${project} AND distinct_id IN ${ids}`,
        );
        await ex.all(
          sql`DELETE FROM ${T.identities} WHERE project = ${project} AND person_id = ${personId}`,
        );
        await ex.all(
          sql`DELETE FROM ${T.members} WHERE project = ${project} AND person_id = ${personId}`,
        );
        await ex.all(sql`DELETE FROM ${T.persons} WHERE project = ${project} AND id = ${personId}`);
        return { events: num(evCount?.n ?? 0), identities: num(idCount?.n ?? 0) };
      });
    },

    exportEvents(query) {
      const q = normalizeExport(query);
      return (async function* () {
        const conds: SQL[] = [sql`e.project = ${q.project}`];
        if (q.from !== null) conds.push(sql`e.timestamp >= ${q.from}`);
        if (q.to !== null) conds.push(sql`e.timestamp < ${q.to}`);
        if (q.personId !== null)
          conds.push(sql`e.distinct_id IN ${personIdsSub(q.project, q.personId)}`);
        let after: [number, string] | null = null;
        for (;;) {
          const seek = after
            ? sql` AND (e.timestamp > ${after[0]} OR (e.timestamp = ${after[0]} AND e.id > ${after[1]}))`
            : sql``;
          const rows = await exec.all(
            sql`SELECT ${EVENT_COLUMNS} FROM ${T.events} e WHERE ${sql.join(conds, sql` AND `)}${seek} ORDER BY e.timestamp ASC, e.id ASC LIMIT 500`,
          );
          for (const r of rows) yield toEvent(r);
          if (rows.length < 500) return;
          const last = toEvent(rows.at(-1)!);
          after = [last.timestamp, last.id];
        }
      })();
    },

    async deleteProject(project) {
      await exec.tx(async (ex) => {
        for (const t of Object.values(T))
          await ex.all(sql`DELETE FROM ${t} WHERE project = ${project}`);
      });
    },
  };
  if (projectLock) {
    store.withProjectLock = (project, fn) =>
      exec.tx(async (ex) => {
        await projectLock(ex, project);
        // The same store on the transaction's executor: its own `tx()` calls nest into this one.
        return fn(createSqlEventStore({ ...options, exec: ex, capabilities }));
      });
  }
  return store;
}

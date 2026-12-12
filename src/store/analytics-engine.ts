/**
 * The Cloudflare Workers Analytics Engine event store (ADR 0013): events written through a
 * dataset binding (`writeDataPoint`, inside a Worker), read through the Analytics Engine SQL API
 * (`fetch`, anywhere). Persons, identities and groups live in a **companion** `EventStore`
 * (`./companion.ts`).
 *
 * Analytics Engine is append-only and sampled, and its SQL has no JSON functions, joins or
 * window functions, so the store is partial (see `capabilities`):
 *
 * - **trends** (`exactUniques: false`, `sampled: true`): plain series (no `where`, no
 *   breakdown, `total` / `uniques`) aggregate in SQL — `SUM(_sample_interval)` per local day (the
 *   zone's offset picked per row with `if()`), folded into the report's buckets in TS; uniques group by distinct id and map
 *   ids to persons through the companion. Anything that reads `properties` / `traits` /
 *   `context` (a `where`, a breakdown, `sum`) fetches the matching rows (at most `maxRows`, else
 *   `ReportLimitError`) and runs the reference implementation over them, each row counted
 *   `_sample_interval` times.
 * - **events() / timelines / export**: rows newest first; filters on JSON fields run in TS over
 *   keyset-paged rows (at most `maxRows` scanned per call). Sampled rows are missing at volume.
 * - **no funnels, no retention**: sampling drops steps and returns of single persons.
 * - **no dedupe** (`dedupe: false`): only duplicates within one batch are dropped.
 * - **no deletes** (`deletes: false`): `deletePerson` throws `UnsupportedError`; events age out
 *   with the dataset's retention (three months).
 *
 * ## Data point layout
 *
 * `index1` is the project (the sampling key, at most 96 bytes).
 *
 * | Column    | Content                                 | Column    | Content                       |
 * | --------- | --------------------------------------- | --------- | ----------------------------- |
 * | `blob1`   | event id                                | `blob9`   | ip                            |
 * | `blob2`   | message id                              | `blob10`  | country                       |
 * | `blob3`   | type                                    | `blob11`  | region                        |
 * | `blob4`   | event name                              | `blob12`  | city                          |
 * | `blob5`   | distinct id                             | `blob13`  | properties (JSON)             |
 * | `blob6`   | user id                                 | `blob14`  | traits (JSON)                 |
 * | `blob7`   | anonymous id                            | `blob15`  | context (JSON)                |
 * | `blob8`   | group id                                |           |                               |
 * | `double1` | timestamp (epoch ms)                    | `double4` | bot (1) or not (0)            |
 * | `double2` | received at (epoch ms)                  | `double5` | null mask (see `NULL_BITS`)   |
 * | `double3` | sent at (epoch ms, 0 when null)         |           |                               |
 *
 * Nullable blobs hold `""` when null and set their bit in `double5`. Blobs share a 16 KB limit
 * per data point: an event over it is written with `context` emptied, and refused when still
 * too large.
 *
 * @module
 */

import { ValidationError } from "@xtandard/kit/util";
import { ReportLimitError } from "../errors.ts";
import type { EventType, JsonObject, StoredEvent } from "../schema.ts";
import { encodeCursor, type Keyset } from "../reports/cursor.ts";
import { filterPredicate } from "../reports/fields.ts";
import type { NormalizedEventList, NormalizedExport } from "../reports/list.ts";
import { referenceTrends } from "../reports/reference.ts";
import { DAY_MS } from "../reports/time.ts";
import type { BucketGrid } from "../reports/zone.ts";
import { ANY_EVENT, type NormalizedSeries, type NormalizedTrends } from "../reports/validate.ts";
import { ACTIVITY_TYPES } from "../schema.ts";
import { identifier, num, type ChRow } from "./clickhouse/sql.ts";
import {
  createCompanionEventStore,
  type CompanionBackend,
  type CompanionIdentity,
} from "./companion.ts";
import type {
  EventNameStat,
  EventStore,
  EventStoreCapabilities,
  InsertResult,
  Page,
  TrendsLine,
} from "./contract.ts";
import { compareEventNames, EVENT_NAME_WINDOW_MS, PROPERTY_KEY_SAMPLE } from "./shared.ts";

/** The Workers Analytics Engine dataset binding (structural: no workers-types needed). */
export interface AnalyticsEngineDataset {
  writeDataPoint(point?: {
    indexes?: (string | ArrayBuffer | null)[];
    blobs?: (string | ArrayBuffer | null)[];
    doubles?: number[];
  }): void;
}

/** One data point as the store writes it. */
export interface AnalyticsEngineDataPoint {
  indexes: [string];
  blobs: string[];
  doubles: number[];
}

/** Bits of `double5`: which nullable fields are null. */
export const NULL_BITS = {
  userId: 1,
  anonymousId: 2,
  groupId: 4,
  ip: 8,
  country: 16,
  region: 32,
  city: 64,
  traits: 128,
  sentAt: 256,
} as const;

/** Total blob bytes Analytics Engine accepts per data point. */
export const BLOB_LIMIT = 16 * 1024;
/** Most bytes of `index1`. */
const INDEX_LIMIT = 96;

const utf8 = new TextEncoder();
const bytes = (xs: readonly string[]) => xs.reduce((n, b) => n + utf8.encode(b).length, 0);

/** The data point of an event (see the module docs for the layout). */
export function toDataPoint(e: StoredEvent): AnalyticsEngineDataPoint {
  if (utf8.encode(e.project).length > INDEX_LIMIT) {
    throw new Error(`Analytics Engine: project ids are at most ${INDEX_LIMIT} bytes (index1)`);
  }
  let mask = 0;
  const opt = (v: string | null, bit: number) => {
    if (v === null || v === undefined) {
      mask |= bit;
      return "";
    }
    return v;
  };
  const blobs = [
    e.id,
    e.messageId,
    e.type,
    e.event,
    e.distinctId,
    opt(e.userId, NULL_BITS.userId),
    opt(e.anonymousId, NULL_BITS.anonymousId),
    opt(e.groupId, NULL_BITS.groupId),
    opt(e.ip, NULL_BITS.ip),
    opt(e.country, NULL_BITS.country),
    opt(e.region, NULL_BITS.region),
    opt(e.city, NULL_BITS.city),
    JSON.stringify(e.properties ?? {}),
    opt(
      e.traits === null || e.traits === undefined ? null : JSON.stringify(e.traits),
      NULL_BITS.traits,
    ),
    JSON.stringify(e.context ?? {}),
  ];
  if (bytes(blobs) > BLOB_LIMIT) blobs[14] = "{}";
  if (bytes(blobs) > BLOB_LIMIT) {
    throw new Error(
      `Analytics Engine: event ${e.messageId} is over the ${BLOB_LIMIT / 1024} KB blob limit (properties + traits)`,
    );
  }
  if (e.sentAt === null || e.sentAt === undefined) mask |= NULL_BITS.sentAt;
  return {
    indexes: [e.project],
    blobs,
    doubles: [e.timestamp, e.receivedAt, e.sentAt ?? 0, e.bot ? 1 : 0, mask],
  };
}

const COLUMNS = [
  ...Array.from({ length: 15 }, (_, i) => `blob${i + 1}`),
  ...Array.from({ length: 5 }, (_, i) => `double${i + 1}`),
  "_sample_interval",
].join(", ");

const parseJson = (v: unknown): JsonObject | null =>
  v === null || v === undefined || v === "" ? null : (JSON.parse(String(v)) as JsonObject);

/** A selected row back to an event and its sample weight. */
export function fromRow(r: ChRow): { event: StoredEvent; weight: number } {
  const mask = num(r.double5 ?? 0);
  const opt = (col: string, bit: number) => ((mask & bit) !== 0 ? null : String(r[col] ?? ""));
  return {
    event: {
      id: String(r.blob1),
      project: "",
      messageId: String(r.blob2),
      type: String(r.blob3) as EventType,
      event: String(r.blob4),
      distinctId: String(r.blob5),
      userId: opt("blob6", NULL_BITS.userId),
      anonymousId: opt("blob7", NULL_BITS.anonymousId),
      groupId: opt("blob8", NULL_BITS.groupId),
      timestamp: num(r.double1),
      receivedAt: num(r.double2),
      sentAt: (mask & NULL_BITS.sentAt) !== 0 ? null : num(r.double3),
      properties: parseJson(r.blob13) ?? {},
      traits: (mask & NULL_BITS.traits) !== 0 ? null : parseJson(r.blob14),
      context: parseJson(r.blob15) ?? {},
      ip: opt("blob9", NULL_BITS.ip),
      country: opt("blob10", NULL_BITS.country),
      region: opt("blob11", NULL_BITS.region),
      city: opt("blob12", NULL_BITS.city),
      bot: num(r.double4) === 1,
    },
    weight: Math.max(1, num(r._sample_interval ?? 1)),
  };
}

/** A failed Analytics Engine SQL API request. */
export class AnalyticsEngineError extends Error {
  override readonly name = "AnalyticsEngineError";
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(`Analytics Engine query failed (${status}): ${message}`);
  }
}

/** Options for {@link createAnalyticsEngineEventStore}. */
export interface AnalyticsEngineEventStoreOptions {
  /** Keeps persons, identities and groups: any store with native identity. */
  companion: EventStore;
  /** The dataset binding (`env.EVENTS`). Required to write. */
  dataset?: AnalyticsEngineDataset;
  /** The dataset name as configured on the binding (letters, digits, `_`). */
  datasetName: string;
  /** Cloudflare account id. Required to read. */
  accountId?: string;
  /** API token with `Account Analytics: Read`. Required to read. */
  apiToken?: string;
  /** API base. Default `"https://api.cloudflare.com/client/v4"`. */
  apiBase?: string;
  /** Injectable `fetch` (the SQL API). Default `globalThis.fetch`. */
  fetch?: typeof fetch;
  /** Most distinct ids one report resolves through the companion. Default 10 000. */
  maxDistinctIds?: number;
  /**
   * Most rows a report or an event list reads into memory. Default 100 000. A report reading
   * rows may also stand for at most `10 × maxRows` sampled events (`Σ _sample_interval`).
   */
  maxRows?: number;
  /** Override capability flags. */
  capabilities?: Partial<EventStoreCapabilities>;
}

/** The Analytics Engine {@link EventStore}, plus its SQL runner. */
export interface AnalyticsEngineEventStore extends EventStore {
  /** The dataset (table) name. */
  readonly datasetName: string;
  /** Run a statement through the SQL API (appends `FORMAT JSON`). */
  sql(statement: string): Promise<ChRow[]>;
}

/**
 * The local day number of a row (`floor((double1 + offset) / day)`), the offset picked from the
 * grid's spans with nested `if()` (ADR 0014; every constant a server-computed integer). Grouping by
 * it keeps uniques at days × units rows in any zone.
 */
function localDaySql(grid: BucketGrid): string {
  const int = (n: number) => {
    if (!Number.isSafeInteger(n)) throw new Error(`expected a safe integer, got ${n}`);
    return n;
  };
  const spans = grid.spans;
  if (spans.length === 1 && spans[0]!.offsetMs === 0) return `floor(double1 / ${DAY_MS})`;
  const offset = spans
    .slice(0, -1)
    .reduceRight(
      (rest, s) => `if(double1 < ${int(s.until)}, ${int(s.offsetMs)}, ${rest})`,
      String(int(spans.at(-1)!.offsetMs)),
    );
  return `floor((double1 + ${offset}) / ${DAY_MS})`;
}

/** The grid's bucket key of local day number `k` (the day, or the Monday of its ISO week). */
const dayKey = (grid: BucketGrid, k: number): number =>
  grid.interval === "day" ? k * DAY_MS : (k - ((((k + 3) % 7) + 7) % 7)) * DAY_MS;
/** How many sampled events (`Σ _sample_interval`) a row-reading report may stand for, per `maxRows`. */
const WEIGHT_FACTOR = 10;
const ACTIVITY_SQL = `(${ACTIVITY_TYPES.map((t) => `'${t}'`).join(", ")})`;
// oxlint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

/**
 * An Analytics Engine string literal. The SQL API has no bound parameters, and its parser is
 * Cloudflare's own: ClickHouse-like, but documented to escape a quote the standard SQL way. So
 * the literal is written to be safe under **both** readings: quotes are doubled (`'` → `''`,
 * never `\'`) and backslashes are escaped (`\` → `\\`). Under ClickHouse rules that decodes to
 * the value; under standard rules a backslash is a plain character, so the stored value would be
 * read with doubled backslashes (no match), but no quote can ever end the literal early. Control
 * characters (NUL, newlines, tabs, ESC, DEL) have no portable escape in either reading and are
 * refused with a `ValidationError`.
 */
export function aeString(value: string): string {
  if (CONTROL.test(value)) {
    throw new ValidationError([
      {
        path: "value",
        message: "Analytics Engine values can't contain control characters (U+0000–U+001F, U+007F)",
      },
    ]);
  }
  return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;
}

const list = (xs: readonly string[]) => `(${xs.map(aeString).join(", ")})`;

/**
 * Create a Workers Analytics Engine {@link EventStore}. Writes need `dataset`; reads need
 * `accountId` + `apiToken`.
 *
 * @example
 * ```ts
 * import { createAnalyticsEngineEventStore } from "@xtandard/events/store/analytics-engine";
 * import { createSqliteEventStore } from "@xtandard/events/store/sqlite";
 *
 * // wrangler: analytics_engine_datasets = [{ binding = "EVENTS", dataset = "xtandard_events" }]
 * const store = createAnalyticsEngineEventStore({
 *   dataset: env.EVENTS,
 *   datasetName: "xtandard_events",
 *   accountId: env.CF_ACCOUNT_ID,
 *   apiToken: env.CF_ANALYTICS_TOKEN,
 *   companion: createSqliteEventStore({ db: drizzle(env.DB) }),
 * });
 * ```
 */
export function createAnalyticsEngineEventStore(
  options: AnalyticsEngineEventStoreOptions,
): AnalyticsEngineEventStore {
  const doFetch = options.fetch ?? globalThis.fetch;
  const apiBase = (options.apiBase ?? "https://api.cloudflare.com/client/v4").replace(/\/+$/, "");
  const table = identifier(options.datasetName, "datasetName");
  const maxRows = options.maxRows ?? 100_000;
  if (!Number.isSafeInteger(maxRows) || maxRows < 1)
    throw new Error("maxRows must be a positive integer");

  async function sql(statement: string): Promise<ChRow[]> {
    if (!options.accountId || !options.apiToken) {
      throw new Error("Analytics Engine queries need `accountId` and `apiToken`");
    }
    const response = await doFetch(
      `${apiBase}/accounts/${encodeURIComponent(options.accountId)}/analytics_engine/sql`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${options.apiToken}`, "Content-Type": "text/plain" },
        body: `${statement}\nFORMAT JSON`,
      },
    );
    const text = await response.text();
    if (!response.ok) throw new AnalyticsEngineError(response.status, text.slice(0, 1000).trim());
    return (JSON.parse(text) as { data?: ChRow[] }).data ?? [];
  }

  const tooMany = (what: string) =>
    new ReportLimitError(
      `Analytics Engine: the ${what} reads more than ${maxRows} rows (maxRows): narrow the range or the filters`,
    );

  const base = (project: string) => `index1 = ${aeString(project)}`;
  const matchSql = (name: string) =>
    name === ANY_EVENT ? `blob3 IN ${ACTIVITY_SQL}` : `blob4 = ${aeString(name)}`;

  /**
   * Rows matching `conds`, ordered by `(time column, id)` from `start` (exclusive), kept when
   * `keep` passes, until `need` are kept or the rows end. Scans at most `maxRows` rows.
   */
  async function scan(
    conds: readonly string[],
    by: "double1" | "double2",
    dir: "ASC" | "DESC",
    start: Keyset | null,
    need: number,
    keep: ((e: StoredEvent) => boolean) | null,
  ): Promise<StoredEvent[]> {
    const out: StoredEvent[] = [];
    const batch = keep ? Math.max(need, 1000) : need;
    const cmp = dir === "DESC" ? "<" : ">";
    let after = start;
    let scanned = 0;
    for (;;) {
      const seek = after
        ? [
            `(${by} ${cmp} ${after[0]} OR (${by} = ${after[0]} AND blob1 ${cmp} ${aeString(after[1])}))`,
          ]
        : [];
      const rows = await sql(
        `SELECT ${COLUMNS} FROM ${table} WHERE ${[...conds, ...seek].join(" AND ")} ORDER BY ${by} ${dir}, blob1 ${dir} LIMIT ${batch}`,
      );
      scanned += rows.length;
      for (const r of rows) {
        const { event } = fromRow(r);
        if (!keep || keep(event)) out.push(event);
        if (out.length === need) return out;
      }
      if (rows.length < batch) return out;
      if (scanned >= maxRows) throw tooMany("event list");
      const last = fromRow(rows.at(-1)!).event;
      after = [by === "double1" ? last.timestamp : last.receivedAt, last.id];
    }
  }

  function listConds(
    q: NormalizedEventList | NormalizedExport,
    ids: readonly string[] | null,
  ): string[] {
    const conds = [base(q.project)];
    if (ids !== null) conds.push(`blob5 IN ${list(ids)}`);
    if (q.from !== null) conds.push(`double1 >= ${q.from}`);
    if (q.to !== null) conds.push(`double1 < ${q.to}`);
    if ("includeBots" in q) {
      if (!q.includeBots) conds.push("double4 = 0");
      if (q.groupId !== null) conds.push(`blob8 = ${aeString(q.groupId)}`);
      if (q.distinctId !== null) conds.push(`blob5 = ${aeString(q.distinctId)}`);
      if (q.events !== null) conds.push(q.events.length ? `blob4 IN ${list(q.events)}` : "1 = 0");
      if (q.types !== null) conds.push(q.types.length ? `blob3 IN ${list(q.types)}` : "1 = 0");
    }
    return conds;
  }

  const withProject = (project: string) => (e: StoredEvent) => ({ ...e, project });

  /** Rows of a report (bots excluded) in `[from, to)` matching any of `names`, with weights. */
  async function reportRows(
    project: string,
    from: number,
    to: number,
    names: readonly string[],
  ): Promise<StoredEvent[]> {
    const rows = await sql(
      `SELECT ${COLUMNS} FROM ${table} WHERE ${base(project)} AND double4 = 0 AND double1 >= ${from} AND double1 < ${to} AND (${names.map(matchSql).join(" OR ")}) LIMIT ${maxRows + 1}`,
    );
    if (rows.length > maxRows) throw tooMany("report");
    const parsed = rows.map(fromRow);
    // A sampled row stands for `_sample_interval` events: the reference sees it that many times
    // (the same object, repeated). Heavy sampling would make that array huge, so it is bounded.
    const weighted = parsed.reduce((n, r) => n + r.weight, 0);
    if (weighted > maxRows * WEIGHT_FACTOR) {
      throw new ReportLimitError(
        `Analytics Engine: the report stands for ${weighted} sampled events, over ${maxRows * WEIGHT_FACTOR} (maxRows × ${WEIGHT_FACTOR}): narrow the range or the filters`,
      );
    }
    const out: StoredEvent[] = [];
    for (const { event, weight } of parsed) {
      const e = { ...event, project };
      for (let i = 0; i < weight; i++) out.push(e);
    }
    return out;
  }

  /** A plain series in SQL: per local day, `SUM(_sample_interval)` or the distinct units. */
  async function plainLine(
    q: NormalizedTrends,
    index: number,
    s: NormalizedSeries,
    identity: CompanionIdentity,
  ): Promise<TrendsLine> {
    const { grid } = q;
    const day = localDaySql(grid);
    const indexOf = (k: unknown) => grid.indexOfKey(dayKey(grid, num(k)));
    const where = `${base(q.project)} AND double4 = 0 AND double1 >= ${q.from} AND double1 < ${q.to} AND ${matchSql(s.event)}`;
    const values = Array.from({ length: grid.count }, () => 0);
    let total = 0;
    if (s.math === "total") {
      const rows = await sql(
        `SELECT ${day} AS k, SUM(_sample_interval) AS n FROM ${table} WHERE ${where} GROUP BY k`,
      );
      for (const r of rows) {
        const i = indexOf(r.k);
        const n = num(r.n);
        if (i >= 0) values[i]! += n;
        total += n;
      }
    } else {
      const col = s.unit === "group" ? "blob8" : "blob5";
      const rows = await sql(
        `SELECT ${day} AS k, ${col} AS u FROM ${table} WHERE ${where}${s.unit === "group" ? " AND blob8 != ''" : ""} GROUP BY k, u LIMIT ${maxRows + 1}`,
      );
      if (rows.length > maxRows) throw tooMany("report");
      const units =
        s.unit === "group"
          ? null
          : await identity.units(q.project, [...new Set(rows.map((r) => String(r.u)))]);
      const sets = values.map(() => new Set<string>());
      const all = new Set<string>();
      for (const r of rows) {
        const u = units ? units.unitOf(String(r.u)) : String(r.u);
        const i = indexOf(r.k);
        if (i >= 0) sets[i]!.add(u);
        all.add(u);
      }
      sets.forEach((set, i) => (values[i] = set.size));
      total = all.size;
    }
    return {
      series: index,
      label: s.label,
      buckets: values.map((value, i) => ({ at: grid.labels[i]!, value })),
      total,
    };
  }

  const isPlain = (q: NormalizedTrends, s: NormalizedSeries) =>
    q.breakdown === null && s.where === null && s.math !== "sum";

  const backend: CompanionBackend = {
    capabilities: {
      rollups: false,
      funnels: false,
      retention: false,
      timelines: true,
      exactUniques: false,
      sampled: true,
      timeZones: true,
      dedupe: false,
      deletes: false,
      identity: "companion",
      ...options.capabilities,
    },

    async migrate() {
      // Analytics Engine creates a dataset on its first write.
    },

    async insertEvents(events): Promise<InsertResult> {
      const out: InsertResult = { inserted: [], duplicates: [] };
      if (events.length === 0) return out;
      const dataset = options.dataset;
      if (!dataset) throw new Error("Analytics Engine writes need the `dataset` binding");
      const seen = new Set<string>();
      const points: [string, AnalyticsEngineDataPoint][] = [];
      for (const e of events) {
        const k = `${e.project}\u0000${e.messageId}`;
        if (seen.has(k)) {
          out.duplicates.push(e.messageId);
          continue;
        }
        seen.add(k);
        points.push([e.messageId, toDataPoint(e)]);
      }
      for (const [messageId, point] of points) {
        dataset.writeDataPoint(point);
        out.inserted.push(messageId);
      }
      return out;
    },

    async events(q, ids): Promise<Page<StoredEvent>> {
      const fill = withProject(q.project);
      const keep = q.where ? filterPredicate(q.where) : null;
      if (ids !== null && ids.length === 0) {
        if (q.after === null) return { items: [], next: null };
        return { items: [], next: encodeCursor(q.after === "now" ? [0, ""] : q.after) };
      }
      const conds = listConds(q, ids);
      if (q.after !== null) {
        if (q.after === "now") {
          const [last] = await scan(conds, "double2", "DESC", null, 1, keep);
          return { items: [], next: encodeCursor(last ? [last.receivedAt, last.id] : [0, ""]) };
        }
        const items = (await scan(conds, "double2", "ASC", q.after, q.limit, keep)).map(fill);
        const last = items.at(-1);
        return { items, next: encodeCursor(last ? [last.receivedAt, last.id] : q.after) };
      }
      const rows = await scan(conds, "double1", "DESC", q.cursor, q.limit + 1, keep);
      const items = rows.slice(0, q.limit).map(fill);
      const last = items.at(-1);
      return {
        items,
        next: rows.length > q.limit && last ? encodeCursor([last.timestamp, last.id]) : null,
      };
    },

    exportEvents(q, ids) {
      return (async function* () {
        if (ids !== null && ids.length === 0) return;
        const fill = withProject(q.project);
        const conds = listConds(q, ids);
        let after: Keyset | null = null;
        for (;;) {
          const rows = await scan(conds, "double1", "ASC", after, 500, null);
          for (const e of rows) yield fill(e);
          if (rows.length < 500) return;
          const last = rows.at(-1)!;
          after = [last.timestamp, last.id];
        }
      })();
    },

    async trends(q, identity) {
      const lines: TrendsLine[] = [];
      const rest: number[] = [];
      for (const [index, s] of q.series.entries()) {
        if (isPlain(q, s)) lines.push(await plainLine(q, index, s, identity));
        else rest.push(index);
      }
      if (rest.length > 0) {
        const series = rest.map((i) => q.series[i]!);
        const events = await reportRows(
          q.project,
          q.from,
          q.to,
          series.map((s) => s.event),
        );
        const units = series.some((s) => s.math === "uniques" && s.unit === "person")
          ? await identity.units(q.project, [...new Set(events.map((e) => e.distinctId))])
          : null;
        const result = referenceTrends(
          { ...q, series },
          { events, personOf: (d) => units?.unitOf(d), persons: [] },
        );
        for (const line of result.lines) lines.push({ ...line, series: rest[line.series]! });
      }
      // series order, as the reference returns them (lines within a series keep their order)
      return { lines: lines.sort((a, b) => a.series - b.series) };
    },

    async eventNames(project): Promise<EventNameStat[]> {
      const [latest] = await sql(
        `SELECT count() AS c, max(double1) AS mx FROM ${table} WHERE ${base(project)} AND double4 = 0`,
      );
      if (!latest || num(latest.c) === 0) return [];
      const rows = await sql(
        `SELECT blob4 AS event, blob3 AS type, SUM(_sample_interval) AS n, max(double1) AS last_seen FROM ${table} WHERE ${base(project)} AND double4 = 0 AND double1 >= ${num(latest.mx) - EVENT_NAME_WINDOW_MS} GROUP BY event, type`,
      );
      return rows
        .map((r) => ({
          event: String(r.event),
          type: String(r.type) as EventType,
          count: num(r.n),
          lastSeen: num(r.last_seen),
        }))
        .sort(compareEventNames);
    },

    async propertyKeys(project, event, groupId) {
      const conds = [base(project), "double4 = 0"];
      if (event !== undefined) conds.push(`blob4 = ${aeString(event)}`);
      if (groupId !== undefined) conds.push(`blob8 = ${aeString(groupId)}`);
      const rows = await sql(
        `SELECT blob13 AS properties FROM ${table} WHERE ${conds.join(" AND ")} ORDER BY double1 DESC, blob1 DESC LIMIT ${PROPERTY_KEY_SAMPLE}`,
      );
      const keys = new Set<string>();
      for (const r of rows) for (const k of Object.keys(parseJson(r.properties) ?? {})) keys.add(k);
      return [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    },
  };

  const store = createCompanionEventStore(backend, {
    companion: options.companion,
    maxDistinctIds: options.maxDistinctIds,
  }) as AnalyticsEngineEventStore;
  return Object.assign(store, { datasetName: table, sql });
}

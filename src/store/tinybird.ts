/**
 * The Tinybird event store (ADR 0013): events in a Tinybird data source, written through the
 * Events API (NDJSON) and read through the Query API (`/v0/sql`) with the ClickHouse-SQL builder
 * the ClickHouse store uses (`./clickhouse/sql.ts`, literal binder: the Query API has no bound
 * parameters). Persons, identities and groups live in a **companion** `EventStore`
 * (`./companion.ts`); reports resolve the distinct ids they read through it and inline the map
 * into the statement.
 *
 * - **Dedupe**: read-before-insert by `message_id`, serialized per project in this process (like
 *   the ClickHouse store). The Events API is called with `wait=true` by default so a write is
 *   readable when the call returns (dedupe and read-your-writes depend on it).
 * - **Deletes**: the Data Source delete API (an asynchronous job, polled until done).
 * - **Data source**: {@link tinybirdDatasource} is its `.datasource` file. Tinybird Forward
 *   workspaces (and `tinybird-local`) create data sources only through deployments, so add the
 *   file to your project and `tb deploy`; `migrate()` checks it exists (and creates it through
 *   the Data Sources API on Classic workspaces).
 *
 * @module
 */

import type { StoredEvent } from "../schema.ts";
import type { NormalizedTrends } from "../reports/validate.ts";
import {
  chEvents,
  chExport,
  chFunnel,
  chPaths,
  chPropertyKeys,
  chRetention,
  chScanEventNames,
  chTrends,
  EVENT_COLUMNS,
  eventRow,
  identifier,
  inlineIdentities,
  inlinePersons,
  literalBinder,
  matchExpr,
  NOT_BOT,
  quoteString,
  type ChBinder,
  type ChReportSource,
  type ChRow,
} from "./clickhouse/sql.ts";
import {
  createCompanionEventStore,
  type CompanionBackend,
  type CompanionIdentity,
  type ReportUnits,
} from "./companion.ts";
import type { EventStore, EventStoreCapabilities, InsertResult } from "./contract.ts";
import { keyedMutex } from "./shared.ts";

/** Default data source name. */
export const DEFAULT_TINYBIRD_DATASOURCE = "xtandard_events";

/** The events data source's columns: name, ClickHouse type. */
export const TINYBIRD_COLUMNS: readonly (readonly [(typeof EVENT_COLUMNS)[number], string])[] = [
  ["id", "String"],
  ["project", "String"],
  ["message_id", "String"],
  ["type", "LowCardinality(String)"],
  ["event", "String"],
  ["distinct_id", "String"],
  ["user_id", "Nullable(String)"],
  ["anonymous_id", "Nullable(String)"],
  ["group_id", "Nullable(String)"],
  ["timestamp", "Int64"],
  ["received_at", "Int64"],
  ["sent_at", "Nullable(Int64)"],
  ["properties", "String"],
  ["traits", "Nullable(String)"],
  ["context", "String"],
  ["ip", "Nullable(String)"],
  ["country", "LowCardinality(Nullable(String))"],
  ["region", "Nullable(String)"],
  ["city", "Nullable(String)"],
  ["bot", "Bool"],
];

/** The data source's sorting key. */
const SORTING_KEY = "project, event, timestamp, id";

const schemaLines = (): string[] =>
  TINYBIRD_COLUMNS.map(([name, type]) => `\`${name}\` ${type} \`json:$.${name}\``);

/** Options for {@link tinybirdDatasource}. */
export interface TinybirdDatasourceOptions {
  /** Optional `ENGINE_TTL` expression, e.g. `"toDateTime(intDiv(timestamp, 1000)) + INTERVAL 13 MONTH"`. */
  ttl?: string;
}

/**
 * The `.datasource` file of the events data source: save it as
 * `datasources/<name>.datasource` in your Tinybird project (`xtandard_events.datasource` by
 * default) and deploy it (`tb deploy`, or `tb --cloud deploy`).
 *
 * @example
 * ```ts
 * import { tinybirdDatasource } from "@xtandard/events/store/tinybird";
 * await Bun.write("datasources/xtandard_events.datasource", tinybirdDatasource());
 * ```
 */
export function tinybirdDatasource(options: TinybirdDatasourceOptions = {}): string {
  return (
    `DESCRIPTION >\n    Events of @xtandard/events (one row per event; persons live in the companion store).\n\n` +
    `SCHEMA >\n${schemaLines()
      .map((l) => `    ${l}`)
      .join(",\n")}\n\n` +
    `ENGINE "MergeTree"\n` +
    `ENGINE_SORTING_KEY "${SORTING_KEY}"\n` +
    (options.ttl ? `ENGINE_TTL "${options.ttl}"\n` : "")
  );
}

/** A failed Tinybird request (HTTP status and the API's message). */
export class TinybirdError extends Error {
  override readonly name = "TinybirdError";
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(`Tinybird request failed (${status}): ${message}`);
  }
}

/** Connection options for {@link createTinybirdClient}. */
export interface TinybirdClientOptions {
  /** A workspace token: `DATASOURCES:APPEND` + `DATASOURCES:READ` on the data source (and `DATASOURCES:CREATE` for deletes). */
  token: string;
  /** API host of your region. Default `"https://api.tinybird.co"`; `tinybird-local` is `http://localhost:7181`. */
  host?: string;
  /** Injectable `fetch`. Default `globalThis.fetch`. */
  fetch?: typeof fetch;
}

/** The Tinybird API calls the store makes. */
export interface TinybirdClient {
  /** Run a `SELECT` through the Query API (appends `FORMAT JSON`). */
  sql(statement: string): Promise<ChRow[]>;
  /** Append NDJSON rows through the Events API (`wait`: acknowledge once written). */
  append(datasource: string, rows: readonly object[], wait: boolean): Promise<void>;
  /** Delete rows matching a SQL condition (Data Source delete API) and wait for the job. */
  deleteWhere(datasource: string, condition: string): Promise<void>;
  /** Whether a data source exists. */
  exists(datasource: string): Promise<boolean>;
  /** Create a data source through the Data Sources API (Classic workspaces only). */
  create(datasource: string, schema: string, engine: Record<string, string>): Promise<void>;
}

/** The Events API takes up to 10 MB per request; batches are split well below that. */
const APPEND_BYTES = 8 * 1024 * 1024;

/** Create the Tinybird HTTP client (`fetch` only). */
export function createTinybirdClient(options: TinybirdClientOptions): TinybirdClient {
  const doFetch = options.fetch ?? globalThis.fetch;
  const host = (options.host ?? "https://api.tinybird.co").replace(/\/+$/, "");
  const auth = { Authorization: `Bearer ${options.token}` };

  async function call(path: string, init: RequestInit = {}): Promise<string> {
    const response = await doFetch(`${host}${path}`, {
      ...init,
      headers: { ...auth, ...(init.headers as Record<string, string> | undefined) },
    });
    const text = await response.text();
    if (!response.ok) {
      let message = text.slice(0, 1000).trim();
      try {
        const body = JSON.parse(text) as { error?: string };
        if (typeof body.error === "string") message = body.error;
      } catch {
        // not JSON
      }
      throw new TinybirdError(response.status, message);
    }
    return text;
  }

  const form = (fields: Record<string, string>): RequestInit => ({
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  });

  return {
    async sql(statement) {
      const text = await call("/v0/sql", form({ q: `${statement}\nFORMAT JSON` }));
      return (JSON.parse(text) as { data?: ChRow[] }).data ?? [];
    },

    async append(datasource, rows, wait) {
      const send = async (lines: string[]) => {
        const url = `/v0/events?name=${encodeURIComponent(datasource)}${wait ? "&wait=true" : ""}`;
        const text = await call(url, {
          method: "POST",
          headers: { "Content-Type": "application/x-ndjson" },
          body: lines.join("\n"),
        });
        const body = JSON.parse(text || "{}") as { quarantined_rows?: number };
        if ((body.quarantined_rows ?? 0) > 0) {
          throw new TinybirdError(
            422,
            `${body.quarantined_rows} row(s) went to ${datasource}_quarantine: does the data source match tinybirdDatasource()?`,
          );
        }
      };
      let batch: string[] = [];
      let bytes = 0;
      for (const row of rows) {
        const line = JSON.stringify(row);
        if (bytes + line.length > APPEND_BYTES && batch.length > 0) {
          await send(batch);
          batch = [];
          bytes = 0;
        }
        batch.push(line);
        bytes += line.length + 1;
      }
      if (batch.length > 0) await send(batch);
    },

    async deleteWhere(datasource, condition) {
      const text = await call(
        `/v0/datasources/${encodeURIComponent(datasource)}/delete`,
        form({ delete_condition: condition }),
      );
      const id = (JSON.parse(text) as { job_id?: string; id?: string }).job_id;
      if (!id) throw new TinybirdError(500, `delete returned no job: ${text.slice(0, 200)}`);
      for (let wait = 50; ; wait = Math.min(wait * 2, 1000)) {
        const job = JSON.parse(await call(`/v0/jobs/${encodeURIComponent(id)}`)) as {
          status?: string;
          error?: string;
        };
        if (job.status === "done") return;
        if (job.status === "error" || job.status === "cancelled") {
          throw new TinybirdError(500, `delete job ${id} ${job.status}: ${job.error ?? ""}`);
        }
        await new Promise((r) => setTimeout(r, wait));
      }
    },

    async exists(datasource) {
      try {
        await call(`/v0/datasources/${encodeURIComponent(datasource)}`);
        return true;
      } catch (error) {
        if (error instanceof TinybirdError && error.status === 404) return false;
        throw error;
      }
    },

    async create(datasource, schema, engine) {
      await call(
        "/v0/datasources",
        form({ name: datasource, mode: "create", format: "ndjson", schema, ...engine }),
      );
    },
  };
}

/** Options for {@link createTinybirdEventStore}. */
export interface TinybirdEventStoreOptions extends TinybirdClientOptions {
  /** Keeps persons, identities and groups: any store with native identity (memory, SQLite, Postgres…). */
  companion: EventStore;
  /** Data source name (letters, digits, `_`). Default `"xtandard_events"`. */
  datasource?: string;
  /**
   * Call the Events API with `wait=true` (acknowledged once written, so the next read sees it).
   * Dedupe by message id relies on it. Default `true`.
   */
  wait?: boolean;
  /** Most distinct ids one report resolves through the companion. Default 10 000. */
  maxDistinctIds?: number;
  /** Override capability flags. */
  capabilities?: Partial<EventStoreCapabilities>;
}

/** The Tinybird {@link EventStore}, plus its data source name and client. */
export interface TinybirdEventStore extends EventStore {
  /** The events data source. */
  readonly datasource: string;
  /** The HTTP client (run your own SQL against the same workspace). */
  readonly client: TinybirdClient;
}

const CHUNK = 1000;

/**
 * Create a Tinybird {@link EventStore}. Deploy {@link tinybirdDatasource} first (or let
 * `migrate()` create it on a Classic workspace), and pass a companion store for identities.
 *
 * @example
 * ```ts
 * import { createTinybirdEventStore } from "@xtandard/events/store/tinybird";
 * import { createPostgresEventStore } from "@xtandard/events/store/postgres";
 *
 * const store = createTinybirdEventStore({
 *   token: process.env.TINYBIRD_TOKEN!,
 *   host: "https://api.us-east.aws.tinybird.co",
 *   companion: createPostgresEventStore({ db }),
 * });
 * await store.migrate();
 * ```
 */
export function createTinybirdEventStore(options: TinybirdEventStoreOptions): TinybirdEventStore {
  const client = createTinybirdClient(options);
  const datasource = identifier(options.datasource ?? DEFAULT_TINYBIRD_DATASOURCE, "datasource");
  const wait = options.wait ?? true;
  const lock = keyedMutex();
  const events = `\`${datasource}\``;

  /** A report source over the data source, with an inlined identity map (or none). */
  const source = (
    units: ReportUnits | null,
    persons: { id: string; firstSeen: number }[] | null = null,
  ): ChReportSource => ({
    events,
    identities: units ? (_project, p) => inlineIdentities(units.aliases, p) : null,
    persons: persons ? (_project, p) => inlinePersons(persons, p) : null,
    binder: literalBinder,
    select: (sql) => client.sql(sql),
  });
  const plain = source(null);

  /** The distinct ids of the project's events matching `cond`, at most `max + 1` of them. */
  async function distinctIds(
    project: string,
    identity: CompanionIdentity,
    cond: (p: ChBinder) => string,
  ): Promise<ReportUnits> {
    const p = literalBinder();
    const rows = await client.sql(
      `SELECT DISTINCT e.distinct_id AS d FROM ${events} AS e WHERE e.project = ${p.str(project)} AND ${cond(p)} LIMIT ${identity.maxDistinctIds + 1}`,
    );
    return identity.units(
      project,
      rows.map((r) => String(r.d)),
    );
  }

  const byIds = (ids: readonly string[] | null) =>
    ids === null ? null : (p: ChBinder) => `has(${p.strs(ids)}, e.distinct_id)`;

  async function insertProject(project: string, list: StoredEvent[]): Promise<Set<string>> {
    const existing = new Set<string>();
    const ids = list.map((e) => e.messageId);
    for (let i = 0; i < ids.length; i += CHUNK) {
      const p = literalBinder();
      const rows = await client.sql(
        `SELECT DISTINCT message_id FROM ${events} WHERE project = ${p.str(project)} AND has(${p.strs(ids.slice(i, i + CHUNK))}, message_id)`,
      );
      for (const r of rows) existing.add(String(r.message_id));
    }
    const fresh = list.filter((e) => !existing.has(e.messageId));
    await client.append(datasource, fresh.map(eventRow), wait);
    return new Set(fresh.map((e) => e.messageId));
  }

  const personSeries = (q: NormalizedTrends) =>
    q.series.filter((s) => s.math === "uniques" && s.unit === "person");

  const backend: CompanionBackend = {
    capabilities: {
      rollups: false,
      timeZones: true,
      identity: "companion",
      // ADR 0016: the ClickHouse statements (cohorts need persons beside the events: no)
      unorderedFunnels: true,
      paths: true,
      ...options.capabilities,
    },

    async migrate() {
      if (await client.exists(datasource)) return;
      try {
        await client.create(datasource, schemaLines().join(", "), {
          engine: "MergeTree",
          engine_sorting_key: SORTING_KEY,
        });
      } catch (error) {
        if (error instanceof TinybirdError && /deployment/i.test(error.message)) {
          throw new TinybirdError(
            error.status,
            `data source ${datasource} is missing: add tinybirdDatasource() to your Tinybird project as datasources/${datasource}.datasource and deploy it (tb deploy)`,
          );
        }
        throw error;
      }
    },

    async insertEvents(list): Promise<InsertResult> {
      const seen = new Set<string>();
      const byProject = new Map<string, StoredEvent[]>();
      const dupInBatch = new Set<number>();
      list.forEach((e, i) => {
        const k = `${e.project}\u0000${e.messageId}`;
        if (seen.has(k)) return void dupInBatch.add(i);
        seen.add(k);
        const l = byProject.get(e.project);
        if (l) l.push(e);
        else byProject.set(e.project, [e]);
      });
      const inserted = new Set<string>();
      for (const [project, l] of byProject) {
        const keys = await lock(project, () => insertProject(project, l));
        for (const m of keys) inserted.add(`${project}\u0000${m}`);
      }
      const out: InsertResult = { inserted: [], duplicates: [] };
      list.forEach((e, i) => {
        if (!dupInBatch.has(i) && inserted.has(`${e.project}\u0000${e.messageId}`)) {
          out.inserted.push(e.messageId);
        } else out.duplicates.push(e.messageId);
      });
      return out;
    },

    events: (q, ids) => chEvents(plain, { ...q, personId: null }, byIds(ids)),

    exportEvents: (q, ids) => chExport(plain, { ...q, personId: null }, byIds(ids)),

    async trends(q, identity) {
      const series = personSeries(q);
      if (series.length === 0) return { lines: await chTrends(plain, q) };
      const units = await distinctIds(
        q.project,
        identity,
        (p) =>
          `${NOT_BOT} AND e.timestamp >= ${p.int(q.from)} AND e.timestamp < ${p.int(q.to)} AND (${series.map((s) => matchExpr(s.event, p)).join(" OR ")})`,
      );
      return { lines: await chTrends(source(units), q) };
    },

    async funnel(q, identity) {
      if (q.unit === "group") return chFunnel(plain, q);
      const units = await distinctIds(
        q.project,
        identity,
        (p) =>
          `${NOT_BOT} AND e.timestamp >= ${p.int(q.from)} AND e.timestamp < ${p.int(q.to)} + ${p.int(q.windowMs)} AND (${q.steps.map((s) => matchExpr(s.event, p)).join(" OR ")})`,
      );
      return chFunnel(source(units), q);
    },

    async retention(q, identity) {
      const { grid } = q;
      const start = Math.min(q.from, grid.starts[0]!);
      const end = Math.max(q.to, grid.end);
      // Every id with an event in the cohort / return range (bots too: they still widen a
      // person's firstSeen), and every id that ever did the start event (entries read all time).
      const units = await distinctIds(q.project, identity, (p) => {
        const inRange = `(e.timestamp >= ${p.int(start)} AND e.timestamp < ${p.int(end)})`;
        return q.startEvent === null ? inRange : `(${inRange} OR ${matchExpr(q.startEvent, p)})`;
      });
      const persons = q.startEvent === null ? await units.persons() : null;
      return chRetention(source(units, persons), q);
    },

    async paths(q, identity) {
      if (q.unit === "group") return chPaths(plain, q);
      // every id with activity the anchors or their windows can reach
      const units = await distinctIds(
        q.project,
        identity,
        (p) =>
          `${NOT_BOT} AND ${matchExpr("$any", p)} AND e.timestamp >= ${p.int(q.from - q.windowMs)} AND e.timestamp <= ${p.int(q.to + q.windowMs)}`,
      );
      return chPaths(source(units), q);
    },

    eventNames: (project) => chScanEventNames(plain, project, null),

    propertyKeys: (project, event, groupId) => chPropertyKeys(plain, project, event, groupId),

    deleteEvents(project, ids) {
      return lock(project, async () => {
        const where =
          ids === null
            ? `project = ${quoteString(project)}`
            : `project = ${quoteString(project)} AND has(${literalBinder().strs(ids)}, distinct_id)`;
        const [row] = await client.sql(`SELECT count() AS n FROM ${events} WHERE ${where}`);
        const n = Number(row?.n ?? 0);
        if (n > 0) await client.deleteWhere(datasource, where);
        return n;
      });
    },
  };

  const store = createCompanionEventStore(backend, {
    companion: options.companion,
    maxDistinctIds: options.maxDistinctIds,
  }) as TinybirdEventStore;
  return Object.assign(store, { datasource, client });
}

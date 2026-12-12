/**
 * The engine: `createEvents({ store, storage, projects, catalog, hooks, ip, geo, bots, … })`
 * (PLAN "Engine API", ADR 0004–0006).
 *
 * - **Ingest** — `ingest(messages, meta)` is the one write path (HTTP, CLI importer and the
 *   in-process `track` / `identify` / `page` / `screen` / `group` / `alias` all use it):
 *   normalize → tracking plan → bots → geo + IP mode → `before("ingest")` → identity and
 *   `store.insertEvents` (idempotent by `messageId`), serialized per project (in-process mutex,
 *   plus the store's cross-process `withProjectLock` when it has `identityLocks`, ADR 0015) →
 *   `after("ingest")`.
 * - **Reads** — `query.*`, `persons.*`, `groups.*`, `export()`: validated here (limits →
 *   `ReportLimitError`, malformed → `ValidationError`, missing store capability →
 *   `UnsupportedError`), computed by the store.
 * - **Config** — `projects.*` and `keys.*` on kit KV storage (ADR 0002).
 *
 * @module
 */

import { createIdGenerator, type Actor } from "@xtandard/kit/util/core";
import { ValidationError } from "@xtandard/kit/util";
import type { Catalog, CatalogEventName, CatalogIssue, CatalogProperties } from "./catalog.ts";
import {
  CatalogViolationError,
  InvalidWriteKeyError,
  NotFoundError,
  PayloadTooLargeError,
  ReadonlyError,
  UnsupportedError,
} from "./errors.ts";
import {
  defaultHookErrorReporter,
  normalizeHooks,
  runAfter,
  runBefore,
  type AfterEvent,
  type BeforeEvent,
  type EventsHooksInput,
  type HookErrorReporter,
} from "./hooks/contract.ts";
import { createIdentity } from "./identity.ts";
import { isBot } from "./ingest/bots.ts";
import { lookupGeo, type GeoLookup } from "./ingest/geo.ts";
import { protectIp } from "./ingest/ip.ts";
import { byteLength, normalizeMessage, type NormalizedMessage } from "./ingest/normalize.ts";
import {
  MAX_BATCH_BYTES,
  type IngestMeta,
  type IngestRejection,
  type IngestResult,
} from "./ingest/types.ts";
import {
  createProjectRegistry,
  type CreateProjectInput,
  type CreateWriteKeyInput,
  type StaticProjectInput,
  type UpdateProjectInput,
} from "./projects.ts";
import { normalizeEventList, normalizeExport } from "./reports/list.ts";
import {
  validateFunnel,
  validatePaths,
  validateRetention,
  validateTrends,
} from "./reports/validate.ts";
import {
  createCohortRegistry,
  type Cohort,
  type CreateCohortInput,
  type UpdateCohortInput,
} from "./cohorts.ts";
import { normalizeTimeZone, UTC } from "./reports/zone.ts";
import type {
  BotMode,
  EventType,
  Group,
  GroupSummary,
  IpMode,
  JsonObject,
  Person,
  PersonSummary,
  Project,
  SegmentMessage,
  StoredEvent,
  WriteKey,
} from "./schema.ts";
import type { EventsStorage } from "./storage/contract.ts";
import { createMemoryStorage } from "./storage/memory.ts";
import { projectKey } from "./keys.ts";
import type {
  CohortFilter,
  CohortMembersOptions,
  CohortRef,
  DeletePersonResult,
  EventListQuery,
  EventNameStat,
  EventStore,
  EventStoreCapabilities,
  ExportQuery,
  FunnelQuery,
  FunnelResult,
  GroupListQuery,
  Page,
  ParquetExportQuery,
  ParquetExportResult,
  ParquetImportOptions,
  ParquetImportResult,
  PathsQuery,
  PathsResult,
  PersonListQuery,
  RebuildRollupsResult,
  ReconcileOptions,
  ReconcileResult,
  RetentionQuery,
  RetentionResult,
  TrendsQuery,
  TrendsResult,
} from "./store/contract.ts";

// ─── Options ────────────────────────────────────────────────────────────────────────────────

/** IP handling defaults (ADR 0006 §7). */
export interface IpOptions {
  /** The `ipMode` of projects that don't set one. Default `"hash"`. */
  mode?: IpMode;
  /**
   * Secret mixed into the daily hash salt. Default: a per-process random value (hashes then
   * differ across processes and restarts — set one in production).
   */
  salt?: string;
}

/** Bot handling (ADR 0006 §6). */
export interface BotOptions {
  /** The `botMode` of projects that don't set one. Default `"drop"`. */
  mode?: BotMode;
  /** Extra user-agent patterns (substrings, case-insensitive, or regexes) on top of the defaults. */
  patterns?: readonly (string | RegExp)[];
  /** Replace detection entirely: `true` marks a bot. Receives the user agent (may be empty). */
  detect?: (userAgent: string) => boolean;
}

/** In-process call batching. */
export interface BatchOptions {
  /** Flush when this many calls are queued. Default 100. */
  maxSize?: number;
  /** Flush this long after the first queued call, ms. Default 1000. */
  intervalMs?: number;
}

/** Options of {@link createEvents}. */
export interface EventsOptions<C extends Catalog | undefined = undefined> {
  /** Where events, identities, persons, groups and rollups live (ADR 0003). */
  store: EventStore;
  /** Kit KV storage for projects and write keys. Default: memory (warns once when written). */
  storage?: EventsStorage;
  /** Projects declared in code: read-only, no storage needed. */
  projects?: readonly StaticProjectInput[];
  /** The tracking plan (`defineCatalog`, ADR 0011): types `track()` and validates ingest. */
  catalog?: C;
  /** Hooks: `before` (veto) / `after` around ingest, merges, data rights and config writes. */
  hooks?: EventsHooksInput;
  /** Reports errors thrown by `after` hooks. Default: a prefixed `console.warn`. */
  onHookError?: HookErrorReporter;
  ip?: IpOptions;
  /** Geo lookup (runs before the IP is hashed or dropped). None by default; see `headerGeo()`. */
  geo?: GeoLookup;
  bots?: BotOptions;
  /** The project for calls that name none. Default `"default"` (it always exists). */
  defaultProject?: string;
  /** Clock, epoch ms. Default `Date.now`. */
  now?: () => number;
  /** Every write (ingest, deletes, config) throws {@link ReadonlyError}. */
  readonly?: boolean;
  /**
   * Batch in-process calls (`track`, `identify`, …): they resolve once queued, and failures go
   * to `onError`. Default: off — each call is ingested before it resolves and throws on
   * rejection.
   */
  batch?: boolean | BatchOptions;
  /** Failures of batched in-process calls. Default: `console.warn`. */
  onError?: (error: unknown) => void;
}

// ─── In-process calls ───────────────────────────────────────────────────────────────────────

/** Fields every in-process call accepts. */
export interface CallCommon {
  /** Default: the engine's `defaultProject`. */
  project?: string;
  userId?: string | null;
  anonymousId?: string | null;
  /** Default: a new ULID, so every call is its own event. Pass one to make retries idempotent. */
  messageId?: string;
  /** When it happened. Default: now (stamped when the call is made, also when batching). */
  timestamp?: string | Date | number;
  context?: JsonObject;
  integrations?: JsonObject;
}

type PropertiesArg<P> = Partial<P> extends P ? { properties?: P } : { properties: P };

/** `track()` input; typed by the catalog when there is one. */
export type TrackCall<C = undefined, N extends string = string> = CallCommon & {
  event: N;
} & PropertiesArg<CatalogProperties<C, N>>;

/** `page()` input. */
export interface PageCall extends CallCommon {
  name?: string;
  category?: string;
  properties?: JsonObject;
}

/** `screen()` input. */
export interface ScreenCall extends CallCommon {
  name?: string;
  category?: string;
  properties?: JsonObject;
}

/** `identify()` input. */
export interface IdentifyCall extends CallCommon {
  traits?: JsonObject;
}

/** `group()` input. */
export interface GroupCall extends CallCommon {
  groupId: string;
  traits?: JsonObject;
}

/** `alias()` input: `previousId`'s person merges into `userId`'s. */
export interface AliasCall extends Omit<CallCommon, "userId"> {
  previousId: string;
  userId: string;
}

/** Who performs an admin operation (recorded in hook events / audit). */
export interface ActorOptions {
  actor?: Actor | null;
}

/** Everything `persons.export()` returns (GDPR access). */
export interface PersonExport {
  exportedAt: string;
  person: Person;
  groups: Group[];
  /**
   * Every event of the person (all mapped ids), oldest first, streamed from the store (never
   * buffered; read it once). The `after("person.export")` hook fires when it has been read to the
   * end. {@link personExportJson} writes the whole export as one JSON document.
   */
  events: AsyncIterable<StoredEvent>;
}

/** A person's or account's timeline query. */
export type TimelineQuery = Omit<EventListQuery, "personId" | "groupId" | "distinctId">;

// ─── The engine ─────────────────────────────────────────────────────────────────────────────

/** What {@link createEvents} returns. */
export interface Events<C extends Catalog | undefined = undefined> {
  readonly store: EventStore;
  readonly storage: EventsStorage;
  readonly catalog: C;
  readonly defaultProject: string;
  readonly readonly: boolean;
  readonly capabilities: EventStoreCapabilities;

  /** Record an action. Typed by the catalog (event name union, schema input as properties). */
  track<N extends CatalogEventName<C>>(call: TrackCall<C, N>): Promise<void>;
  identify(call: IdentifyCall): Promise<void>;
  page(call: PageCall): Promise<void>;
  screen(call: ScreenCall): Promise<void>;
  group(call: GroupCall): Promise<void>;
  alias(call: AliasCall): Promise<void>;
  /**
   * The ingest core (HTTP, CLI importer and in-process calls). One bad message never fails the
   * batch: it is reported in `rejected`. Throws `InvalidWriteKeyError`, `UnknownProjectError`,
   * `PayloadTooLargeError` (> 500 KB), `ReadonlyError`, or what a `before("ingest")` hook throws.
   */
  ingest(messages: readonly unknown[], meta?: IngestMeta): Promise<IngestResult>;
  /** Ingest queued in-process calls now (a no-op without `batch`). */
  flush(): Promise<void>;

  query: {
    trends(q: TrendsQuery): Promise<TrendsResult>;
    funnel(q: FunnelQuery): Promise<FunnelResult>;
    retention(q: RetentionQuery): Promise<RetentionResult>;
    /**
     * Paths / flows (ADR 0016): the top events after a start event, before an end event, or
     * from each unit's first event. `UnsupportedError` without `capabilities.paths`.
     */
    paths(q: PathsQuery): Promise<PathsResult>;
    /** Event list / live stream / timelines. */
    events(q: EventListQuery): Promise<Page<StoredEvent>>;
    /** Event names by volume (see `EventStore.eventNames`); cached per project for 10 s. */
    eventNames(project: string): Promise<EventNameStat[]>;
    /** Recent property keys (of `event`, and of account `groupId`, when given). */
    propertyKeys(project: string, event?: string, groupId?: string): Promise<string[]>;
  };
  persons: {
    get(project: string, personId: string): Promise<Person | null>;
    /** The person a distinct id (userId / anonymousId) maps to. */
    byDistinctId(project: string, distinctId: string): Promise<Person | null>;
    list(q: PersonListQuery): Promise<Page<PersonSummary>>;
    timeline(q: TimelineQuery & { personId: string }): Promise<Page<StoredEvent>>;
    /** GDPR erase: events of every mapped id, identities, memberships, the person. */
    delete(project: string, personId: string, options?: ActorOptions): Promise<DeletePersonResult>;
    /** GDPR access: the person, its accounts and all its events. */
    export(project: string, personId: string, options?: ActorOptions): Promise<PersonExport>;
  };
  groups: {
    get(project: string, groupId: string): Promise<Group | null>;
    list(q: GroupListQuery): Promise<Page<GroupSummary>>;
    timeline(q: TimelineQuery & { groupId: string }): Promise<Page<StoredEvent>>;
  };
  projects: {
    create(input: CreateProjectInput, options?: ActorOptions): Promise<Project>;
    get(id: string): Promise<Project | null>;
    list(): Promise<Project[]>;
    update(id: string, patch: UpdateProjectInput, options?: ActorOptions): Promise<Project>;
    /** Removes the project, its write keys and **all its events and persons**. */
    delete(id: string, options?: ActorOptions): Promise<void>;
  };
  /**
   * Saved cohorts (ADR 0016) on kit KV storage. A report's `cohort: "<id>"` names one. Members
   * and counts need `capabilities.cohorts` (`UnsupportedError` otherwise).
   */
  cohorts: {
    create(project: string, input: CreateCohortInput, options?: ActorOptions): Promise<Cohort>;
    get(project: string, id: string): Promise<Cohort | null>;
    /** By name, then id. */
    list(project: string): Promise<Cohort[]>;
    update(
      project: string,
      id: string,
      patch: UpdateCohortInput,
      options?: ActorOptions,
    ): Promise<Cohort>;
    delete(project: string, id: string, options?: ActorOptions): Promise<void>;
    /** Member person ids by id, keyset-paged; `cohort` is a saved id or an inline filter. */
    members(
      project: string,
      cohort: CohortRef,
      options?: CohortMembersOptions,
    ): Promise<Page<string>>;
    /** How many persons match. */
    count(
      project: string,
      cohort: CohortRef,
      options?: Omit<CohortMembersOptions, "cursor" | "limit">,
    ): Promise<number>;
  };
  keys: {
    create(project: string, input?: CreateWriteKeyInput, options?: ActorOptions): Promise<WriteKey>;
    list(project: string): Promise<WriteKey[]>;
    revoke(key: string, options?: ActorOptions): Promise<WriteKey>;
    /** The active write key, or `null` (cached 30 s). */
    lookup(key: string): Promise<WriteKey | null>;
  };
  /**
   * Repairs for stores whose writes are not atomic or not serialized across processes (ADR
   * 0015). Each throws `UnsupportedError` when the store has nothing to repair that way.
   */
  maintenance: {
    /**
     * Recount the daily rollups from the events and fix the rows that differ (MongoDB,
     * ClickHouse: a crash between an insert and its rollup update leaves them stale). Runs under
     * the project's write lock.
     */
    rebuildRollups(project: string): Promise<RebuildRollupsResult>;
    /**
     * Identity repair: persons without identities, identities without a person, and a count of
     * events that resolve to no person (ClickHouse, MongoDB). Runs under the project's write lock.
     */
    reconcilePersons(project: string, options?: ReconcileOptions): Promise<ReconcileResult>;
  };
  /** Every event of a project in range (bots included), oldest first. */
  export(q: ExportQuery): AsyncIterable<StoredEvent>;
  /**
   * Write `export(q)` to a Parquet file (local, or `s3://` / `r2://` / `gs://`). Throws
   * `UnsupportedError` when the store has no `parquet` capability (e.g. use `store/duckdb`, or
   * the CLI's `export --format parquet`, which converts any store's export).
   */
  exportParquet(q: ParquetExportQuery): Promise<ParquetExportResult>;
  /**
   * Insert the events of a Parquet file written by `exportParquet` (raw events, idempotent by
   * message id; not re-ingested, so no hooks or identity calls run). `UnsupportedError` without
   * the `parquet` capability; `ReadonlyError` in readonly mode.
   */
  importParquet(path: string, options?: ParquetImportOptions): Promise<ParquetImportResult>;
  /** Flush queued calls; the engine refuses calls afterwards. The store is not closed. */
  close(): Promise<void>;
}

/** Encode events as NDJSON (one JSON object per line), for exports and HTTP streams. */
export function toNdjson(
  events: AsyncIterable<unknown> | Iterable<unknown>,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const iterator =
    Symbol.asyncIterator in events
      ? (events as AsyncIterable<unknown>)[Symbol.asyncIterator]()
      : (events as Iterable<unknown>)[Symbol.iterator]();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { value, done } = await iterator.next();
      if (done) controller.close();
      else controller.enqueue(encoder.encode(`${JSON.stringify(value)}\n`));
    },
    async cancel() {
      await iterator.return?.();
    },
  });
}

/** How long `query.eventNames()` answers from a per-project cache (ms). */
export const EVENT_NAMES_TTL_MS = 10_000;

/**
 * Write a {@link PersonExport} as one JSON document — `{"exportedAt":…,"person":…,"groups":[…],
 * "events":[…]}` — streaming the events (memory stays flat however many there are).
 */
export function personExportJson(exported: PersonExport): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const { events, ...head } = exported;
  const iterator = events[Symbol.asyncIterator]();
  let first = true;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(`${JSON.stringify(head).slice(0, -1)},"events":[`));
    },
    async pull(controller) {
      const { value, done } = await iterator.next();
      if (done) {
        controller.enqueue(encoder.encode("]}"));
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode(`${first ? "" : ","}${JSON.stringify(value)}`));
      first = false;
    },
    async cancel() {
      await iterator.return?.();
    },
  });
}

let warnedMemoryStorage = false;

/** Create the events engine. */
export function createEvents<const C extends Catalog | undefined = undefined>(
  options: EventsOptions<C>,
): Events<C> {
  if (!options?.store) throw new TypeError("createEvents: `store` is required");
  const store = options.store;
  const usingDefaultStorage = !options.storage;
  const storage = options.storage ?? createMemoryStorage();
  const now = options.now ?? (() => Date.now());
  const defaultProject = options.defaultProject ?? "default";
  const readonly = options.readonly ?? false;
  const catalog = options.catalog as C;
  const hooks = normalizeHooks<BeforeEvent, AfterEvent>(options.hooks);
  const onHookError = options.onHookError ?? defaultHookErrorReporter;
  const onError =
    options.onError ?? ((error: unknown) => console.warn("[@xtandard/events]", error));
  const salt = options.ip?.salt;
  const ids = createIdGenerator({ format: "ulid", now });
  const registry = createProjectRegistry({
    storage,
    ...(options.projects ? { projects: options.projects } : {}),
    defaultProject,
    defaults: { ipMode: options.ip?.mode ?? "hash", botMode: options.bots?.mode ?? "drop" },
    now,
  });
  const detectBot =
    options.bots?.detect ??
    ((ua: string) =>
      isBot(ua, {
        strict: false,
        ...(options.bots?.patterns ? { patterns: options.bots.patterns } : {}),
      }));
  let closed = false;

  const at = () => new Date(now()).toISOString();
  const after = (event: AfterEvent) => runAfter(hooks, event, onHookError);
  const before = (event: BeforeEvent) => runBefore(hooks, event);
  const assertWritable = (operation: string) => {
    if (readonly) throw new ReadonlyError(`${operation}: @xtandard/events is in readonly mode`);
  };
  const warnMemory = () => {
    if (usingDefaultStorage && !warnedMemoryStorage) {
      warnedMemoryStorage = true;
      console.warn(
        "[@xtandard/events] projects and write keys are stored in memory (lost on restart): pass `storage`.",
      );
    }
  };

  const identity = createIdentity(store, {
    beforeMerge: (e) => before({ type: "person.merge", ...e }),
    afterMerge: (e) => after({ type: "person.merge", ...e, at: at() }),
    mergeRefused: (e) => after({ type: "person.merge_refused", ...e, at: at() }),
  });

  const eventNameCache = new Map<string, { at: number; value: EventNameStat[] }>();

  const requireCapability = (flag: keyof EventStoreCapabilities, what: string) => {
    if (!store.capabilities[flag]) throw new UnsupportedError(`This event store has no ${what}`);
  };

  const cohortRegistry = createCohortRegistry({
    storage,
    now,
    newId: () => ids.newId("coh"),
    maxWithinDays: store.capabilities.maxRangeDays,
  });

  /** A saved cohort id → its filter (`NotFoundError` when the project has no such cohort). */
  const cohortFilterOf = async (project: string, cohort: CohortRef): Promise<CohortFilter> =>
    typeof cohort === "string" ? (await cohortRegistry.require(project, cohort)).filter : cohort;

  /** A report query with a saved cohort id replaced by its filter (ADR 0016). */
  const withCohortFilter = async <Q extends { project: string; cohort?: CohortRef }>(
    q: Q,
  ): Promise<Q> =>
    q && typeof q.cohort === "string"
      ? { ...q, cohort: await cohortFilterOf(q.project, q.cohort) }
      : q;

  /** The store's cohort method, or `UnsupportedError`. */
  const cohortStore = () => {
    requireCapability("cohorts", "cohorts");
    if (!store.cohortMembers || !store.cohortCount) {
      throw new UnsupportedError("This event store has no cohorts");
    }
    return { members: store.cohortMembers.bind(store), count: store.cohortCount.bind(store) };
  };

  /** A project `timezone` must be one the store can bucket by (ADR 0014). */
  const assertProjectZone = (timezone: unknown, path = "timezone"): void => {
    if (timezone === undefined) return;
    if (normalizeTimeZone(timezone, path) !== UTC && !store.capabilities.timeZones) {
      throw new ValidationError([
        { path, message: "this event store buckets in UTC only (capabilities.timeZones)" },
      ]);
    }
  };
  for (const p of options.projects ?? []) assertProjectZone(p.timezone, "projects[].timezone");

  /** A report query in the project's time zone unless it names one (ADR 0014). */
  const inProjectZone = async <Q extends { project: string; timeZone?: string }>(
    q: Q,
  ): Promise<Q> => {
    const project = await registry.require(q.project);
    return q.timeZone === undefined && project.timezone !== UTC
      ? { ...q, timeZone: project.timezone }
      : q;
  };

  // ── ingest ──
  async function ingest(
    messages: readonly unknown[],
    meta: IngestMeta = {},
  ): Promise<IngestResult> {
    assertWritable("ingest");
    if (!Array.isArray(messages)) {
      throw new ValidationError([{ path: "batch", message: "must be an array of messages" }]);
    }
    let size: number;
    try {
      size = byteLength(JSON.stringify(messages));
    } catch {
      throw new ValidationError([{ path: "batch", message: "is not JSON-serializable" }]);
    }
    if (size > MAX_BATCH_BYTES) throw new PayloadTooLargeError(MAX_BATCH_BYTES);

    let projectId = meta.project ?? defaultProject;
    if (meta.writeKey !== undefined) {
      const key = await registry.lookupKey(meta.writeKey);
      if (!key) throw new InvalidWriteKeyError();
      if (meta.project !== undefined && meta.project !== key.project) {
        throw new InvalidWriteKeyError("Write key belongs to another project");
      }
      projectId = key.project;
    }
    const project = await registry.require(projectId);
    const receivedAt = meta.receivedAt ?? now();

    const rejected: IngestRejection[] = [];
    let duplicates = 0;
    let dropped = 0;
    const seen = new Set<string>();
    const prepared: { event: StoredEvent; message: NormalizedMessage }[] = [];

    for (const [index, raw] of messages.entries()) {
      const r = await normalizeMessage(raw, {
        receivedAt,
        ...(meta.type ? { type: meta.type } : {}),
        ...(meta.sentAt !== undefined ? { sentAt: meta.sentAt } : {}),
        ...(meta.context ? { context: meta.context } : {}),
        ...(meta.ip ? { ip: meta.ip } : {}),
        ...(meta.userAgent ? { userAgent: meta.userAgent } : {}),
      });
      if (!r.ok) {
        rejected.push({
          index,
          ...(r.messageId ? { messageId: r.messageId } : {}),
          code: r.code,
          reason: r.reason,
        });
        continue;
      }
      const m = r.message;
      // A write key may be public (browser): with clientGroups "ignore" it can't name accounts.
      if (meta.writeKey !== undefined && project.clientGroups === "ignore") {
        if (m.type === "group") {
          dropped++;
          continue;
        }
        m.contextGroupId = null;
      }
      if (seen.has(m.messageId)) {
        duplicates++;
        continue;
      }

      if (catalog && m.type === "track") {
        const check = await catalog.check(m.event, m.properties);
        if (check.status === "unknown" && catalog.unknown === "reject") {
          rejected.push({
            index,
            messageId: m.messageId,
            code: "unknown_event",
            reason: `event ${JSON.stringify(m.event)} is not in the tracking plan`,
          });
          continue;
        }
        if (check.status === "invalid") {
          if (catalog.onViolation === "reject") {
            rejected.push({
              index,
              messageId: m.messageId,
              code: "catalog_violation",
              reason: `event ${JSON.stringify(m.event)} violates the tracking plan`,
              issues: check.issues,
            });
            continue;
          }
          m.context.violations = check.issues as unknown as JsonObject[];
        }
      }

      const bot = detectBot(m.userAgent ?? "");
      if (bot && project.botMode === "drop") {
        dropped++;
        continue;
      }
      if (bot) m.context.bot = true;
      seen.add(m.messageId);

      const geo = await lookupGeo(options.geo, meta.request, m.ip ?? undefined);
      const ip = await protectIp(
        m.ip,
        project.ipMode,
        { project: project.id, ...(salt ? { salt } : {}) },
        receivedAt,
      );
      prepared.push({
        message: m,
        event: {
          id: ids.newId("e", receivedAt).slice(2),
          project: project.id,
          messageId: m.messageId,
          type: m.type,
          event: m.event,
          distinctId: m.distinctId,
          userId: m.userId,
          anonymousId: m.anonymousId,
          groupId: m.contextGroupId ?? m.groupId,
          timestamp: m.timestamp,
          receivedAt: m.receivedAt,
          sentAt: m.sentAt,
          properties: m.properties,
          traits: m.traits,
          context: m.context,
          ip,
          country: geo.country,
          region: geo.region,
          city: geo.city,
          bot,
        },
      });
    }

    const events = prepared.map((p) => p.event);
    if (events.length) {
      const { request: _request, ...hookMeta } = meta;
      await before({ type: "ingest", project: project.id, events, meta: hookMeta });
    }

    let inserted = new Set<string>();
    let insertDuplicates = 0;
    if (events.length) {
      await identity.serialize(project.id, async (scope) => {
        for (const { event, message } of prepared) {
          if (event.bot) continue;
          const outcome = await scope.apply({
            project: project.id,
            type: message.type,
            distinctId: message.distinctId,
            userId: message.userId,
            anonymousId: message.anonymousId,
            previousId: message.previousId,
            groupId: message.groupId,
            contextGroupId: message.contextGroupId,
            timestamp: message.timestamp,
            traits: message.traits,
            context: message.context,
          });
          event.groupId = outcome.groupId;
        }
        // Inside the lock: identity and insert are atomic against merges and erases (in this
        // process; across processes too when the store has identityLocks), so an erase can't run
        // between them and leave an orphaned event (I2).
        const result = await scope.store.insertEvents(events);
        // Assigned, not added: the scope may run again (a retried transaction, a merge decision).
        inserted = new Set(result.inserted);
        insertDuplicates = result.duplicates.length;
      });
      duplicates += insertDuplicates;
    }

    const stored = events.filter((e) => inserted.has(e.messageId));
    const outcome: IngestResult = { accepted: stored.length, duplicates, dropped, rejected };
    if (stored.length || rejected.length) {
      await after({
        type: "ingest",
        project: project.id,
        events: stored,
        duplicates,
        dropped,
        rejected,
        source: meta.writeKey !== undefined ? "write-key" : "server",
        writeKey: meta.writeKey ?? null,
        at: at(),
      });
    }
    return outcome;
  }

  // ── in-process calls ──
  const batch = options.batch
    ? {
        maxSize: (typeof options.batch === "object" ? options.batch.maxSize : undefined) ?? 100,
        intervalMs:
          (typeof options.batch === "object" ? options.batch.intervalMs : undefined) ?? 1000,
      }
    : null;
  let queue: { project: string; message: SegmentMessage }[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let flushing: Promise<void> = Promise.resolve();

  const rejectionError = (message: SegmentMessage, r: IngestRejection): Error => {
    if (r.code === "catalog_violation" || r.code === "unknown_event") {
      const issues: CatalogIssue[] = r.issues ?? [{ message: r.reason }];
      return new CatalogViolationError(String((message as { event?: unknown }).event), issues);
    }
    return new ValidationError([{ path: "message", message: r.reason }]);
  };

  async function drain(): Promise<void> {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    const items = queue;
    queue = [];
    const byProject = new Map<string, SegmentMessage[]>();
    for (const item of items) {
      const list = byProject.get(item.project) ?? [];
      list.push(item.message);
      byProject.set(item.project, list);
    }
    for (const [project, messages] of byProject) {
      try {
        const result = await ingest(messages, { project });
        for (const r of result.rejected) onError(rejectionError(messages[r.index]!, r));
      } catch (error) {
        onError(error);
      }
    }
  }

  const flush = (): Promise<void> => {
    flushing = flushing.then(drain, drain);
    return flushing;
  };

  async function call(type: EventType, input: CallCommon & Record<string, unknown>): Promise<void> {
    if (closed) throw new Error("@xtandard/events: the engine is closed");
    assertWritable(type);
    if (!input || typeof input !== "object") {
      throw new ValidationError([{ path: "", message: `${type}() takes an object` }]);
    }
    const { project: projectInput, ...rest } = input;
    const project = projectInput ?? defaultProject;
    // Stamped here, not at flush time: a repeat of the same call is a new event (C1).
    const message = {
      ...rest,
      messageId: rest.messageId || ids.newId("e").slice(2),
      timestamp: rest.timestamp ?? now(),
      type,
    } as SegmentMessage;
    if (!batch) {
      const result = await ingest([message], { project });
      const r = result.rejected[0];
      if (r) throw rejectionError(message, r);
      return;
    }
    queue.push({ project, message });
    if (queue.length >= batch.maxSize) void flush();
    else if (!timer) timer = setTimeout(() => void flush(), batch.intervalMs);
  }

  const timelineQuery = <Q extends TimelineQuery>(q: Q) => {
    requireCapability("timelines", "timelines");
    return q;
  };

  const engine: Events<C> = {
    store,
    storage,
    catalog,
    defaultProject,
    readonly,
    capabilities: store.capabilities,

    track: (input) => call("track", input as unknown as CallCommon & Record<string, unknown>),
    identify: (input) => call("identify", input as unknown as CallCommon & Record<string, unknown>),
    page: (input) => call("page", input as unknown as CallCommon & Record<string, unknown>),
    screen: (input) => call("screen", input as unknown as CallCommon & Record<string, unknown>),
    group: (input) => call("group", input as unknown as CallCommon & Record<string, unknown>),
    alias: (input) => call("alias", input as unknown as CallCommon & Record<string, unknown>),
    ingest,
    flush,

    query: {
      async trends(query) {
        requireCapability("trends", "trends");
        const q = await withCohortFilter(query);
        validateTrends(q, store.capabilities);
        return store.trends(await inProjectZone(q));
      },
      async funnel(query) {
        requireCapability("funnels", "funnels");
        const q = await withCohortFilter(query);
        validateFunnel(q, store.capabilities);
        await registry.require(q.project);
        return store.funnel(q);
      },
      async retention(query) {
        requireCapability("retention", "retention");
        const q = await withCohortFilter(query);
        validateRetention(q, store.capabilities);
        return store.retention(await inProjectZone(q));
      },
      async paths(query) {
        requireCapability("paths", "paths");
        if (!store.paths) throw new UnsupportedError("This event store has no paths");
        const q = await withCohortFilter(query);
        validatePaths(q, store.capabilities);
        await registry.require(q.project);
        return store.paths(q);
      },
      async events(q) {
        const n = normalizeEventList(q);
        if (n.personId !== null || n.groupId !== null) requireCapability("timelines", "timelines");
        await registry.require(q.project);
        return store.events(q);
      },
      async eventNames(project) {
        await registry.require(project);
        // Pickers and widgets ask often (any viewer can); a short per-project cache bounds it.
        const hit = eventNameCache.get(project);
        if (hit && now() - hit.at < EVENT_NAMES_TTL_MS) return hit.value.map((x) => ({ ...x }));
        const value = await store.eventNames(project);
        eventNameCache.set(project, { at: now(), value });
        return value.map((x) => ({ ...x }));
      },
      async propertyKeys(project, event, groupId) {
        await registry.require(project);
        return store.propertyKeys(project, event, groupId);
      },
    },

    persons: {
      get: (project, personId) => store.getPerson(project, personId),
      async byDistinctId(project, distinctId) {
        const personId = (await store.resolve(project, [distinctId])).get(distinctId);
        return personId ? store.getPerson(project, personId) : null;
      },
      list: (q) => store.listPersons(q),
      timeline: async (q) => engine.query.events(timelineQuery(q)),
      async delete(project, personId, opts = {}) {
        assertWritable("persons.delete");
        const actor = opts.actor ?? null;
        if (!(await store.getPerson(project, personId))) {
          throw new NotFoundError(`Person ${JSON.stringify(personId)} not found`);
        }
        await before({ type: "person.delete", project, personId, actor });
        const result = await identity.serialize(project, (scope) =>
          scope.store.deletePerson(project, personId),
        );
        eventNameCache.delete(project);
        await after({ type: "person.delete", project, personId, result, actor, at: at() });
        return result;
      },
      async export(project, personId, opts = {}) {
        const actor = opts.actor ?? null;
        const person = await store.getPerson(project, personId);
        if (!person) throw new NotFoundError(`Person ${JSON.stringify(personId)} not found`);
        await before({ type: "person.export", project, personId, actor });
        const groups = (
          await Promise.all(person.groups.map((g) => store.getGroup(project, g)))
        ).filter((g): g is Group => g !== null);
        const exportedAt = at();
        const subject: Person = person;
        // Streamed: a person behind a shared id can have millions of events (M9).
        async function* events(): AsyncGenerator<StoredEvent> {
          let count = 0;
          for await (const e of store.exportEvents({ project, personId })) {
            count++;
            yield e;
          }
          await after({
            type: "person.export",
            project,
            personId,
            person: subject,
            events: count,
            actor,
            at: exportedAt,
          });
        }
        return { exportedAt, person, groups, events: events() };
      },
    },

    groups: {
      get: (project, groupId) => store.getGroup(project, groupId),
      list: (q) => store.listGroups(q),
      timeline: async (q) => engine.query.events(timelineQuery(q)),
    },

    projects: {
      async create(input, opts = {}) {
        assertWritable("projects.create");
        const actor = opts.actor ?? null;
        assertProjectZone(input?.timezone);
        const project = await registry.draftCreate(input);
        await before({ type: "project.create", project, actor });
        warnMemory();
        await storage.setItem(projectKey(project.id), project);
        await after({ type: "project.create", project, actor, at: at() });
        return project;
      },
      get: (id) => registry.get(id),
      list: () => registry.list(),
      async update(id, patch, opts = {}) {
        assertWritable("projects.update");
        const actor = opts.actor ?? null;
        assertProjectZone(patch?.timezone);
        const [project, previous] = await registry.draftUpdate(id, patch);
        await before({ type: "project.update", project, previous, actor });
        warnMemory();
        await storage.setItem(projectKey(id), project);
        await after({ type: "project.update", project, previous, actor, at: at() });
        return project;
      },
      async delete(id, opts = {}) {
        assertWritable("projects.delete");
        const actor = opts.actor ?? null;
        const project = await registry.require(id);
        if (registry.isStatic(id)) {
          throw new ReadonlyError(`Project ${JSON.stringify(id)} is declared in code (read-only)`);
        }
        await before({ type: "project.delete", project, actor });
        await identity.serialize(id, (scope) => scope.store.deleteProject(id));
        eventNameCache.delete(id);
        await cohortRegistry.deleteAll(id);
        if (project.createdAt !== new Date(0).toISOString()) await registry.delete(id);
        await after({ type: "project.delete", project, actor, at: at() });
      },
    },

    cohorts: {
      async create(project, input, opts = {}) {
        assertWritable("cohorts.create");
        requireCapability("cohorts", "cohorts");
        await registry.require(project);
        const actor = opts.actor ?? null;
        const cohort = await cohortRegistry.draftCreate(project, input);
        await before({ type: "cohort.create", project, cohort, actor });
        warnMemory();
        await cohortRegistry.save(cohort);
        await after({ type: "cohort.create", project, cohort, actor, at: at() });
        return cohort;
      },
      get: (project, id) => cohortRegistry.get(project, id),
      list: (project) => cohortRegistry.list(project),
      async update(project, id, patch, opts = {}) {
        assertWritable("cohorts.update");
        requireCapability("cohorts", "cohorts");
        const actor = opts.actor ?? null;
        const [cohort, previous] = await cohortRegistry.draftUpdate(project, id, patch);
        await before({ type: "cohort.update", project, cohort, previous, actor });
        await cohortRegistry.save(cohort);
        await after({ type: "cohort.update", project, cohort, previous, actor, at: at() });
        return cohort;
      },
      async delete(project, id, opts = {}) {
        assertWritable("cohorts.delete");
        const actor = opts.actor ?? null;
        const cohort = await cohortRegistry.require(project, id);
        await before({ type: "cohort.delete", project, cohort, actor });
        await cohortRegistry.delete(project, id);
        await after({ type: "cohort.delete", project, cohort, actor, at: at() });
      },
      async members(project, cohort, options) {
        const s = cohortStore();
        await registry.require(project);
        return s.members(project, await cohortFilterOf(project, cohort), options);
      },
      async count(project, cohort, options) {
        const s = cohortStore();
        await registry.require(project);
        return s.count(project, await cohortFilterOf(project, cohort), options);
      },
    },

    keys: {
      async create(project, input = {}, opts = {}) {
        assertWritable("keys.create");
        const actor = opts.actor ?? null;
        const key = await registry.draftKey(project, input);
        await before({ type: "key.create", key, actor });
        warnMemory();
        await registry.saveKey(key);
        await after({ type: "key.create", key, actor, at: at() });
        return key;
      },
      list: (project) => registry.listKeys(project),
      async revoke(key, opts = {}) {
        assertWritable("keys.revoke");
        const actor = opts.actor ?? null;
        if (registry.isStaticKey(key)) {
          throw new ReadonlyError("A write key declared in code can't be revoked at runtime");
        }
        const found = await registry.getKey(key);
        if (!found) throw new NotFoundError("Write key not found");
        if (found.revokedAt) return found;
        await before({ type: "key.revoke", key: found, actor });
        const revoked = await registry.revokeKey(key);
        await after({ type: "key.revoke", key: revoked, actor, at: at() });
        return revoked;
      },
      lookup: (key) => registry.lookupKey(key),
    },

    maintenance: {
      async rebuildRollups(project) {
        assertWritable("maintenance.rebuildRollups");
        if (!store.rebuildRollups) {
          throw new UnsupportedError(
            "This event store keeps its rollups in the insert's transaction: nothing to rebuild",
          );
        }
        const result = await identity.serialize(project, (scope) =>
          (scope.store.rebuildRollups ?? store.rebuildRollups)!.call(scope.store, project),
        );
        eventNameCache.delete(project);
        return result;
      },
      async reconcilePersons(project, opts) {
        assertWritable("maintenance.reconcilePersons");
        if (!store.reconcilePersons) {
          throw new UnsupportedError(
            "This event store serializes identity writes in transactions: nothing to reconcile",
          );
        }
        return identity.serialize(project, (scope) =>
          (scope.store.reconcilePersons ?? store.reconcilePersons)!.call(
            scope.store,
            project,
            opts,
          ),
        );
      },
    },

    export(q) {
      normalizeExport(q);
      return store.exportEvents(q);
    },

    async exportParquet(q) {
      requireCapability("parquet", "Parquet export");
      if (!store.exportParquet)
        throw new UnsupportedError("This event store has no Parquet export");
      normalizeExport(q);
      return store.exportParquet(q);
    },

    async importParquet(path, options) {
      assertWritable("importParquet");
      requireCapability("parquet", "Parquet import");
      if (!store.importParquet)
        throw new UnsupportedError("This event store has no Parquet import");
      eventNameCache.clear();
      return store.importParquet(path, options);
    },

    async close() {
      await flush();
      closed = true;
    },
  };
  return engine;
}

/**
 * The event-store port (ADR 0003). Events, the identity tables and the reports live behind it;
 * project config does not (kit KV storage, ADR 0002).
 *
 * Implementations: `store/memory` (the reference: every report is computed by
 * `src/reports/reference.ts`), `store/postgres` and `store/sqlite` (Drizzle). Each must pass
 * `runEventStoreConformance` from `@xtandard/events/testing`.
 *
 * The engine owns the identity *rules* (who merges into whom, ADR 0004); a store owns the
 * *mechanics* below.
 *
 * @module
 */

import type { ColumnFilter } from "@xtandard/lib/filters";
import type {
  EventType,
  Group,
  GroupSummary,
  JsonObject,
  Person,
  PersonSummary,
  StoredEvent,
} from "../schema.ts";

// ─── Capabilities ───────────────────────────────────────────────────────────────────────────

/** What a store can do; the engine, API and UI adapt to it. */
export interface EventStoreCapabilities {
  /** Daily rollups are maintained at insert (trends fast path). */
  rollups: boolean;
  trends: boolean;
  funnels: boolean;
  retention: boolean;
  /** `events()` by person / group (timelines). */
  timelines: boolean;
  /** Uniques are exact (false for sampling / approximate stores). */
  exactUniques: boolean;
  /** The data is reachable with plain SQL (documented for BI / agents). */
  sql: boolean;
  /** Most funnel steps the store accepts (0.1: 6). */
  maxFunnelSteps: number;
  /** Longest report range in days (0.1: 366). */
  maxRangeDays: number;
  /** `exportParquet()` / `importParquet()` are implemented (ADR 0013). Default `false`. */
  parquet?: boolean;
  /**
   * Who keeps persons, identities and groups: the store itself (`"native"`, the default) or a
   * companion `EventStore` (write-optimized stores such as Tinybird, ADR 0013).
   */
  identity?: "native" | "companion";
  /** Reports accept a `timeZone` other than UTC (ADR 0014). Default `false`. */
  timeZones?: boolean;
  /** The store samples events (counts are estimates). Default `false`. */
  sampled?: boolean;
  /** `funnel({ order: "unordered" })` (ADR 0016). Default `false`. */
  unorderedFunnels?: boolean;
  /**
   * Cohort filters on reports and `cohortMembers()` / `cohortCount()` (ADR 0016). Default
   * `false`.
   */
  cohorts?: boolean;
  /** `paths()` (ADR 0016). Default `false`. */
  paths?: boolean;
  /**
   * `insertEvents()` skips a `(project, messageId)` already stored (idempotent ingest). `false`
   * for append-only stores that can't look rows up before writing (Workers Analytics Engine):
   * only duplicates within one batch are dropped there. Default `true`.
   */
  dedupe?: boolean;
  /**
   * `deletePerson()` erases the person's events and `deleteProject()` the project's events.
   * `false` for append-only stores (Workers Analytics Engine): `deletePerson()` throws
   * `UnsupportedError` and events outlive `deleteProject()` until the store's retention drops
   * them. Default `true`.
   */
  deletes?: boolean;
  /**
   * The store implements `withProjectLock()`: identity steps and inserts of one project are
   * serialized across processes, in one transaction (ADR 0015). Without it, only writers in one
   * process are serialized (the engine's in-process mutex). Default `false`.
   */
  identityLocks?: boolean;
  /**
   * `withProjectLock()` runs in one transaction: its writes commit or roll back together (the
   * SQL stores). `false` for a lock without rollback (MongoDB's lease). Default `false`.
   */
  transactions?: boolean;
}

/** The 0.1 defaults every bundled store reports (stores may lower them). */
export const DEFAULT_CAPABILITIES: EventStoreCapabilities = {
  rollups: true,
  trends: true,
  funnels: true,
  retention: true,
  timelines: true,
  exactUniques: true,
  sql: true,
  maxFunnelSteps: 6,
  maxRangeDays: 366,
  parquet: false,
  identity: "native",
  timeZones: false,
  sampled: false,
  unorderedFunnels: false,
  cohorts: false,
  paths: false,
  dedupe: true,
  deletes: true,
  identityLocks: false,
  transactions: false,
};

// ─── Shared query pieces ────────────────────────────────────────────────────────────────────

/** Epoch ms or an ISO-8601 string. */
export type TimeInput = number | string;

/**
 * Report bucket size: a calendar day or an ISO week (starting Monday 00:00), in the report's time
 * zone (UTC unless `timeZone` says otherwise, ADR 0014).
 */
export type Interval = "day" | "week";

/**
 * Property filters: a flat AND list of `@xtandard/lib/filters` column filters. `field` is one of
 * {@link FILTER_FIELDS}, or `properties.<path>` / `context.<path>` / `traits.<path>` (dot path,
 * segments `[A-Za-z0-9_$-]+`). Anything else is a `ValidationError`.
 */
export type Where = ColumnFilter[];

/** Top-level event fields a filter or breakdown may name. */
export const FILTER_FIELDS = [
  "event",
  "type",
  "distinctId",
  "userId",
  "anonymousId",
  "groupId",
  "country",
  "region",
  "city",
] as const;

/** A top-level filter / breakdown field. */
export type FilterField = (typeof FILTER_FIELDS)[number];

/** A breakdown: one field; top 10 values by total, the rest summed as `"$other"`. */
export interface Breakdown {
  /** A {@link FilterField} or a `properties.` / `context.` / `traits.` path. */
  field: string;
  /** Rows kept before `"$other"`. Default 10, max 50. */
  limit?: number;
}

/** The value a breakdown reports for a missing field. */
export const NONE_VALUE = "(none)";
/** The breakdown row that sums the values beyond `limit`. */
export const OTHER_VALUE = "$other";

/** What a unique counts. */
export type Unit = "person" | "group";

/** A keyset page. `next` is an opaque cursor, `null` on the last page. */
export interface Page<T> {
  items: T[];
  next: string | null;
}

// ─── Cohorts (ADR 0016) ─────────────────────────────────────────────────────────────────────

/**
 * Persons with at least `atLeast` (default 1) non-bot `event` events (`"$any"`: any activity)
 * matching `where`, in the `within` days before `asOf` (all history without `within`).
 */
export interface CohortDid {
  type: "did";
  event: string;
  /** Default 1, max 10 000. */
  atLeast?: number;
  /** Whole days before `asOf` (1 – `maxRangeDays`). Default: all history. */
  within?: number;
  /** Event filters (the report field grammar). */
  where?: Where;
}

/** Persons with no such event (see {@link CohortDid}). */
export interface CohortDidNot {
  type: "didNot";
  event: string;
  within?: number;
  where?: Where;
}

/** Persons whose **person** traits match `where` (fields `traits.<path>` only). */
export interface CohortTraits {
  type: "traits";
  where: Where;
}

/** All (`and`) or any (`or`) of `filters`. */
export interface CohortGroup {
  type: "and" | "or";
  filters: CohortFilter[];
}

/**
 * A cohort definition's filter: a small AST over persons (ADR 0016). At most 20 nodes, nesting
 * depth 4.
 */
export type CohortFilter = CohortDid | CohortDidNot | CohortTraits | CohortGroup;

/** Options of {@link EventStore.cohortMembers} / {@link EventStore.cohortCount}. */
export interface CohortMembersOptions {
  /** Membership as of this instant (the end of every `within` window). Default: now. */
  asOf?: TimeInput;
  /** Only members of this account (group-scoped viewers). */
  groupId?: string;
  /** From the previous page's `next`. */
  cursor?: string;
  /** Default 100, max 1000. */
  limit?: number;
}

/**
 * A cohort a report is restricted to: a saved cohort's id (the engine resolves it) or an inline
 * filter. Stores receive filters only.
 */
export type CohortRef = string | CohortFilter;

// ─── Event lists / timelines ────────────────────────────────────────────────────────────────

/** `events()` — newest first, keyset on `(timestamp, id)`. */
export interface EventListQuery {
  project: string;
  /** A person's timeline: every distinct id currently mapped to it. */
  personId?: string;
  /** An account's timeline (`groupId` column). */
  groupId?: string;
  distinctId?: string;
  events?: string[];
  types?: EventType[];
  where?: Where;
  from?: TimeInput;
  to?: TimeInput;
  /** Cursor from a previous page (older events). */
  cursor?: string;
  /**
   * Live stream: only events received after this cursor, **oldest first** (`next` is then the
   * newest seen; poll with it). Mutually exclusive with `cursor`. Pass `""` to start from now.
   */
  after?: string;
  /** Default 50, max 500. */
  limit?: number;
  /** Include kept bot events. Default false. */
  includeBots?: boolean;
}

/** `exportEvents()` — oldest first, every event (bots included) in range. */
export interface ExportQuery {
  project: string;
  from?: TimeInput;
  to?: TimeInput;
  personId?: string;
}

// ─── Parquet (ADR 0013) ─────────────────────────────────────────────────────────────────────

/**
 * Credentials for a remote Parquet path, turned into a temporary DuckDB secret (the `httpfs`
 * extension; DuckDB installs and loads it on first use). Leave it out for local paths, or when
 * the DuckDB instance already has a secret for the bucket.
 */
export interface ParquetCredentials {
  /** `s3` (AWS or any S3-compatible endpoint), `r2` (Cloudflare R2), `gcs` (HMAC keys). */
  type: "s3" | "r2" | "gcs";
  keyId: string;
  secret: string;
  /** Temporary AWS credentials. */
  sessionToken?: string;
  /** S3 region (e.g. `"us-east-1"`). */
  region?: string;
  /** An S3-compatible endpoint host without scheme (MinIO, Ceph…), e.g. `"localhost:9000"`. */
  endpoint?: string;
  /** Cloudflare R2 account id (`type: "r2"`). */
  accountId?: string;
  /** `"path"` for most S3-compatible servers; DuckDB's default is `"vhost"`. */
  urlStyle?: "path" | "vhost";
  /** Default `true`. */
  useSsl?: boolean;
}

/** `exportParquet()`: the events of `exportEvents()` (bots included), written to one file. */
export interface ParquetExportQuery extends ExportQuery {
  /** A local file, or an `s3://`, `r2://` or `gs://` URL. Overwritten when it exists. */
  path: string;
  /** For a remote `path`. */
  credentials?: ParquetCredentials;
  /** Default `"zstd"`. */
  compression?: "zstd" | "snappy" | "gzip" | "uncompressed";
}

/** Result of `exportParquet()`. */
export interface ParquetExportResult {
  /** Rows written. */
  rows: number;
  path: string;
}

/** Options for `importParquet()`. */
export interface ParquetImportOptions {
  /** Write every row into this project instead of the file's `project` column. */
  project?: string;
  /** For a remote path. */
  credentials?: ParquetCredentials;
}

/** Result of `importParquet()` (row counts; idempotent by `(project, messageId)`). */
export interface ParquetImportResult {
  inserted: number;
  duplicates: number;
}

// ─── Trends ─────────────────────────────────────────────────────────────────────────────────

/** One trends series. */
export interface TrendsSeries {
  /** An event name, or `"$any"` for any activity event (track / page / screen). */
  event: string;
  /** `total` counts events, `uniques` distinct persons (or groups), `sum` a numeric property. */
  math: "total" | "uniques" | "sum";
  /** For `sum`: a `properties.` path. */
  property?: string;
  /** For `uniques`. Default `"person"`. */
  unit?: Unit;
  where?: Where;
  /** Label in results. Default: the event name. */
  label?: string;
}

/** `trends()`. */
export interface TrendsQuery {
  project: string;
  from: TimeInput;
  to: TimeInput;
  interval: Interval;
  /** 1–5 series. */
  series: TrendsSeries[];
  breakdown?: Breakdown;
  /** Applied to every series (AND). */
  where?: Where;
  /**
   * IANA time zone the buckets follow (local days / ISO weeks, DST-aware; ADR 0014). Default
   * `"UTC"`; the engine fills in the project's `timezone`. `from` / `to` stay instants.
   */
  timeZone?: string;
  /** Count only events of this cohort's members (membership as of `to`; ADR 0016). */
  cohort?: CohortRef;
}

/**
 * One bucket. `at` is the bucket start in the report's time zone, ISO-8601 with its offset
 * (`2026-03-08T00:00:00.000-05:00`; `Z` when the offset is 0, so UTC reads like
 * `toISOString()`). Its first ten characters are the local date.
 */
export interface TrendsBucket {
  at: string;
  value: number;
}

/** One result line: a series, or a series × breakdown value. */
export interface TrendsLine {
  /** Index into `query.series`. */
  series: number;
  label: string;
  /** The breakdown value (`"(none)"`, `"$other"`), absent without a breakdown. */
  breakdown?: string;
  /** Contiguous, zero-filled, ascending. */
  buckets: TrendsBucket[];
  /** Over the whole range (for `uniques`: distinct over the range, not a sum of buckets). */
  total: number;
}

/** Result of `trends()`. Lines sort by series, then total desc, then breakdown value asc. */
export interface TrendsResult {
  lines: TrendsLine[];
  /** Whether the rollup fast path answered (informational). */
  fromRollups?: boolean;
}

// ─── Funnels ────────────────────────────────────────────────────────────────────────────────

/** A funnel step. */
export interface FunnelStep {
  event: string;
  where?: Where;
  label?: string;
}

/** `funnel()`. `from` / `to` bound the first step. */
export interface FunnelQuery {
  project: string;
  from: TimeInput;
  to: TimeInput;
  /** 2–`maxFunnelSteps` steps. */
  steps: FunnelStep[];
  /** Conversion window from the first step, ms. Default 14 days, max 90 days. */
  windowMs?: number;
  /** Count persons (default) or accounts. */
  unit?: Unit;
  /** On the chosen first-step event (unordered: the chosen anchor). */
  breakdown?: Breakdown;
  /** Applied to every step. */
  where?: Where;
  /**
   * `"ordered"` (default): steps in sequence. `"unordered"`: any step event in range anchors a
   * window and step k counts units that completed at least k + 1 of the steps in any order
   * (ADR 0016; `capabilities.unorderedFunnels`).
   */
  order?: "ordered" | "unordered";
  /** Count only events of this cohort's members (membership as of `to`; ADR 0016). */
  cohort?: CohortRef;
}

/** One funnel step's numbers. */
export interface FunnelStepResult {
  label: string;
  event: string;
  count: number;
  /** count / step-1 count (0 when step 1 is 0). */
  conversion: number;
  /** count / previous count (1 for step 1). */
  stepConversion: number;
  /** Mean seconds from the previous step over units that reached this step; `null` for step 1 or no units. */
  avgSecondsFromPrevious: number | null;
}

/** One funnel (overall, or one breakdown value). */
export interface FunnelLine {
  breakdown?: string;
  steps: FunnelStepResult[];
}

/** Result of `funnel()`: `overall`, and `lines` per breakdown value when requested. */
export interface FunnelResult {
  overall: FunnelLine;
  breakdown?: FunnelLine[];
}

// ─── Retention ──────────────────────────────────────────────────────────────────────────────

/** `retention()`. */
export interface RetentionQuery {
  project: string;
  /** Cohort range: persons first seen (or first doing `startEvent`) in `[from, to)`. */
  from: TimeInput;
  to: TimeInput;
  interval: Interval;
  /** Cohort entry event; default: first seen (any event). */
  startEvent?: string;
  /** Return event; default `"$any"`. */
  returnEvent?: string;
  /** Periods per cohort, 1–26. Default 8. */
  periods?: number;
  where?: Where;
  /**
   * IANA time zone of the cohort and period buckets (local days / ISO weeks, DST-aware; ADR
   * 0014). Default `"UTC"`; the engine fills in the project's `timezone`.
   */
  timeZone?: string;
  /**
   * Only members of this cohort (membership as of `to`) enter and return (ADR 0016). Not to be
   * confused with the result's retention cohorts.
   */
  cohort?: CohortRef;
}

/** One cohort row. `counts[k]` = members active in period k (k = 0 is the cohort period). */
export interface RetentionCohort {
  /** Cohort period start in the report's time zone (ISO-8601 with offset, see `TrendsBucket.at`). */
  at: string;
  size: number;
  /** Length `periods`; periods after "now" are still computed (they are 0). */
  counts: number[];
}

/** Result of `retention()`. */
export interface RetentionResult {
  interval: Interval;
  periods: number;
  cohorts: RetentionCohort[];
}

// ─── Paths (ADR 0016) ───────────────────────────────────────────────────────────────────────

/** `paths()`: what units do after `start` (or before `end`, or from their first event). */
export interface PathsQuery {
  project: string;
  /** The anchor's range: `from` inclusive, `to` exclusive. */
  from: TimeInput;
  to: TimeInput;
  /** Anchor: each unit's first `start` event in range; the path runs forward. */
  start?: string;
  /** Anchor: each unit's first `end` event in range; the path runs backward. */
  end?: string;
  /** Events per path, anchor included: 2–6. Default 4. */
  steps?: number;
  /** How far from the anchor the path reads, ms. Default 1 day, max 30 days. */
  windowMs?: number;
  /** Follow persons (default) or accounts. */
  unit?: Unit;
  /** Applied to every path event (the anchor included). */
  where?: Where;
  /** Events kept per step before `"$other"`. Default 10, max 50. */
  limit?: number;
  /** Drop an event equal to the previous one kept (`A A B` → `A B`). Default false. */
  collapseRepeats?: boolean;
  /** Event names left out of paths (at most 20). */
  exclude?: string[];
  /** Follow only this cohort's members (membership as of `to`). */
  cohort?: CohortRef;
}

/** One paths node: units whose path has `event` at `step` (0 = the anchor). */
export interface PathNode {
  step: number;
  event: string;
  count: number;
  /** Units whose path ends here (0 at the last step). */
  dropOff: number;
}

/** Units with `from` at `step` and `to` at `step + 1`. */
export interface PathLink {
  step: number;
  from: string;
  to: string;
  count: number;
  /** Mean seconds between the two events. */
  avgSeconds: number;
}

/** Result of `paths()`. Nodes sort by step, count desc, event; links by step, count desc, from, to. */
export interface PathsResult {
  /** `"after"` (from `start` / first event, forward) or `"before"` (from `end`, backward). */
  direction: "after" | "before";
  /** Units with an anchor (the step-0 total). */
  units: number;
  nodes: PathNode[];
  links: PathLink[];
}

// ─── Identity primitives ────────────────────────────────────────────────────────────────────

/** A person update. */
export interface PersonPatch {
  /** Traits to set (overwrite). */
  set?: JsonObject;
  /** Traits to set only when absent. */
  setOnce?: JsonObject;
  /** Widen `firstSeen` / `lastSeen` to include this time. */
  seenAt?: number;
  identified?: boolean;
}

/** A group update. */
export interface GroupPatch {
  set?: JsonObject;
  seenAt?: number;
}

/** `listPersons()` — by `lastSeen` desc. */
export interface PersonListQuery {
  project: string;
  /** Substring of a distinct id or of the `email` / `name` traits (case-insensitive). */
  search?: string;
  /** Only members of this account. */
  groupId?: string;
  cursor?: string;
  /** Default 50, max 200. */
  limit?: number;
}

/** `listGroups()` — by `lastSeen` desc. */
export interface GroupListQuery {
  project: string;
  /** Substring of the id or the `name` trait. */
  search?: string;
  cursor?: string;
  limit?: number;
}

/** An event name with its volume (pickers). See `EventStore.eventNames` for precision. */
export interface EventNameStat {
  event: string;
  type: EventType;
  count: number;
  /** Epoch ms; for activity names with rollups, the UTC start of the last day seen. */
  lastSeen: number;
}

/** Result of `insertEvents()` (message ids). */
export interface InsertResult {
  inserted: string[];
  duplicates: string[];
}

/** Result of `deletePerson()`. */
export interface DeletePersonResult {
  events: number;
  identities: number;
}

/** Options for `reconcilePersons()`. */
export interface ReconcileOptions {
  /**
   * Persons created less than this long ago are never treated as empty: a writer in another
   * process may be between creating a person and claiming its distinct id. Default 60 000 ms.
   */
  graceMs?: number;
}

/** Result of `rebuildRollups()`. */
export interface RebuildRollupsResult {
  /** `(day, event)` rollup rows the recount produced. */
  rows: number;
  /** Rows that were wrong (added, corrected or removed). */
  fixed: number;
}

/** Result of `reconcilePersons()` (counts of repaired rows). */
export interface ReconcileResult {
  /** Persons with no identity left (lost a creation race, or emptied by a racing re-point): deleted. */
  emptyPersons: number;
  /**
   * Identities whose person row is missing (a link raced a merge or an erase): re-pointed to the
   * person the missing one was merged into, or given a new person row.
   */
  danglingIdentities: number;
  /**
   * Non-bot events whose distinct id maps to no person: counted, not changed. An erase racing an
   * insert in another process leaves these; so do events written by `insertEvents` /
   * `importParquet` without identity steps, so they are reported for review, never deleted.
   */
  unresolvedEvents: number;
}

// ─── The port ───────────────────────────────────────────────────────────────────────────────

/** The event-store port. Every method is scoped to one project. */
export interface EventStore {
  readonly capabilities: EventStoreCapabilities;
  /** Create tables / indexes when missing (idempotent). */
  migrate(): Promise<void>;

  // write
  /** Idempotent by `(project, messageId)`; updates rollups for inserted non-bot activity events. */
  insertEvents(events: readonly StoredEvent[]): Promise<InsertResult>;

  // identity primitives
  /** The person each known distinct id maps to (unknown ids are absent from the map). */
  resolve(project: string, distinctIds: readonly string[]): Promise<Map<string, string>>;
  /** Insert-if-absent: the person `distinctId` maps to, creating person + identity when new. */
  ensurePerson(
    project: string,
    distinctId: string,
    seenAt: number,
  ): Promise<{ personId: string; created: boolean }>;
  /**
   * Map `distinctId` to `personId` (insert or re-point). When a re-point leaves the previous
   * person with no identity, that person and its memberships are deleted (same transaction).
   */
  linkIdentity(project: string, distinctId: string, personId: string): Promise<void>;
  /**
   * Re-point every identity and membership of `from` to `into`, merge traits (`into` wins),
   * widen first/last seen, OR `identified`, then delete `from`. Idempotent.
   */
  mergePersons(project: string, from: string, into: string): Promise<void>;
  updatePerson(project: string, personId: string, patch: PersonPatch): Promise<void>;
  getPerson(project: string, personId: string): Promise<Person | null>;
  listPersons(query: PersonListQuery): Promise<Page<PersonSummary>>;
  upsertGroup(project: string, groupId: string, patch: GroupPatch): Promise<void>;
  addGroupMember(project: string, groupId: string, personId: string, seenAt: number): Promise<void>;
  /** The account the person was most recently seen in (`addGroupMember` seenAt), or `null`. */
  currentGroup(project: string, personId: string): Promise<string | null>;
  getGroup(project: string, groupId: string): Promise<Group | null>;
  listGroups(query: GroupListQuery): Promise<Page<GroupSummary>>;

  // reads
  events(query: EventListQuery): Promise<Page<StoredEvent>>;
  trends(query: TrendsQuery): Promise<TrendsResult>;
  funnel(query: FunnelQuery): Promise<FunnelResult>;
  retention(query: RetentionQuery): Promise<RetentionResult>;
  /** Paths / flows (ADR 0016). Present when `capabilities.paths` is true. */
  paths?(query: PathsQuery): Promise<PathsResult>;
  /**
   * The person ids matching a cohort filter, by code point, keyset-paged (ADR 0016). Present
   * when `capabilities.cohorts` is true.
   */
  cohortMembers?(
    project: string,
    filter: CohortFilter,
    options?: CohortMembersOptions,
  ): Promise<Page<string>>;
  /** How many persons match a cohort filter. Present when `capabilities.cohorts` is true. */
  cohortCount?(
    project: string,
    filter: CohortFilter,
    options?: Omit<CohortMembersOptions, "cursor" | "limit">,
  ): Promise<number>;
  /**
   * Event names seen in the project (non-bot), by count desc then name. Never a full scan:
   * activity names (track / page / screen) come from the daily rollups — `count` is exact and
   * `lastSeen` is the UTC start of the last day seen (approximate per day); `$identify` /
   * `$group` / `$alias` (and every name when the store keeps no rollups) are counted over the
   * 90 days up to the project's latest event, with an exact `lastSeen` (names older than that
   * window are absent).
   */
  eventNames(project: string): Promise<EventNameStat[]>;
  /**
   * Bare top-level keys of `properties` (`"plan"`, not `"properties.plan"`) over the latest 1000
   * non-bot events (of `event`, and of account `groupId`, when given), sorted by code point.
   */
  propertyKeys(project: string, event?: string, groupId?: string): Promise<string[]>;

  // data rights / export
  /** GDPR erase: the person's events (all mapped ids), identities, memberships, row; rollups decremented. */
  deletePerson(project: string, personId: string): Promise<DeletePersonResult>;
  exportEvents(query: ExportQuery): AsyncIterable<StoredEvent>;
  /**
   * Write the events `exportEvents(query)` yields to a Parquet file (columns as in the events
   * table: snake_case, epoch-ms `BIGINT` times, JSON columns). Present when
   * `capabilities.parquet` is true.
   */
  exportParquet?(query: ParquetExportQuery): Promise<ParquetExportResult>;
  /**
   * Insert the events of a Parquet file written by `exportParquet()` (same columns), like
   * `insertEvents` (idempotent by `(project, messageId)`, rollups follow). Persons and
   * identities are not in the file: events resolve to persons once the ids are linked again.
   * Present when `capabilities.parquet` is true.
   */
  importParquet?(path: string, options?: ParquetImportOptions): Promise<ParquetImportResult>;
  /** Drop everything of a project. */
  deleteProject(project: string): Promise<void>;

  // multi-writer (ADR 0015)
  /**
   * Run `fn` holding the project's write lock, exclusive across processes: `fn` receives a view
   * of this store to do its work through. On transactional stores (the SQL ones) the view is
   * bound to one transaction, and every write made through it commits (or rolls back, when `fn`
   * throws) together; MongoDB holds a lease (mutual exclusion, no rollback). Writers of other
   * projects are not blocked. Present when `capabilities.identityLocks` is true.
   *
   * Use only the view inside `fn`: on a single-connection database a call on the outer store
   * waits for the transaction that `fn` is running in. The engine wraps each ingest batch's
   * identity steps + insert, and every `persons.delete` / `projects.delete`, in it.
   */
  withProjectLock?<T>(project: string, fn: (store: EventStore) => Promise<T>): Promise<T>;
  /**
   * Idempotent identity repair for stores where writers in different processes can race
   * (ClickHouse) or a crash can leave a half-done step (MongoDB): deletes persons left without
   * identities, re-points or re-creates persons for identities whose person is missing, and
   * counts events that resolve to no person. Safe to run on a schedule while ingesting.
   */
  reconcilePersons?(project: string, options?: ReconcileOptions): Promise<ReconcileResult>;
  /**
   * Recount the project's daily rollups from its events and fix the rows that differ, for stores
   * whose rollups are not updated in the insert's transaction (a crash between the two leaves
   * them stale). Present when `capabilities.rollups` is true on such stores.
   */
  rebuildRollups?(project: string): Promise<RebuildRollupsResult>;
  close?(): Promise<void>;
}

export type { EventType, JsonObject, StoredEvent, Person, Group };

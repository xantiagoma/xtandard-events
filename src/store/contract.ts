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
};

// ─── Shared query pieces ────────────────────────────────────────────────────────────────────

/** Epoch ms or an ISO-8601 string. */
export type TimeInput = number | string;

/** Report bucket size (UTC; `week` = ISO week starting Monday). */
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
}

/** One bucket. `at` is the UTC bucket start (ISO-8601). */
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
  /** On the chosen first-step event. */
  breakdown?: Breakdown;
  /** Applied to every step. */
  where?: Where;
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
}

/** One cohort row. `counts[k]` = members active in period k (k = 0 is the cohort period). */
export interface RetentionCohort {
  /** Cohort period start (UTC ISO-8601). */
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
  /** Drop everything of a project. */
  deleteProject(project: string): Promise<void>;
  close?(): Promise<void>;
}

export type { EventType, JsonObject, StoredEvent, Person, Group };

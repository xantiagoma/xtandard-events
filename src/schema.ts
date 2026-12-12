/**
 * The data model (PLAN.md "Domain model", ADR 0002/0004): Segment messages as they arrive, the
 * immutable stored event, persons, groups (accounts), projects and write keys.
 *
 * Pure types and constants — no runtime dependencies, safe for browsers.
 *
 * @module
 */

/** The six Segment call types. */
export type EventType = "track" | "page" | "screen" | "identify" | "group" | "alias";

/** Every event type, in Segment's order. */
export const EVENT_TYPES: readonly EventType[] = [
  "track",
  "page",
  "screen",
  "identify",
  "group",
  "alias",
];

/**
 * The `event` column for non-`track` calls (a `track` call stores its own event name).
 * Page / screen names go to `properties.name`.
 */
export const SPECIAL_EVENTS = {
  page: "$page",
  screen: "$screen",
  identify: "$identify",
  group: "$group",
  alias: "$alias",
} as const satisfies Record<Exclude<EventType, "track">, string>;

/** Types that count as "any event" in reports (identify / group / alias are bookkeeping). */
export const ACTIVITY_TYPES: readonly EventType[] = ["track", "page", "screen"];

/** A JSON object. */
export type JsonObject = Record<string, unknown>;

// ─── Incoming (Segment spec) ────────────────────────────────────────────────────────────────

/** Fields every Segment message may carry (https://segment.com/docs/connections/spec/common/). */
export interface SegmentCommon {
  type?: EventType;
  messageId?: string;
  anonymousId?: string | null;
  userId?: string | null;
  /** ISO-8601 when the event happened (client clock). */
  timestamp?: string | Date;
  /** ISO-8601 when the client sent the batch (client clock), used for clock-skew correction. */
  sentAt?: string | Date;
  /** Ignored by us (we stamp `receivedAt` from the server clock). */
  receivedAt?: string | Date;
  originalTimestamp?: string | Date;
  context?: JsonObject;
  integrations?: JsonObject;
  /** analytics.js puts the write key in the body. */
  writeKey?: string;
  version?: number;
  [key: string]: unknown;
}

/** `track` — an action. */
export interface TrackMessage extends SegmentCommon {
  type?: "track";
  event: string;
  properties?: JsonObject;
}

/** `page` — a web page view. */
export interface PageMessage extends SegmentCommon {
  type?: "page";
  name?: string;
  category?: string;
  properties?: JsonObject;
}

/** `screen` — a mobile screen view. */
export interface ScreenMessage extends SegmentCommon {
  type?: "screen";
  name?: string;
  category?: string;
  properties?: JsonObject;
}

/** `identify` — who the user is. */
export interface IdentifyMessage extends SegmentCommon {
  type?: "identify";
  traits?: JsonObject;
}

/** `group` — the user belongs to an account. */
export interface GroupMessage extends SegmentCommon {
  type?: "group";
  groupId: string;
  traits?: JsonObject;
}

/** `alias` — `previousId` and `userId` are the same person. */
export interface AliasMessage extends SegmentCommon {
  type?: "alias";
  previousId: string;
}

/** Any Segment message. */
export type SegmentMessage =
  | TrackMessage
  | PageMessage
  | ScreenMessage
  | IdentifyMessage
  | GroupMessage
  | AliasMessage;

// ─── Stored ─────────────────────────────────────────────────────────────────────────────────

/** One stored event: a Segment message after ingest. Never updated (ADR 0004). */
export interface StoredEvent {
  /** ULID assigned at ingest. */
  id: string;
  project: string;
  /** Segment `messageId` (or a deterministic hash when absent): unique per project. */
  messageId: string;
  type: EventType;
  /** `track`: the event name; other types: {@link SPECIAL_EVENTS}. */
  event: string;
  /** `userId ?? anonymousId` (alias: `userId`): what identity resolves. */
  distinctId: string;
  userId: string | null;
  anonymousId: string | null;
  /** The account the event belongs to (ADR 0004 §4), or `null`. */
  groupId: string | null;
  /** When it happened, epoch ms, clock-skew corrected (ADR 0006 §5). */
  timestamp: number;
  /** When the server received it, epoch ms. */
  receivedAt: number;
  /** The client's `sentAt`, epoch ms, when given. */
  sentAt: number | null;
  /** `track` / `page` / `screen` properties (`page` / `screen`: `name`, `category` included). */
  properties: JsonObject;
  /** `identify` / `group` traits; `null` for other types. */
  traits: JsonObject | null;
  /** Segment `context` without the raw IP (ADR 0006 §7). */
  context: JsonObject;
  /** The IP per the project's `ipMode`: hashed, raw, or `null`. */
  ip: string | null;
  country: string | null;
  region: string | null;
  city: string | null;
  /** A kept bot event (`bots: "keep"`); reports never count these. */
  bot: boolean;
}

/** A person: the identities merged into one human (ADR 0004). */
export interface Person {
  id: string;
  project: string;
  /** Every distinct id currently mapped to this person, oldest first. */
  distinctIds: string[];
  traits: JsonObject;
  /** Has a `userId` (or was identified); identified persons are never merged implicitly. */
  identified: boolean;
  /** Epoch ms of the earliest event (retention cohorts read it). */
  firstSeen: number;
  /** Epoch ms of the latest event. */
  lastSeen: number;
  /** Account ids the person belongs to, most recent first. */
  groups: string[];
}

/** A row in person lists. */
export type PersonSummary = Omit<Person, "groups"> & { groups?: string[] };

/** An account (a Segment group). */
export interface Group {
  id: string;
  project: string;
  traits: JsonObject;
  firstSeen: number;
  lastSeen: number;
  memberCount: number;
}

/** A row in group lists. */
export type GroupSummary = Group;

// ─── Config (kit KV storage, ADR 0002) ──────────────────────────────────────────────────────

/** What happens to the client IP (ADR 0006 §7). */
export type IpMode = "hash" | "drop" | "keep";

/** What happens to bot traffic (ADR 0006 §6). */
export type BotMode = "drop" | "keep";

/**
 * Whether account data sent with a write key (HTTP ingest) is trusted: `"trust"` (default,
 * Segment's model) or `"ignore"` — `context.groupId` is ignored and `group` calls are dropped, so
 * a public (browser) write key can't put events or members into another account. In-process
 * calls are always trusted.
 */
export type ClientGroupsMode = "trust" | "ignore";

/** A project: one source of events (an app, a tenant). */
export interface Project {
  /** `[a-z0-9][a-z0-9_-]{0,62}`. */
  id: string;
  name: string;
  ipMode: IpMode;
  botMode: BotMode;
  /** Account data from write-key ingest. Absent means `"trust"`. */
  clientGroups?: ClientGroupsMode;
  /**
   * The IANA time zone reports bucket by when a query names none (ADR 0014): local days and ISO
   * weeks, DST-aware. Default `"UTC"`.
   */
  timezone: string;
  /** Declared in code (`createEvents({ projects })`): read-only in the panel. */
  static?: boolean;
  createdAt: string;
  updatedAt: string;
}

/** A write key: Segment's per-source credential, mapped to one project. */
export interface WriteKey {
  /** `wk_` + 32 url-safe characters (static keys may be any non-empty string). */
  key: string;
  project: string;
  label: string;
  createdAt: string;
  revokedAt: string | null;
}

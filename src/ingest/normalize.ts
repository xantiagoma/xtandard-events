/**
 * Normalize one Segment message (https://segment.com/docs/connections/spec/) into the fields a
 * stored event needs, or a rejection. Pure apart from hashing (Web Crypto).
 *
 * - **Type**: the route's type (`/v1/track`) wins, else the message's `type`.
 * - **Required fields**: `userId` or `anonymousId` on every call; `event` on `track`; `groupId`
 *   on `group`; `previousId` and `userId` on `alias`. Ids may be strings or finite numbers
 *   (coerced), at most 200 characters.
 * - **distinctId** = `userId ?? anonymousId`.
 * - **page / screen**: top-level `name` / `category` are copied into `properties`; **alias**:
 *   `previousId` is copied into `properties.previousId` (so an export replays the merge).
 * - **messageId**: the message's. Without one, a message that carries a client timestamp
 *   (`timestamp` / `originalTimestamp`) gets `h_` + 32 hex of a SHA-256 over the canonical message
 *   (without `sentAt`, `receivedAt`, `writeKey`, `context.ip`), so retries of it dedupe; a message
 *   with neither gets a random ULID (two such messages are two events, as in Segment's HTTP API).
 * - **Size**: a message over 32 KB (UTF-8 JSON) is rejected (`too_large`).
 * - **Clock skew** (ADR 0006 §5): with a `sentAt` (message or batch) and a client timestamp
 *   (`originalTimestamp ?? timestamp`), `timestamp = receivedAt − (sentAt − clientTimestamp)`
 *   and the client value is kept in `context.originalTimestamp`; without `sentAt` the given
 *   timestamp is used as is (server SDKs, imports). Timestamps more than 1 h in the future, and
 *   skew-corrected ones before 1970 or more than 10 years before `receivedAt`, are clamped to
 *   `receivedAt`. Times outside the `Date` range are rejected (`invalid`).
 * - **context**: the batch `context` under the message's; `context.ip` is removed from it (it is
 *   the event's client IP, handled per the project's `ipMode`).
 *
 * @module
 */

import {
  canonicalStringify,
  createIdGenerator,
  type CanonicalInput,
} from "@xtandard/kit/util/core";
import { sha256Hex } from "./ip.ts";
import { MAX_MESSAGE_BYTES, type IngestRejectionCode } from "./types.ts";
import { EVENT_TYPES, SPECIAL_EVENTS, type EventType, type JsonObject } from "../schema.ts";

/** Longest id (`userId`, `anonymousId`, `groupId`, `previousId`, `messageId`) accepted. */
export const MAX_ID_LENGTH = 200;
/** Longest `track` event name accepted. */
export const MAX_EVENT_NAME_LENGTH = 200;
/** How far in the future a timestamp may be before it is clamped to `receivedAt`. */
export const MAX_FUTURE_MS = 60 * 60 * 1000;
/**
 * How far before `receivedAt` a skew-corrected timestamp may land before it is clamped to
 * `receivedAt` (10 years). Timestamps given without `sentAt` (imports) are not bounded.
 */
export const MAX_SKEW_PAST_MS = 10 * 365.25 * 86_400_000;

/** Request-level inputs of {@link normalizeMessage}. */
export interface NormalizeContext {
  /** Server receive time, epoch ms. */
  receivedAt: number;
  /** The route's call type; overrides the message's `type`. */
  type?: EventType;
  /** Batch-level `sentAt`. */
  sentAt?: string | Date | number;
  /** Batch-level `context`, under the message's. */
  context?: JsonObject;
  /** The request IP (used when the message has no `context.ip`). */
  ip?: string;
  /** The request user agent (used when the message has no `context.userAgent`). */
  userAgent?: string;
}

/** A message ready to become a stored event (project-level steps still to run). */
export interface NormalizedMessage {
  type: EventType;
  event: string;
  messageId: string;
  distinctId: string;
  userId: string | null;
  anonymousId: string | null;
  /** `alias`: the id merged into `userId`. */
  previousId: string | null;
  /** `group`: the call's `groupId`. */
  groupId: string | null;
  /** `context.groupId`, when given. */
  contextGroupId: string | null;
  timestamp: number;
  receivedAt: number;
  sentAt: number | null;
  properties: JsonObject;
  traits: JsonObject | null;
  /** Without `ip`. */
  context: JsonObject;
  /** `context.ip ?? request ip`. */
  ip: string | null;
  /** `context.userAgent ?? request user agent`. */
  userAgent: string | null;
}

/** The outcome of {@link normalizeMessage}. */
export type NormalizeResult =
  | { ok: true; message: NormalizedMessage }
  | { ok: false; code: IngestRejectionCode; reason: string; messageId?: string };

const isObject = (v: unknown): v is JsonObject =>
  typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Date);

/** The largest epoch-ms magnitude a `Date` can hold (±100,000,000 days around 1970). */
export const MAX_TIME_MS = 8.64e15;

const inRange = (ms: number): number =>
  Number.isFinite(ms) && Math.abs(ms) <= MAX_TIME_MS ? ms : Number.NaN;

/**
 * Parse a Segment time: ISO string, `Date` or epoch ms. `undefined` when absent, `NaN` when bad
 * or outside the `Date` range (±{@link MAX_TIME_MS}).
 */
export function parseTime(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (value instanceof Date) return inRange(value.getTime());
  if (typeof value === "number") return inRange(value);
  if (typeof value === "string") return inRange(Date.parse(value));
  return Number.NaN;
}

type IdResult = { ok: true; value: string | null } | { ok: false; reason: string };

function readId(raw: Record<string, unknown>, field: string): IdResult {
  const value = raw[field];
  if (value === undefined || value === null || value === "") return { ok: true, value: null };
  if (typeof value === "number" && Number.isFinite(value))
    return { ok: true, value: String(value) };
  if (typeof value !== "string") return { ok: false, reason: `${field} must be a string` };
  if (value.trim() === "") return { ok: true, value: null };
  if (value.length > MAX_ID_LENGTH) {
    return { ok: false, reason: `${field} is longer than ${MAX_ID_LENGTH} characters` };
  }
  return { ok: true, value };
}

/** UTF-8 byte length of a string. */
export const byteLength = (s: string): number => new TextEncoder().encode(s).length;

const reject = (
  code: IngestRejectionCode,
  reason: string,
  messageId?: string | null,
): NormalizeResult =>
  messageId ? { ok: false, code, reason, messageId } : { ok: false, code, reason };

const RESERVED_NAMES = new Set<string>(Object.values(SPECIAL_EVENTS));

const randomIds = createIdGenerator({ format: "ulid", prefixes: ["m"] });

/** Normalize one raw message. Never throws: anything unexpected is an `invalid` rejection. */
export async function normalizeMessage(
  raw: unknown,
  ctx: NormalizeContext,
): Promise<NormalizeResult> {
  try {
    return await normalizeUnsafe(raw, ctx);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    let messageId: string | null = null;
    try {
      if (isObject(raw) && typeof raw.messageId === "string") messageId = raw.messageId;
    } catch {
      // A hostile getter: no id to report.
    }
    return reject("invalid", `message could not be read: ${reason}`, messageId);
  }
}

async function normalizeUnsafe(raw: unknown, ctx: NormalizeContext): Promise<NormalizeResult> {
  if (!isObject(raw)) return reject("invalid", "message must be an object");
  const givenMessageId = typeof raw.messageId === "string" ? raw.messageId : null;

  let json: string;
  try {
    json = JSON.stringify(raw);
  } catch {
    return reject("invalid", "message is not JSON-serializable", givenMessageId);
  }
  if (byteLength(json) > MAX_MESSAGE_BYTES) {
    return reject("too_large", "message is larger than 32 KB", givenMessageId);
  }

  const type = (ctx.type ?? raw.type) as EventType | undefined;
  if (!type || !EVENT_TYPES.includes(type)) {
    return reject(
      "invalid",
      raw.type === undefined ? "type is required" : `unknown type ${JSON.stringify(raw.type)}`,
      givenMessageId,
    );
  }

  const ids: Record<string, string | null> = {};
  for (const field of ["userId", "anonymousId", "messageId", "groupId", "previousId"]) {
    const r = readId(raw, field);
    if (!r.ok) return reject("invalid", r.reason, givenMessageId);
    ids[field] = r.value;
  }
  const userId = ids.userId ?? null;
  const anonymousId = ids.anonymousId ?? null;
  const groupId = ids.groupId ?? null;
  const previousId = ids.previousId ?? null;
  const messageIdIn = ids.messageId ?? null;

  if (!userId && !anonymousId) {
    return reject("invalid", "userId or anonymousId is required", messageIdIn);
  }

  let event: string;
  if (type === "track") {
    if (typeof raw.event !== "string" || raw.event.trim() === "") {
      return reject("invalid", "event is required for track", messageIdIn);
    }
    if (raw.event.length > MAX_EVENT_NAME_LENGTH) {
      return reject(
        "invalid",
        `event is longer than ${MAX_EVENT_NAME_LENGTH} characters`,
        messageIdIn,
      );
    }
    if (RESERVED_NAMES.has(raw.event)) {
      return reject("invalid", `event name ${raw.event} is reserved`, messageIdIn);
    }
    event = raw.event;
  } else {
    event = SPECIAL_EVENTS[type];
  }
  if (type === "group" && !groupId) {
    return reject("invalid", "groupId is required for group", messageIdIn);
  }
  if (type === "alias" && (!previousId || !userId)) {
    return reject("invalid", "previousId and userId are required for alias", messageIdIn);
  }

  for (const field of ["properties", "traits", "context"]) {
    if (raw[field] !== undefined && raw[field] !== null && !isObject(raw[field])) {
      return reject("invalid", `${field} must be an object`, messageIdIn);
    }
  }

  // Times.
  const ts = parseTime(raw.timestamp);
  const original = parseTime(raw.originalTimestamp);
  const sent = parseTime(raw.sentAt ?? ctx.sentAt);
  for (const [name, value] of [
    ["timestamp", ts],
    ["originalTimestamp", original],
    ["sentAt", sent],
  ] as const) {
    if (value !== undefined && Number.isNaN(value)) {
      return reject("invalid", `${name} is not a valid date`, messageIdIn);
    }
  }
  const receivedAt = ctx.receivedAt;
  const context: JsonObject = { ...ctx.context, ...(raw.context as JsonObject | undefined) };
  const clientTs = original ?? ts;
  let timestamp: number;
  if (sent !== undefined && clientTs !== undefined) {
    timestamp = receivedAt - (sent - clientTs);
    context.originalTimestamp = new Date(clientTs).toISOString();
    // A wild sentAt can push the corrected time anywhere: before 1970, or more than 10 years
    // back, is not a real event time.
    if (timestamp < 0 || timestamp < receivedAt - MAX_SKEW_PAST_MS) timestamp = receivedAt;
  } else {
    timestamp = clientTs ?? receivedAt;
  }
  if (timestamp > receivedAt + MAX_FUTURE_MS) timestamp = receivedAt;
  timestamp = Math.round(timestamp);

  // Context: the IP leaves it.
  const contextIp = typeof context.ip === "string" && context.ip ? context.ip : null;
  delete context.ip;
  const userAgent =
    typeof context.userAgent === "string" && context.userAgent
      ? context.userAgent
      : ctx.userAgent || null;
  const contextGroupId =
    typeof context.groupId === "string" && context.groupId
      ? context.groupId
      : typeof context.groupId === "number"
        ? String(context.groupId)
        : null;

  const properties: JsonObject = { ...(raw.properties as JsonObject | undefined) };
  if (type === "page" || type === "screen") {
    if (typeof raw.name === "string" && raw.name) properties.name = raw.name;
    if (typeof raw.category === "string" && raw.category) properties.category = raw.category;
  }
  // Kept on the stored event so an export can be replayed (the merge itself lives in identities).
  if (type === "alias") properties.previousId = previousId;
  const traits =
    type === "identify" || type === "group" ? { ...(raw.traits as JsonObject | undefined) } : null;

  let messageId = messageIdIn;
  if (!messageId && clientTs === undefined) {
    // No client timestamp: nothing tells a retry from a second occurrence, so never dedupe.
    messageId = randomIds.newId("m").slice(2);
  } else if (!messageId) {
    const { sentAt: _s, receivedAt: _r, writeKey: _w, messageId: _m, ...rest } = raw;
    // Never hash the client IP: the other inputs are stored, so the IP could be brute-forced
    // back out of the id although the project's ipMode drops or hashes it (I1).
    if (isObject(rest.context)) {
      const { ip: _ip, ...contextRest } = rest.context;
      if (Object.keys(contextRest).length) rest.context = contextRest;
      else delete rest.context;
    }
    messageId = `h_${(await sha256Hex(canonicalStringify(JSON.parse(JSON.stringify({ ...rest, type })) as CanonicalInput))).slice(0, 32)}`;
  }

  return {
    ok: true,
    message: {
      type,
      event,
      messageId,
      distinctId: (type === "alias" ? userId : (userId ?? anonymousId)) as string,
      userId,
      anonymousId,
      previousId: type === "alias" ? previousId : null,
      groupId: type === "group" ? groupId : null,
      contextGroupId,
      timestamp,
      receivedAt,
      sentAt: sent ?? null,
      properties,
      traits,
      context,
      ip: contextIp ?? ctx.ip ?? null,
      userAgent,
    },
  };
}

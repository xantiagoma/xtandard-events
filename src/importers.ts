/**
 * Importers: turn other tools' event dumps into Segment messages for `events.ingest()` (the CLI's
 * `import` command uses them; so can your own scripts).
 *
 * - **Segment** ({@link fromSegment}): Segment's JSON exports (S3 / "raw data" destinations,
 *   `analytics-node` logs) are messages already — passed through (an `alias` without
 *   `previousId` takes `properties.previousId`, as `@xtandard/events` exports store it). Warehouse rows (`tracks`,
 *   `pages`, `identifies` tables: snake_case columns such as `user_id`, `anonymous_id`,
 *   `event_text`, `context_page_path`) are mapped back: known columns to fields, `context_*` to
 *   `context`, the rest to `properties` (or `traits` for identifies).
 * - **Jitsu** ({@link fromJitsu}): Jitsu 2 events are Segment-shaped (passed through); Jitsu
 *   classic events (`event_type`, `eventn_ctx_event_id`, `user.anonymous_id`, `utc_time`,
 *   `page_title`, `url`…) are mapped to `page` / `identify` / `track`.
 *
 * Both keep a `messageId` (the source's id) so re-running an import is idempotent.
 *
 * @module
 */

import type { EventType, JsonObject } from "./schema.ts";

const isObject = (v: unknown): v is JsonObject =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const TYPES = new Set<string>(["track", "page", "screen", "identify", "group", "alias"]);

const str = (v: unknown): string | undefined =>
  typeof v === "string" && v !== "" ? v : typeof v === "number" ? String(v) : undefined;

/** Set `path` (`a.b.c`) in `target`. */
function setPath(target: JsonObject, path: string[], value: unknown): void {
  let node = target;
  for (const key of path.slice(0, -1)) {
    if (!isObject(node[key])) node[key] = {};
    node = node[key] as JsonObject;
  }
  node[path.at(-1)!] = value;
}

/** Columns of a Segment warehouse row that are message fields, not properties. */
const WAREHOUSE_FIELDS = new Set([
  "id",
  "message_id",
  "type",
  "event",
  "event_text",
  "user_id",
  "anonymous_id",
  "group_id",
  "previous_id",
  "timestamp",
  "original_timestamp",
  "sent_at",
  "received_at",
  "uuid_ts",
  "loaded_at",
  "name",
  "category",
]);

/** Context columns of a warehouse row that hold nested objects (`context_page_path`). */
const CONTEXT_GROUPS = ["page", "library", "campaign", "device", "os", "app", "screen", "network"];

function contextPath(column: string): string[] {
  const rest = column.slice("context_".length);
  for (const group of CONTEXT_GROUPS) {
    if (rest.startsWith(`${group}_`)) return [group, rest.slice(group.length + 1)];
  }
  return [rest.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())];
}

/**
 * One Segment record → a Segment message. Messages (they have a `type`) pass through; warehouse
 * rows are mapped (see the module docs). `type` forces the call type of rows without one (default
 * `track` when the row has an event, else `identify`).
 */
export function fromSegment(record: unknown, type?: EventType): JsonObject | null {
  if (!isObject(record)) return null;
  const looksLikeMessage =
    "userId" in record ||
    "anonymousId" in record ||
    "messageId" in record ||
    ("type" in record && !("user_id" in record) && !("anonymous_id" in record));
  if (looksLikeMessage) {
    const message: JsonObject = type && !record.type ? { ...record, type } : { ...record };
    // Our own exports keep an alias's previousId in properties.previousId.
    if (
      message.type === "alias" &&
      message.previousId === undefined &&
      isObject(message.properties) &&
      str(message.properties.previousId)
    ) {
      message.previousId = str(message.properties.previousId);
    }
    return message;
  }
  const rowType =
    type ??
    (typeof record.type === "string" && TYPES.has(record.type)
      ? (record.type as EventType)
      : record.event_text !== undefined || record.event !== undefined
        ? "track"
        : "identify");
  const message: JsonObject = { type: rowType };
  const messageId = str(record.message_id) ?? str(record.id);
  if (messageId) message.messageId = messageId;
  const userId = str(record.user_id);
  if (userId) message.userId = userId;
  const anonymousId = str(record.anonymous_id);
  if (anonymousId) message.anonymousId = anonymousId;
  const event = str(record.event_text) ?? str(record.event);
  if (rowType === "track" && event) message.event = event;
  if (rowType === "group" && str(record.group_id)) message.groupId = str(record.group_id);
  if (rowType === "alias" && str(record.previous_id)) message.previousId = str(record.previous_id);
  if ((rowType === "page" || rowType === "screen") && str(record.name)) message.name = record.name;
  if ((rowType === "page" || rowType === "screen") && str(record.category)) {
    message.category = record.category;
  }
  const ts = record.original_timestamp ?? record.timestamp;
  if (ts !== undefined && ts !== null) message.timestamp = ts;
  const context: JsonObject = {};
  const bag: JsonObject = {};
  for (const [column, value] of Object.entries(record)) {
    if (value === null || value === undefined || WAREHOUSE_FIELDS.has(column)) continue;
    if (column.startsWith("context_")) setPath(context, contextPath(column), value);
    else bag[column] = value;
  }
  if (Object.keys(context).length) message.context = context;
  if (Object.keys(bag).length) {
    message[rowType === "identify" || rowType === "group" ? "traits" : "properties"] = bag;
  }
  return message;
}

/** Jitsu classic fields that are not properties. */
const JITSU_FIELDS = new Set([
  "event_type",
  "eventn_ctx",
  "eventn_ctx_event_id",
  "event_id",
  "user",
  "utc_time",
  "_timestamp",
  "local_tz_offset",
  "src",
  "api_key",
  "source_ip",
  "user_agent",
  "user_language",
  "url",
  "page_title",
  "doc_path",
  "doc_host",
  "doc_search",
  "doc_encoding",
  "referer",
  "screen_resolution",
  "vp_size",
  "ids",
  "utm",
  "click_id",
  "parsed_ua",
  "location",
]);

/**
 * One Jitsu event → a Segment message. Jitsu 2 (Segment-shaped, has `type`) passes through;
 * Jitsu classic is mapped: `pageview` / `page` → `page`, `identify` / `user_identify` →
 * `identify`, anything else → `track` named by `event_type`.
 */
export function fromJitsu(record: unknown): JsonObject | null {
  if (!isObject(record)) return null;
  if (typeof record.type === "string" && TYPES.has(record.type)) return { ...record };
  const ctx = isObject(record.eventn_ctx) ? record.eventn_ctx : {};
  const flat = { ...ctx, ...record };
  const eventType = str(flat.event_type) ?? "event";
  const type: EventType =
    eventType === "pageview" || eventType === "page"
      ? "page"
      : eventType === "identify" || eventType === "user_identify"
        ? "identify"
        : "track";
  const user = isObject(flat.user) ? flat.user : {};
  const message: JsonObject = { type };
  const messageId = str(flat.eventn_ctx_event_id) ?? str(flat.event_id);
  if (messageId) message.messageId = messageId;
  const userId = str(user.id) ?? str(user.internal_id) ?? str(user.email);
  if (userId) message.userId = userId;
  const anonymousId = str(user.anonymous_id) ?? str(user.hashed_anonymous_id);
  if (anonymousId) message.anonymousId = anonymousId;
  if (type === "track") message.event = eventType;
  const ts = flat.utc_time ?? flat._timestamp;
  if (ts !== undefined) message.timestamp = ts;
  const context: JsonObject = {};
  const page: JsonObject = {};
  if (str(flat.url)) page.url = flat.url;
  if (str(flat.page_title)) page.title = flat.page_title;
  if (str(flat.doc_path)) page.path = flat.doc_path;
  if (str(flat.doc_search)) page.search = flat.doc_search;
  if (str(flat.referer)) page.referrer = flat.referer;
  if (Object.keys(page).length) context.page = page;
  if (str(flat.user_agent)) context.userAgent = flat.user_agent;
  if (str(flat.user_language)) context.locale = flat.user_language;
  if (str(flat.source_ip)) context.ip = flat.source_ip;
  if (isObject(flat.utm)) {
    const campaign: JsonObject = {};
    for (const [k, v] of Object.entries(flat.utm)) campaign[k === "campaign" ? "name" : k] = v;
    context.campaign = campaign;
  }
  context.library = { name: "jitsu-classic-import" };
  message.context = context;
  const bag: JsonObject = {};
  for (const [k, v] of Object.entries(record)) {
    if (!JITSU_FIELDS.has(k) && v !== undefined) bag[k] = v;
  }
  if (type === "page") {
    if (str(flat.page_title)) message.name = flat.page_title;
    message.properties = { ...page, ...bag };
  } else if (type === "identify") {
    const { id: _i, anonymous_id: _a, hashed_anonymous_id: _h, ...traits } = user;
    message.traits = { ...traits, ...bag };
  } else {
    message.properties = bag;
  }
  return message;
}

/**
 * Parse an export file's text: a JSON array, a `{ batch: [...] }` object, a single object, or
 * NDJSON (one JSON value per line; blank lines skipped). Throws on a malformed line with its
 * number.
 */
export function parseRecords(text: string): unknown[] {
  const trimmed = text.trim();
  if (trimmed === "") return [];
  if (trimmed.startsWith("[")) return JSON.parse(trimmed) as unknown[];
  if (trimmed.startsWith("{") && !trimmed.includes("\n")) {
    const one = JSON.parse(trimmed) as unknown;
    return isObject(one) && Array.isArray(one.batch) ? one.batch : [one];
  }
  if (trimmed.startsWith("{")) {
    try {
      const whole = JSON.parse(trimmed) as unknown;
      if (isObject(whole)) return Array.isArray(whole.batch) ? whole.batch : [whole];
    } catch {
      // NDJSON
    }
  }
  const out: unknown[] = [];
  for (const [i, line] of trimmed.split(/\r?\n/).entries()) {
    if (line.trim() === "") continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      throw new Error(`Line ${i + 1} is not valid JSON`);
    }
  }
  return out;
}

/**
 * Webhooks bridge (ADR 0010): fan stored events out to your customers' (or your own) endpoints
 * through `@xtandard/webhooks` (or anything with a compatible `publish`) — a destinations
 * feature without a destinations product.
 *
 * - `after("ingest")` → one `events.tracked` per stored event (payload: the stored event),
 *   filtered by event name (or a predicate). Bot events are skipped unless `includeBots`.
 * - **Destinations** (`destinations: [...]`): each its own stream of stored events — filtered by
 *   names, call types, `where` (the reports' filter grammar) and deterministic sampling,
 *   formatted as the stored event or a Segment message, transformed, and published one per
 *   event or in Segment-style batches (`events.batch`).
 * - Identity, data-rights and config `after` events → `events.person_merged`,
 *   `events.person_deleted`, `events.project_created`, `events.key_revoked`, … (payloads carry
 *   ids and counts, never a person's events or traits, never a whole write key).
 *
 * The `webhooks` parameter is structural ({@link WebhooksPublisherLike}); this module imports
 * nothing from `@xtandard/webhooks`. Register {@link EVENTS_EVENT_TYPES} in the webhooks catalog
 * (it requires known event types by default).
 *
 * @example
 * ```ts
 * import { createWebhooksCore } from "@xtandard/webhooks/core";
 * import { EVENTS_EVENT_TYPES, webhooksHooks } from "@xtandard/events/bridges/webhooks";
 *
 * const webhooks = createWebhooksCore({ storage });
 * for (const t of EVENTS_EVENT_TYPES) await webhooks.upsertEventType(t);
 *
 * const events = createEvents({
 *   store,
 *   hooks: webhooksHooks(webhooks, {
 *     application: "my-app",
 *     events: ["Signed Up", "Order Completed"], // only these are forwarded as events.tracked
 *   }),
 * });
 * ```
 *
 * @module bridges/webhooks
 */

import type { AfterEvent, AfterEventType, EventsHooks } from "../hooks/contract.ts";
import { compileWhere, filterPredicate } from "../reports/fields.ts";
import type { EventType, StoredEvent } from "../schema.ts";
import type { Where } from "../store/contract.ts";
import { EVENT_NAMES, maskKey, projectOf, toJson, type EventsEventName } from "./events.ts";
import { toSegmentMessage } from "./segment.ts";

/** A JSON value (structural subset of `@xtandard/webhooks`'s payload). */
export type WebhooksJsonValue =
  | string
  | number
  | boolean
  | null
  | WebhooksJsonValue[]
  | { [key: string]: WebhooksJsonValue };

/** What the bridge passes to `webhooks.publish` (structural subset of `@xtandard/webhooks`'s `PublishInput`). */
export interface WebhooksPublishInputLike {
  eventType: string;
  payload: WebhooksJsonValue;
  timestamp?: string;
  idempotencyKey?: string;
}

/** Anything with an `@xtandard/webhooks`-compatible `publish`. */
export interface WebhooksPublisherLike {
  publish(application: string, input: WebhooksPublishInputLike): Promise<unknown>;
}

/** Event types this bridge publishes (for the webhooks catalog: `upsertEventType`). */
export const EVENTS_EVENT_TYPES: ReadonlyArray<{
  name: string;
  description: string;
  groupName: string;
}> = (
  [
    ["tracked", "An event was stored (payload: the stored event)."],
    ["batch", "Stored events, batched (payload: { batch: [...events], sentAt })."],
    ["person_merged", "Two persons were merged into one (identify / alias)."],
    [
      "person_merge_refused",
      "A merge was refused: both persons are identified, or a hook denied it.",
    ],
    ["person_deleted", "A person and all their events were erased (GDPR)."],
    ["person_exported", "A person's data was exported (GDPR access)."],
    ["project_created", "A project was created."],
    ["project_updated", "A project's settings changed."],
    ["project_deleted", "A project and all its data were deleted."],
    ["key_created", "A write key was created."],
    ["key_revoked", "A write key was revoked."],
  ] satisfies [EventsEventName, string][]
).map(([name, description]) => ({ name: `events.${name}`, description, groupName: "Events" }));

/** Where a stored event goes: the application of the hook event, per stored event. */
export type WebhooksApplication = string | ((event: AfterEvent, stored?: StoredEvent) => string);

/** A JSON value or nothing (a transform dropping the event). */
type MaybePayload = WebhooksJsonValue | null | undefined;

/**
 * One destination: a filtered, optionally transformed and batched stream of stored events,
 * published to `@xtandard/webhooks` under its own event type (endpoints subscribe to it).
 */
export interface WebhooksDestination {
  /** Names the destination in idempotency keys and errors (`a-z A-Z 0-9 . _ -`). */
  name: string;
  /** Override the hooks' `application` for this destination. */
  application?: WebhooksApplication;
  /**
   * The published event type. Default `events.tracked` (one message per event) or `events.batch`
   * (`batch` set). Register a custom one in the webhooks catalog.
   */
  eventType?: string;
  /** Event names (`"Signed Up"`, `"$page"`, …) or a predicate. Default: every stored event. */
  events?: readonly string[] | ((event: StoredEvent) => boolean);
  /** Call types (`track`, `page`, `screen`, `identify`, `group`, `alias`). Default: all. */
  types?: readonly EventType[];
  /**
   * Property filters (`@xtandard/lib/filters` column filters, the reports' `where` grammar):
   * `[{ field: "properties.plan", filter: { kind: "text", operator: "eq", value: "pro" } }]`.
   * Validated when the hooks are built.
   */
  where?: Where;
  /**
   * Forward this share of the events, `0`–`1`. Deterministic (a hash of the destination name and
   * the `sampleBy` key), so a re-delivered batch samples the same events. Default `1`.
   */
  sample?: number;
  /**
   * What sampling keeps together: `"distinctId"` (default) keeps or drops a user's whole
   * stream, `"messageId"` samples events independently.
   */
  sampleBy?: "distinctId" | "messageId";
  /** Forward kept bot events (`bots: { mode: "keep" }`). Default `false`. */
  includeBots?: boolean;
  /**
   * The payload shape: `"stored"` (default, the `StoredEvent` as JSON) or `"segment"` (a Segment
   * spec message, see `toSegmentMessage`).
   */
  format?: "stored" | "segment";
  /**
   * Reshape or drop the payload (after `format`): return the payload to publish, or
   * `null` / `undefined` to skip the event. May be async (enrichment).
   */
  transform?: (
    payload: WebhooksJsonValue,
    event: StoredEvent,
  ) => MaybePayload | Promise<MaybePayload>;
  /**
   * Publish the ingest batch's events as `{ batch: [...payloads], sentAt }` messages (Segment's
   * batch shape) instead of one message per event: `true`, or limits per message. Default off.
   */
  batch?: boolean | WebhooksBatchOptions;
}

/** Limits of one batch message. */
export interface WebhooksBatchOptions {
  /** Events per message. Default 100. */
  maxSize?: number;
  /**
   * Serialized payload bytes per message. Default 240 000 (under `@xtandard/webhooks`'s 256 KiB
   * publish limit). A single event over it is published alone.
   */
  maxBytes?: number;
}

/** Options for {@link webhooksHooks}. */
export interface WebhooksHooksOptions {
  /**
   * The webhooks application to publish to: a fixed key (your app), or one per event — e.g. the
   * account a tracked event belongs to (`(_, stored) => stored?.groupId ?? "internal"`), so each
   * customer receives its own events. `stored` is set for stored events.
   */
  application: WebhooksApplication;
  /**
   * Which stored events become `events.tracked` (the default destination, used when
   * `destinations` is not set): event names (`"Signed Up"`, `"$page"`, …) or a predicate.
   * Default: every stored event.
   */
  events?: readonly string[] | ((event: StoredEvent) => boolean);
  /** Forward kept bot events to the default destination. Default `false`. */
  includeBots?: boolean;
  /**
   * Destinations: each a filtered (names, call types, `where`, sampling), transformed and
   * optionally batched stream of stored events. Replaces the default destination (`events`,
   * `includeBots`). `[]` publishes no stored events (engine changes only).
   */
  destinations?: readonly WebhooksDestination[];
  /** Only publish these hook event types. Default: all (`ingest` → the destinations). */
  types?: readonly AfterEventType[];
  /** Event type prefix. Default `"events."`; change it together with the registered types. */
  eventPrefix?: string;
}

const SAFE_KEY = /^[a-zA-Z0-9._-]{1,256}$/;

/**
 * An `@xtandard/webhooks` idempotency key (`a-z A-Z 0-9 . _ -`, up to 256 chars) for `key`. A
 * safe key is used as is; any other gets a 16-hex hash of the raw key after its sanitized prefix,
 * so `"a b"` and `"a_b"`, non-ASCII ids, or long keys sharing a prefix never collide (a collision
 * would drop the second delivery as a duplicate).
 */
const safeKey = (key: string): string =>
  SAFE_KEY.test(key)
    ? key
    : `${key.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 256 - 17)}.${idsHash([key])}`;

/** The payload and the idempotency suffix of a non-ingest event. */
function describe(event: Exclude<AfterEvent, { type: "ingest" }>): {
  payload: WebhooksJsonValue;
  what: string;
} {
  switch (event.type) {
    case "person.merge":
    case "person.merge_refused":
      return {
        payload: toJson({
          project: event.project,
          from: event.from,
          into: event.into,
          reason: event.reason,
          distinctIds: event.distinctIds,
        }),
        what: `${event.from}.${event.into}`,
      };
    case "person.delete":
      return {
        payload: toJson({
          project: event.project,
          personId: event.personId,
          result: event.result,
          actor: event.actor?.id ?? null,
        }),
        what: event.personId,
      };
    case "person.export":
      return {
        payload: toJson({
          project: event.project,
          personId: event.personId,
          events: event.events,
          actor: event.actor?.id ?? null,
        }),
        what: event.personId,
      };
    case "project.create":
    case "project.update":
    case "project.delete": {
      const { id, name, ipMode, botMode, createdAt, updatedAt } = event.project;
      return {
        payload: toJson({
          project: { id, name, ipMode, botMode, createdAt, updatedAt },
          actor: event.actor?.id ?? null,
        }),
        what: id,
      };
    }
    case "key.create":
    case "key.revoke": {
      const { project, label, createdAt, revokedAt } = event.key;
      const key = maskKey(event.key.key);
      return {
        payload: toJson({
          key: { key, project, label, createdAt, revokedAt },
          actor: event.actor?.id ?? null,
        }),
        what: key,
      };
    }
    case "cohort.create":
    case "cohort.update":
    case "cohort.delete": {
      // Never the filter: its values may hold trait data (e.g. an email).
      const { id, project, name, createdAt, updatedAt } = event.cohort;
      return {
        payload: toJson({
          cohort: { id, project, name, createdAt, updatedAt },
          actor: event.actor?.id ?? null,
        }),
        what: `${project}.${id}.${updatedAt}`,
      };
    }
  }
}

/**
 * `after` hooks that publish stored events and engine changes as webhooks. Idempotency keys name
 * the change (`events.tracked.<project>.<messageId>`, …), so a re-delivered hook or a re-ingested
 * batch dedupes. A failed publish doesn't stop the rest of the batch; the failures are rethrown
 * together and reported by the engine's hook runner (`onHookError`) — ingest is never undone.
 */
export function webhooksHooks(
  webhooks: WebhooksPublisherLike,
  options: WebhooksHooksOptions,
): EventsHooks {
  const prefix = options.eventPrefix ?? "events.";
  const only = options.types ? new Set<AfterEventType>(options.types) : undefined;
  const appOf = applicationOf(options.application);
  // The default destination keeps 0.1's idempotency keys (`events.tracked.<project>.<messageId>`).
  const destinations = (
    options.destinations ?? [
      {
        name: "",
        ...(options.events ? { events: options.events } : {}),
        ...(options.includeBots ? { includeBots: true } : {}),
      },
    ]
  ).map((d) => compileDestination(d, prefix, appOf));

  return {
    async after(event) {
      if (only && !only.has(event.type)) return;
      if (event.type !== "ingest") {
        const eventType = `${prefix}${EVENT_NAMES[event.type]}`;
        const { payload, what } = describe(event);
        await webhooks.publish(appOf(event), {
          eventType,
          payload,
          timestamp: event.at,
          idempotencyKey: safeKey(`${eventType}.${projectOf(event)}.${what}.${event.at}`),
        });
        return;
      }
      const errors: unknown[] = [];
      // Sequential: deliveries keep the batch's order.
      for (const destination of destinations) {
        await destination.publish(webhooks, event, errors);
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) {
        throw new AggregateError(errors, `${errors.length} destination webhooks failed`);
      }
    },
  };
}

const applicationOf =
  (application: WebhooksApplication) =>
  (event: AfterEvent, stored?: StoredEvent): string =>
    typeof application === "function" ? application(event, stored) : application;

/** FNV-1a 32-bit (finalized), as a fraction in [0, 1): stable across processes and retries. */
function unitHash(value: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  // murmur3's finalizer: FNV alone mixes the high bits of short, similar keys poorly.
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 0x1_0000_0000;
}

/** 32 hex chars of two FNV-1a passes: a batch's idempotency suffix (its message ids). */
function idsHash(ids: readonly string[]): string {
  const joined = ids.join("\n");
  const a = Math.floor(unitHash(joined) * 0x1_0000_0000);
  const b = Math.floor(unitHash(`${ids.length}:${joined}`) * 0x1_0000_0000);
  return a.toString(16).padStart(8, "0") + b.toString(16).padStart(8, "0");
}

const NAME = /^[a-zA-Z0-9._-]+$/;

interface CompiledDestination {
  publish(
    webhooks: WebhooksPublisherLike,
    event: Extract<AfterEvent, { type: "ingest" }>,
    errors: unknown[],
  ): Promise<void>;
}

/** Validate a destination once and close over its filter, format and publishing. */
function compileDestination(
  d: WebhooksDestination,
  prefix: string,
  hooksApplication: (event: AfterEvent, stored?: StoredEvent) => string,
): CompiledDestination {
  const label = d.name ? `destination ${JSON.stringify(d.name)}` : "the default destination";
  if (d.name !== "" && !NAME.test(d.name)) {
    throw new TypeError(`webhooksHooks: ${label} name must match [a-zA-Z0-9._-]+`);
  }
  const sample = d.sample ?? 1;
  if (!(sample >= 0 && sample <= 1)) {
    throw new TypeError(`webhooksHooks: ${label} sample must be in [0, 1]`);
  }
  const where = filterPredicate(compileWhere(d.where, `destinations.${d.name}.where`));
  const names = Array.isArray(d.events) ? new Set<string>(d.events) : undefined;
  const byName =
    typeof d.events === "function"
      ? d.events
      : names
        ? (e: StoredEvent) => names.has(e.event)
        : () => true;
  const types = d.types ? new Set<EventType>(d.types) : undefined;
  const sampleKey = d.sampleBy === "messageId" ? "messageId" : "distinctId";
  const keep = (e: StoredEvent): boolean =>
    (d.includeBots || !e.bot) &&
    (!types || types.has(e.type)) &&
    byName(e) &&
    where(e) &&
    (sample >= 1 || (sample > 0 && unitHash(`${d.name}\n${e[sampleKey]}`) < sample));
  const appOf = d.application ? applicationOf(d.application) : hooksApplication;
  const batch =
    d.batch === undefined || d.batch === false
      ? null
      : {
          maxSize: Math.max(1, (d.batch === true ? undefined : d.batch.maxSize) ?? 100),
          maxBytes: (d.batch === true ? undefined : d.batch.maxBytes) ?? 240_000,
        };
  const eventType = d.eventType ?? `${prefix}${batch ? "batch" : EVENT_NAMES.ingest}`;
  const keyPrefix = d.name ? `${eventType}.${d.name}` : eventType;
  const format =
    d.format === "segment"
      ? (e: StoredEvent) => toJson<WebhooksJsonValue>(toSegmentMessage(e))
      : (e: StoredEvent) => toJson<WebhooksJsonValue>(e);

  return {
    async publish(webhooks, event, errors) {
      // Per application, in order: the payloads that survived filters and transform.
      const groups = new Map<string, { stored: StoredEvent; payload: WebhooksJsonValue }[]>();
      for (const stored of event.events) {
        try {
          if (!keep(stored)) continue;
          let payload: MaybePayload = format(stored);
          if (d.transform) payload = await d.transform(payload, stored);
          if (payload === null || payload === undefined) continue;
          if (!batch) {
            await webhooks.publish(appOf(event, stored), {
              eventType,
              payload,
              timestamp: new Date(stored.timestamp).toISOString(),
              idempotencyKey: safeKey(`${keyPrefix}.${stored.project}.${stored.messageId}`),
            });
            continue;
          }
          const app = appOf(event, stored);
          let group = groups.get(app);
          if (!group) groups.set(app, (group = []));
          group.push({ stored, payload });
        } catch (error) {
          errors.push(error);
        }
      }
      if (!batch) return;
      for (const [app, items] of groups) {
        for (const chunk of chunked(items, batch.maxSize, batch.maxBytes)) {
          const ids = chunk.map((c) => c.stored.messageId);
          try {
            await webhooks.publish(app, {
              eventType,
              payload: { batch: chunk.map((c) => c.payload), sentAt: event.at },
              timestamp: new Date(chunk[0]!.stored.timestamp).toISOString(),
              idempotencyKey: safeKey(`${keyPrefix}.${event.project}.${idsHash(ids)}`),
            });
          } catch (error) {
            errors.push(error);
          }
        }
      }
    },
  };
}

/** Split into runs of at most `maxSize` items and (roughly) `maxBytes` serialized bytes. */
function chunked<T extends { payload: WebhooksJsonValue }>(
  items: readonly T[],
  maxSize: number,
  maxBytes: number,
): T[][] {
  const out: T[][] = [];
  let current: T[] = [];
  let bytes = 0;
  for (const item of items) {
    const size = new TextEncoder().encode(JSON.stringify(item.payload)).length + 1;
    if (current.length && (current.length >= maxSize || bytes + size > maxBytes)) {
      out.push(current);
      current = [];
      bytes = 0;
    }
    current.push(item);
    bytes += size;
  }
  if (current.length) out.push(current);
  return out;
}

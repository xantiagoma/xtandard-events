/**
 * Webhooks bridge (ADR 0010): fan stored events out to your customers' (or your own) endpoints
 * through `@xtandard/webhooks` (or anything with a compatible `publish`) — a destinations
 * feature without a destinations product.
 *
 * - `after("ingest")` → one `events.tracked` per stored event (payload: the stored event),
 *   filtered by event name (or a predicate). Bot events are skipped unless `includeBots`.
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
import type { StoredEvent } from "../schema.ts";
import { EVENT_NAMES, maskKey, projectOf, toJson, type EventsEventName } from "./events.ts";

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

/** Options for {@link webhooksHooks}. */
export interface WebhooksHooksOptions {
  /**
   * The webhooks application to publish to: a fixed key (your app), or one per event — e.g. the
   * account a tracked event belongs to (`(_, stored) => stored?.groupId ?? "internal"`), so each
   * customer receives its own events. `stored` is set for `events.tracked`.
   */
  application: string | ((event: AfterEvent, stored?: StoredEvent) => string);
  /**
   * Which stored events become `events.tracked`: event names (`"Signed Up"`, `"$page"`, …) or a
   * predicate. Default: every stored event.
   */
  events?: readonly string[] | ((event: StoredEvent) => boolean);
  /** Forward kept bot events (`bots: { mode: "keep" }`). Default `false`. */
  includeBots?: boolean;
  /** Only publish these hook event types. Default: all (`ingest` → `events.tracked`). */
  types?: readonly AfterEventType[];
  /** Event type prefix. Default `"events."`; change it together with the registered types. */
  eventPrefix?: string;
}

/** `@xtandard/webhooks` idempotency keys allow `a-z A-Z 0-9 . _ -`, up to 256 chars. */
const safeKey = (key: string): string => key.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 256);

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
    case "cohort.delete":
      return {
        payload: toJson({ cohort: event.cohort, actor: event.actor?.id ?? null }),
        what: `${event.project}.${event.cohort.id}.${event.cohort.updatedAt}`,
      };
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
  const appOf =
    typeof options.application === "function"
      ? options.application
      : () => options.application as string;
  const names = Array.isArray(options.events) ? new Set<string>(options.events) : undefined;
  const filter =
    typeof options.events === "function"
      ? options.events
      : names
        ? (e: StoredEvent) => names.has(e.event)
        : () => true;
  const tracked = `${prefix}${EVENT_NAMES.ingest}`;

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
      for (const stored of event.events) {
        if (stored.bot && !options.includeBots) continue;
        if (!filter(stored)) continue;
        try {
          await webhooks.publish(appOf(event, stored), {
            eventType: tracked,
            payload: toJson(stored),
            timestamp: new Date(stored.timestamp).toISOString(),
            idempotencyKey: safeKey(`${tracked}.${stored.project}.${stored.messageId}`),
          });
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1)
        throw new AggregateError(errors, `${errors.length} events.tracked webhooks failed`);
    },
  };
}

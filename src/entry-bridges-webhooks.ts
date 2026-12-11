/**
 * Webhooks bridge (ADR 0010): `webhooksHooks(webhooks, { application, events })` fans stored
 * events out through `@xtandard/webhooks` as `events.tracked` (payload: the stored event) and
 * publishes identity, data-rights and config changes (`events.person_deleted`, …) —
 * structural types, no runtime dependency.
 *
 * @module bridges/webhooks
 */
export { EVENTS_EVENT_TYPES, webhooksHooks } from "./bridges/webhooks.ts";
export type {
  WebhooksHooksOptions,
  WebhooksJsonValue,
  WebhooksPublisherLike,
  WebhooksPublishInputLike,
} from "./bridges/webhooks.ts";
export { EVENT_NAMES, maskKey, projectOf, type EventsEventName } from "./bridges/events.ts";

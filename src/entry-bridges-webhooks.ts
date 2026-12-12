/**
 * Webhooks bridge (ADR 0010): `webhooksHooks(webhooks, { application, destinations })` fans
 * stored events out through `@xtandard/webhooks` — per destination filtered (names, call types,
 * `where`, sampling), formatted (stored event or Segment message), transformed and optionally
 * batched — and publishes identity, data-rights and config changes (`events.person_deleted`, …)
 * — structural types, no runtime dependency.
 *
 * @module bridges/webhooks
 */
export { EVENTS_EVENT_TYPES, webhooksHooks } from "./bridges/webhooks.ts";
export type {
  WebhooksApplication,
  WebhooksBatchOptions,
  WebhooksDestination,
  WebhooksHooksOptions,
  WebhooksJsonValue,
  WebhooksPublisherLike,
  WebhooksPublishInputLike,
} from "./bridges/webhooks.ts";
export { toSegmentMessage, type SegmentMessageLike } from "./bridges/segment.ts";
export { EVENT_NAMES, maskKey, projectOf, type EventsEventName } from "./bridges/events.ts";

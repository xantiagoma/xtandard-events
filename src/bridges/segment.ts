/**
 * A stored event back as a Segment spec message (https://segment.com/docs/connections/spec/) —
 * what a destination expecting Segment's HTTP API (or a Segment-compatible warehouse loader)
 * reads. The inverse of ingest's normalization, as far as it goes: `page` / `screen` get their
 * top-level `name` / `category` back, `alias` its `previousId`, the account its `groupId`.
 *
 * @module
 */

import type { JsonObject, StoredEvent } from "../schema.ts";

/** A Segment spec message (the fields the mapping sets). */
export interface SegmentMessageLike {
  type: StoredEvent["type"];
  messageId: string;
  /** ISO-8601: when it happened (skew-corrected). */
  timestamp: string;
  /** ISO-8601: when it was received. */
  receivedAt: string;
  sentAt?: string;
  userId?: string;
  anonymousId?: string;
  /** `track`. */
  event?: string;
  /** `page` / `screen`. */
  name?: string;
  category?: string;
  /** `group`, and (in `context.groupId`) the account of other calls. */
  groupId?: string;
  /** `alias`. */
  previousId?: string;
  properties?: JsonObject;
  traits?: JsonObject;
  context: JsonObject;
}

/**
 * Map a stored event to a Segment message. The stored IP (hashed unless the project keeps raw
 * IPs) goes to `context.ip`, the resolved geo to `context.location`, the account (when not a
 * `group` call) to `context.groupId`; kept bots get `context.bot: true`.
 */
export function toSegmentMessage(event: StoredEvent): SegmentMessageLike {
  const context: JsonObject = { ...event.context };
  if (event.ip !== null) context.ip = event.ip;
  if (event.country !== null || event.region !== null || event.city !== null) {
    const location: JsonObject = {};
    if (event.country !== null) location.country = event.country;
    if (event.region !== null) location.region = event.region;
    if (event.city !== null) location.city = event.city;
    context.location = { ...(context.location as JsonObject | undefined), ...location };
  }
  if (event.groupId !== null && event.type !== "group") context.groupId = event.groupId;
  if (event.bot) context.bot = true;

  const message: SegmentMessageLike = {
    type: event.type,
    messageId: event.messageId,
    timestamp: new Date(event.timestamp).toISOString(),
    receivedAt: new Date(event.receivedAt).toISOString(),
    context,
  };
  if (event.sentAt !== null) message.sentAt = new Date(event.sentAt).toISOString();
  if (event.userId !== null) message.userId = event.userId;
  if (event.anonymousId !== null) message.anonymousId = event.anonymousId;

  switch (event.type) {
    case "track":
      message.event = event.event;
      message.properties = event.properties;
      break;
    case "page":
    case "screen": {
      const { name, category } = event.properties;
      if (typeof name === "string") message.name = name;
      if (typeof category === "string") message.category = category;
      message.properties = event.properties;
      break;
    }
    case "identify":
      message.traits = event.traits ?? {};
      break;
    case "group":
      if (event.groupId !== null) message.groupId = event.groupId;
      message.traits = event.traits ?? {};
      break;
    case "alias": {
      const { previousId, ...rest } = event.properties;
      if (typeof previousId === "string") message.previousId = previousId;
      if (Object.keys(rest).length) message.properties = rest;
      break;
    }
  }
  return message;
}

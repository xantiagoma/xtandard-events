/**
 * Ingest types shared by the pipeline, the engine and the hooks.
 *
 * @module
 */

import type { EventType, JsonObject } from "../schema.ts";

/** Most bytes one message may take (UTF-8 JSON), like Segment's HTTP API. */
export const MAX_MESSAGE_BYTES = 32 * 1024;

/** Most bytes one batch may take (UTF-8 JSON), like Segment's HTTP API. */
export const MAX_BATCH_BYTES = 500 * 1024;

/** Request-level facts the ingest core needs (from the HTTP adapter, the CLI or in-process calls). */
export interface IngestMeta {
  /** The project to ingest into. Default: the write key's project, else `defaultProject`. */
  project?: string;
  /** A write key (HTTP Basic user or body `writeKey`); resolves the project and must be valid. */
  writeKey?: string;
  /** Server receive time, epoch ms. Default: the engine clock. */
  receivedAt?: number;
  /** The client IP as the adapter determined it (see `clientIp`). `context.ip` wins when set. */
  ip?: string;
  /** The request's `User-Agent`: bot detection reads it when a message has no `context.userAgent`. */
  userAgent?: string;
  /** The incoming request, for header-based geo (`headerGeo()`). */
  request?: Request;
  /** The call type implied by the route (`/v1/track` → `"track"`); overrides a message's `type`. */
  type?: EventType;
  /** Batch-level `sentAt` (`/v1/batch` body), used when a message has none. */
  sentAt?: string | Date | number;
  /** Batch-level `context`, merged under each message's own `context`. */
  context?: JsonObject;
}

/** Why a message was not stored. */
export type IngestRejectionCode =
  | "invalid"
  | "too_large"
  | "catalog_violation"
  | "unknown_event"
  /** HTTP, per-message write keys only: the message's key is missing, unknown or revoked. */
  | "invalid_write_key";

/** One rejected message in an {@link IngestResult}. */
export interface IngestRejection {
  /** Index in the input array. */
  index: number;
  /** The message's `messageId`, when it had one. */
  messageId?: string;
  /** Machine-readable reason. */
  code: IngestRejectionCode;
  /** Human-readable reason. */
  reason: string;
  /** `catalog_violation`: what the event's schema reported. */
  issues?: { message: string; path?: string }[];
}

/** The outcome of `events.ingest()`. */
export interface IngestResult {
  /** Messages stored now. */
  accepted: number;
  /** Messages already stored before (same `messageId`): skipped, not an error. */
  duplicates: number;
  /** Bot messages dropped by `botMode: "drop"` (not an error; Segment answers success too). */
  dropped: number;
  /** Messages that failed validation or the tracking plan. */
  rejected: IngestRejection[];
}

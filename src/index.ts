/**
 * The root entry point: the engine (`createEvents`), the data model, the event-store port, the
 * ingest helpers (bots, client IP, IP modes, geo), hooks and typed errors. Stores live behind
 * their own subpaths (`@xtandard/events/store/memory`, …), config storage behind
 * `@xtandard/events/storage/*`, the tracking plan behind `@xtandard/events/catalog`.
 *
 * @module events
 */

export * from "./schema.ts";
export * from "./store/contract.ts";
export * from "./errors.ts";
export {
  createEvents,
  toNdjson,
  type ActorOptions,
  type AliasCall,
  type BatchOptions,
  type BotOptions,
  type CallCommon,
  type Events,
  type EventsOptions,
  type GroupCall,
  type IdentifyCall,
  type IpOptions,
  type PageCall,
  type PersonExport,
  type ScreenCall,
  type TimelineQuery,
  type TrackCall,
} from "./engine.ts";
export {
  PROJECT_ID_REGEX,
  WRITE_KEY_CACHE_MS,
  WRITE_KEY_REGEX,
  type CreateProjectInput,
  type CreateWriteKeyInput,
  type StaticProjectInput,
  type UpdateProjectInput,
} from "./projects.ts";
export {
  defaultHookErrorReporter,
  HookDeniedError,
  type Actor,
  type AfterEvent,
  type AfterEventType,
  type BeforeEvent,
  type BeforeEventType,
  type EventsHooks,
  type EventsHooksInput,
  type HookErrorReporter,
  type MergeReason,
} from "./hooks/contract.ts";
export {
  MAX_BATCH_BYTES,
  MAX_MESSAGE_BYTES,
  type IngestMeta,
  type IngestRejection,
  type IngestRejectionCode,
  type IngestResult,
} from "./ingest/types.ts";
export { isBot, isPreviewBot, type BotCheckOptions } from "./ingest/bots.ts";
export {
  clientIp,
  dailySalt,
  hashIp,
  protectIp,
  truncateIp,
  type ClientIpOptions,
  type IpHashOptions,
} from "./ingest/ip.ts";
export {
  CLOUDFLARE_GEO_HEADERS,
  headerGeo,
  VERCEL_GEO_HEADERS,
  type GeoInfo,
  type GeoLookup,
  type HeaderGeoOptions,
} from "./ingest/geo.ts";
export {
  MAX_EVENT_NAME_LENGTH,
  MAX_FUTURE_MS,
  MAX_ID_LENGTH,
  normalizeMessage,
  type NormalizeContext,
  type NormalizedMessage,
  type NormalizeResult,
} from "./ingest/normalize.ts";

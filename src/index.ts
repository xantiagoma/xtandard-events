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
  personExportJson,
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
// Saved cohorts (ADR 0016): `cohort.did(...)`, `cohort.and(...)`, …
export {
  COHORT_ID_REGEX,
  MAX_COHORTS_PER_PROJECT,
  type Cohort,
  type CreateCohortInput,
  type UpdateCohortInput,
} from "./cohorts.ts";
export * as cohort from "./reports/cohort-builders.ts";
export {
  DEFAULT_COHORT_PAGE,
  MAX_COHORT_AT_LEAST,
  MAX_COHORT_DEPTH,
  MAX_COHORT_NODES,
  MAX_COHORT_PAGE,
} from "./reports/cohorts.ts";
export {
  DEFAULT_PATH_STEPS,
  DEFAULT_PATH_WINDOW_MS,
  MAX_PATH_STEPS,
  MAX_PATH_WINDOW_MS,
} from "./reports/validate.ts";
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
  type IngestSource,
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

// HTTP: Segment ingest + the query / admin API + the panel (ADR 0006, 0007)
export {
  createFetchHandler,
  type CreateFetchHandlerResult,
  type EventsCorsOptions,
  type EventsPanelOptions,
} from "./server/create-fetch-handler.ts";
export {
  basicWriteKey,
  BATCH_ROUTES,
  CALL_ROUTES,
  connectionIp,
  createIngestHandler,
  INGEST_ERRORS,
  segmentSettings,
  type AnyEvents,
  type ConnectionInfo,
  type IngestHandler,
  type IngestHandlerOptions,
} from "./server/ingest.ts";
export {
  API_ROUTES,
  CONFIG_PATHS,
  ERRORS,
  groupFilter,
  mapError,
  viewerAllows,
  type ApiContext,
  type PanelConfig,
  type RouteSpec,
  type RouteTag,
  type ViewerGrant,
  type ViewerOptions,
} from "./server/routes.ts";
export { buildOpenApiDocument, type OpenApiOptions } from "./server/openapi.ts";

// Viewer tokens (ADR 0008)
export {
  createViewerToken,
  DEFAULT_VIEWER_ACTIONS,
  DEFAULT_VIEWER_TOKEN_EXPIRES_IN,
  verifyViewerToken,
  VIEWER_GRANTABLE_ACTIONS,
  VIEWER_TOKEN_PREFIX,
  type ViewerTokenClaims,
  type ViewerTokenOptions,
} from "./viewer.ts";

// Panel auth / authorization contracts (providers live at /auth/* and /authorization/*)
export {
  ALL_ACTIONS,
  isMutatingAction,
  MUTATING_ACTIONS,
  type AuthorizationProvider,
  type AuthorizeInput,
  type EventsAction,
  type EventsResource,
  type EventsResourceType,
} from "./authorization/contract.ts";
export type { AuthProvider, Principal } from "./auth/contract.ts";

export { fromJitsu, fromSegment, parseRecords } from "./importers.ts";

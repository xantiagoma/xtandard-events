/**
 * The Cloudflare Workers Analytics Engine event store:
 * `createAnalyticsEngineEventStore({ dataset?, datasetName, accountId?, apiToken?, companion })`
 * — writes through the dataset binding (`writeDataPoint`), reads through the Analytics Engine
 * SQL API, persons and identities in a companion `EventStore` (ADR 0013). Partial by design:
 * sampled, append-only, trends and event lists only (see `capabilities`). `fetch` only: no peer
 * dependency.
 *
 * Import from `@xtandard/events/store/analytics-engine`.
 *
 * @module store/analytics-engine
 */

export {
  aeString,
  AnalyticsEngineError,
  BLOB_LIMIT,
  createAnalyticsEngineEventStore,
  fromRow,
  NULL_BITS,
  toDataPoint,
  type AnalyticsEngineDataPoint,
  type AnalyticsEngineDataset,
  type AnalyticsEngineEventStore,
  type AnalyticsEngineEventStoreOptions,
} from "./store/analytics-engine.ts";
export {
  companionIdentity,
  createCompanionEventStore,
  DEFAULT_MAX_DISTINCT_IDS,
  type CompanionBackend,
  type CompanionEventStoreOptions,
  type CompanionIdentity,
  type ReportUnits,
  type UnitPerson,
} from "./store/companion.ts";

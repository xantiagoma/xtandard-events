/**
 * The Tinybird event store: `createTinybirdEventStore({ token, host?, datasource?, companion,
 * fetch? })` — events through the Events API, reports through the Query API (ClickHouse SQL, the
 * ClickHouse store's builder), persons and identities in a companion `EventStore` (ADR 0013).
 * `tinybirdDatasource()` is the data source's `.datasource` file. `fetch` only: no peer
 * dependency.
 *
 * Import from `@xtandard/events/store/tinybird`.
 *
 * @module store/tinybird
 */

export {
  createTinybirdClient,
  createTinybirdEventStore,
  DEFAULT_TINYBIRD_DATASOURCE,
  TINYBIRD_COLUMNS,
  tinybirdDatasource,
  TinybirdError,
  type TinybirdClient,
  type TinybirdClientOptions,
  type TinybirdDatasourceOptions,
  type TinybirdEventStore,
  type TinybirdEventStoreOptions,
} from "./store/tinybird.ts";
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

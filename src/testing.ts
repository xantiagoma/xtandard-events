/**
 * The event-store conformance suite and the hand-computed report fixtures (ADR 0003):
 * `runEventStoreConformance({ describe, test, expect }, makeStore)` runs every case against a
 * store; `reportFixtures` / `loadReportFixtures` are the dataset and its expected reports, and
 * `zoneFixtures` / `loadZoneFixtures` the time-zone ones (ADR 0014).
 *
 * Import from `@xtandard/events/testing`.
 *
 * @module testing
 */

export {
  runEventStoreConformance,
  type ConformanceMatchers,
  type ConformanceTestApi,
  type EventStoreConformanceOptions,
  type MakeEventStore,
} from "./testing/conformance.ts";
export {
  loadCohortFixtures,
  loadReportFixtures,
  reportFixtures,
  reportFixtures2,
  type CohortFixture,
  type FunnelFixture,
  type PathsFixture,
  type RetentionFixture,
  type TrendsFixture,
} from "./testing/fixtures.ts";
export { loadZoneFixtures, zoneFixtures } from "./testing/zone-fixtures.ts";

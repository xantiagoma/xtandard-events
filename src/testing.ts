/**
 * The event-store conformance suite and the hand-computed report fixtures (ADR 0003):
 * `runEventStoreConformance({ describe, test, expect }, makeStore)` runs every case against a
 * store; `reportFixtures` / `loadReportFixtures` are the dataset and its expected reports.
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
  loadReportFixtures,
  reportFixtures,
  type FunnelFixture,
  type RetentionFixture,
  type TrendsFixture,
} from "./testing/fixtures.ts";

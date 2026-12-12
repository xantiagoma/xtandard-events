# ADR 0010 — Ecosystem bridges

**Status:** Accepted (bridges use structural types; never import a sibling at runtime)

| Bridge                 | Shape                                                                                                                                                                      | Ships |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| `bridges/audit`        | `after` hooks: `person.delete`, `person.merge`, `person.export`, `project.*`, `key.*` → `audit.record(...)`                                                                | 0.1   |
| `bridges/webhooks`     | destinations fan-out: `after("ingest")` → `webhooks.send("events.tracked", …)` per stored event, filterable by event name                                                  | 0.1   |
| ↳ destinations         | per destination: names / call types / `where` / deterministic sampling, `transform`, Segment-format payloads, `events.batch` batching                                      | 0.4   |
| `bridges/flags`        | `flagsExposureTracker(events)`: flags' evaluation hook → `Experiment Viewed { flag, variant }`; `experimentFunnel()` = a 2-step funnel broken down by `properties.variant` | 0.1   |
| ↳ significance         | `experimentReport()`: Wilson intervals, lift vs control, two-proportion z-test, sample size; `POST …/experiments`; the panel's Experiments tab                             | 0.4   |
| `bridges/entitlements` | metering: `entitlementsMeter()` — `after("ingest")` maps events to meters, `entitlements.consume(subject, meter, qty, { idempotencyKey })` (key = the `messageId`)         | 0.4   |
| `bridges/links`        | `linksAnalyticsSink()`: an `AnalyticsSink` for `@xtandard/links` writing clicks / leads / sales as `Link Clicked` / `Lead` / `Sale` and answering its queries via trends   | 0.4   |

Event names emitted to the audit / webhooks bridges: `events.person_deleted`, `events.person_merged`,
`events.person_exported`, `events.project_created`, `events.key_created`, `events.key_revoked`,
`events.tracked`. Implemented in 0.1 with three more, so every engine change is covered:
`events.person_merge_refused`, `events.project_updated`, `events.project_deleted` (the webhooks
bridge publishes with `webhooks.publish(application, …)`; see [ECOSYSTEM](../ECOSYSTEM.md)). Saved
cohorts (ADR 0016) add `events.cohort_created`, `events.cohort_updated`, `events.cohort_deleted`.

## Amendment (0.4): the 0.2-documented bridges ship, and two extensions

- **Entitlements.** `entitlements` has no `record()`: metering calls `consume()` with the event's
  `messageId` as the idempotency key (`events.<project>.<messageId>.<meter>`), exactly-once within
  entitlements' `idempotencyTtl`, at-least-once beyond it. A refused consume records nothing
  (post-hoc metering) and is reported to `onDenied`.
- **Links.** Leads and sales are `Lead` / `Sale` (not `Link Lead` / `Link Sale`): they are the
  conversions a product funnel wants by name. Lead / sale identity is the host's `customerId`
  (`userId`), clicks the visitor hash (`anonymousId`). Bot clicks are stored with
  `properties.bot: true` instead of the engine's bot flag: reports never count engine bots, and
  links' `botClicks` must be countable through trends. The sink answers links' conformance
  cases except hourly buckets and `deleteLink` (events are immutable); those cases are ported into
  this repo's tests because links' suite can't be a dependency.
- **Webhooks destinations** extend the 0.1 fan-out without changing it: no `destinations` = the 0.1
  default destination, same idempotency keys. One new type, `events.batch`.
- **Flags significance** lives in the bridge (`experimentReport`) and is served by the core API
  (`POST /api/projects/:p/experiments`) and panel: the route imports the bridge module from the same
  package (no sibling import), the bridge stays structural.

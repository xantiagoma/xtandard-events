# ADR 0010 — Ecosystem bridges

**Status:** Accepted (bridges use structural types; never import a sibling at runtime)

| Bridge                 | Shape                                                                                                                                                                      | Ships            |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| `bridges/audit`        | `after` hooks: `person.delete`, `person.merge`, `person.export`, `project.*`, `key.*` → `audit.record(...)`                                                                | 0.1              |
| `bridges/webhooks`     | destinations fan-out: `after("ingest")` → `webhooks.send("events.tracked", …)` per stored event, filterable by event name                                                  | 0.1              |
| `bridges/flags`        | `flagsExposureTracker(events)`: flags' evaluation hook → `Experiment Viewed { flag, variant }`; `experimentFunnel()` = a 2-step funnel broken down by `properties.variant` | 0.1              |
| `bridges/entitlements` | metering: `after("ingest")` maps event names to entitlement meters (`entitlements.record(subject, meter, qty)`)                                                            | 0.2 (documented) |
| `bridges/links`        | an `AnalyticsSink` for `@xtandard/links` that writes clicks as `Link Clicked` into the same store and answers its queries                                                  | 0.2 (documented) |

Event names emitted to the audit / webhooks bridges: `events.person_deleted`, `events.person_merged`,
`events.person_exported`, `events.project_created`, `events.key_created`, `events.key_revoked`,
`events.tracked`. Implemented in 0.1 with three more, so every engine change is covered:
`events.person_merge_refused`, `events.project_updated`, `events.project_deleted` (the webhooks
bridge publishes with `webhooks.publish(application, …)`; see [ECOSYSTEM](../ECOSYSTEM.md)).

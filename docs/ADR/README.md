# Architecture decisions

Each record states one decision, its context and its consequences. A deviation from the siblings
(`@xtandard/permissions` and `@xtandard/flags` are the references) gets a record here.

| #                                                 | Decision                                                                                       |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| [0001](./0001-single-package-subpath-exports.md)  | Single package, subpath exports (mirrors the family)                                           |
| [0002](./0002-where-state-lives.md)               | Where state lives: events + identity in the event store, projects + write keys on kit KV       |
| [0003](./0003-event-store-port.md)                | The event-store port: capabilities, conformance suite, memory as the reference, 0.1/0.2 stores |
| [0004](./0004-identity.md)                        | Identity: immutable events, distinct-id merge table, persons, groups as accounts               |
| [0005](./0005-reports.md)                         | Reports: semantics, limits, UTC buckets, rollups                                               |
| [0006](./0006-segment-ingest.md)                  | Segment-compatible ingest: routes, write keys, idempotency, clock skew, bots, IP and geo       |
| [0007](./0007-http-api.md)                        | HTTP query/admin API on the kit router; actions; OpenAPI                                       |
| [0008](./0008-widget-viewer-tokens.md)            | Per-tenant widget: `evt_` viewer tokens scoped to a project and account                        |
| [0009](./0009-ui-and-react.md)                    | Admin panel, embed and React hooks                                                             |
| [0010](./0010-ecosystem.md)                       | Ecosystem bridges                                                                              |
| [0011](./0011-tracking-plan.md)                   | Tracking plan (typed event catalog)                                                            |
| [0012](./0012-non-goals.md)                       | Non-goals for 0.1                                                                              |
| [0013](./0013-store-matrix.md)                    | The 0.2+ event-store matrix (built, partial, skipped)                                          |
| [0014](./0014-time-zones.md)                      | Time-zone buckets: local days / ISO weeks, boundaries computed in TS, UTC-only rollups         |
| [0015](./0015-multi-writer-identity.md)           | Multi-writer identity: per-store project locks, `reconcilePersons` / `rebuildRollups` repairs  |
| [0016](./0016-cohorts-paths-unordered-funnels.md) | Saved cohorts, paths and unordered funnels                                                     |

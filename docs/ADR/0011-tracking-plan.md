# ADR 0011 — Tracking plan (typed event catalog)

**Status:** Accepted

## Decision

- `defineCatalog({ events: { "Signed Up": schema, … }, unknown: "allow" | "reject" })` where each
  schema is any **Standard Schema** (valibot, zod, arktype, effect): no validator is bundled.
- `createEvents({ catalog })` types `track()` — the event name is a union and `properties` is the
  schema's input type; untyped names are allowed when `unknown: "allow"`.
- On ingest each `track` is validated: on failure, `onViolation: "reject"` (not stored; reported in
  the batch response and the `ingest` hook) or `"allow"` (default: stored, flagged in
  `context.violations`, counted in the panel). The catalog is served at `/api/projects/:p/catalog`
  and drives the event pickers.

## Consequences

- Tracking plans à la Avo / walkerOS with zero dependencies.

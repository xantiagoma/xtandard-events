# Changelog

All notable changes to `@xtandard/events`. Versions follow ZeroVer (`0.x`); entries are generated
from conventional commits with `changelogen`.

## Unreleased

Fixes from the correctness and security review of `src/**`.

### 🚀 Enhancements

- **projects:** `clientGroups: "trust" | "ignore"` (default `"trust"`). With `"ignore"`, messages
  ingested with a write key (the HTTP routes) can't name an account: `context.groupId` is ignored
  and `group` calls are dropped, so a public browser key can't put events or members into another
  tenant's account. In-process calls stay trusted. Shown on the project settings card.
- **authorization:** new `projects:delete` action for `DELETE /api/projects/:project` (only `admin`
  in the default roles); `projects:write` now covers create and update only. The panel's delete
  button is gated on it.
- **server:** `viewer.maxExpiresIn` (default `"30d"`): `POST …/viewer-tokens` answers `400` above it.
- **engine:** `personExportJson(exported)` writes a person export as one JSON document, streamed.

### 🩹 Fixes

- **ingest:** two identical messages without a `messageId` were collapsed into one, including every
  repeated in-process `track()`. In-process calls are now stamped with a ULID `messageId` and a
  `timestamp` at call (enqueue) time; a message without `messageId` is content-hashed only when it
  carries a client timestamp, else it gets a random id (Segment's HTTP API doesn't dedupe without a
  `messageId` either).
- **ingest:** the derived `h_` messageId no longer hashes `context.ip` (the IP could be
  brute-forced back although `ipMode` dropped or hashed it).
- **engine:** a batch's identity step and its insert run under the same per-project lock, so a
  GDPR erase can't slip between them and leave an orphaned event behind.
- **ingest:** a time outside the `Date` range rejects that message (`invalid`) instead of failing
  the whole batch with a 500; `normalizeMessage` never throws; skew-corrected timestamps before
  1970 or more than 10 years before `receivedAt` are clamped to `receivedAt`.
- **store:** `eventNames()` no longer scans the whole project: activity names come from the daily
  rollups (`lastSeen` per day), `$identify` / `$group` / `$alias` from the 90 days up to the latest
  event; the engine caches the answer for 10 s.
- **server:** per-message write keys are all resolved before anything is stored: bad keys reject
  their messages (`invalid_write_key`), the rest are stored, `401` only when no key is valid.
- **reports:** times and cursors must be integer epoch ms within ±8.64e15 (`ValidationError`,
  not a Postgres 500).
- **reports:** all-digit JSON path segments are refused (Postgres read them as array indexes).
- **store:** the SQLite `like` filter is case-sensitive like Postgres (rendered as `GLOB`); the
  ASCII-only case folding of `ilike` / search on SQLite is documented.
- **server:** a group-scoped viewer sees only its account in a person's `groups`, and
  `property-keys` samples only its account's events (`propertyKeys(project, event?, groupId?)`).
- **ingest:** stored `alias` events keep `properties.previousId`; `fromSegment` reads it back, so
  an export re-imports with its person merges.
- **store:** `linkIdentity` deletes a person left without any identity (multi-writer races);
  single-writer ingest per project is documented.
- **engine:** `persons.export()` streams events (`events` is an `AsyncIterable`) instead of
  buffering them; the HTTP route streams the same JSON document. The `after("person.export")`
  hook fires once the events are read.
- **hooks:** the log hook never logs the client IP or user agent of ingest events.

### ⚠️ Breaking changes

- `PersonExport.events` is an `AsyncIterable<StoredEvent>` (was an array).
- `EventStore.propertyKeys` takes an optional third `groupId`; `EventStore.eventNames` returns
  day-precision `lastSeen` for activity names and bounds bookkeeping names to 90 days; custom stores
  must follow the conformance suite.
- `DELETE /api/projects/:project` requires `projects:delete`; custom role policies that granted
  `projects:write` for deletion must add it.

### 📖 Documentation

- DEPLOYMENT.md: a caution about the open default (no auth = everyone is admin) and single-writer
  ingest per project.

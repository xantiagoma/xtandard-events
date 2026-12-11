# ADR 0006 — Segment-compatible ingest

**Status:** Accepted (★ new; route table from Jitsu's `bulker/ingest/router.go`, IP approach from `@xtandard/links`)

## Context

30M+ monthly downloads of Segment SDKs (and RudderStack, Jitsu, Hightouch forks) speak one protocol.
Accepting it means we never ship a tracking SDK.

## Decision

1. **Routes** (under the panel's base path): `POST /v1/batch` and `/v1/import`
   (`{ batch: Message[], sentAt?, context? }`), `/v1/{track,identify,page,screen,group,alias}`,
   analytics.js short routes `/v1/{t,i,p,s,g,a}`, `/v1/b` (analytics.js batching / beacon, write key
   in the body), `GET /v1/projects/:writeKey/settings` (analytics.js loads integrations from it; we
   answer a minimal settings object with `Segment.io.apiHost` pointing at this ingest). CORS `*`
   with preflight. `text/plain` bodies are parsed as JSON (beacon).
2. **Write keys.** HTTP Basic (`writeKey:` as the user), else `writeKey` in the body, else in each
   message. Keys map to one project (ADR 0002). Unknown key → `401`.
3. **Validation and limits.** 32 KB per message, 500 KB per batch (Segment's) → `413`; a malformed
   message is skipped and reported in the response body (`{ success: true, rejected: [...] }`),
   so one bad message doesn't drop a batch, matching Segment's tolerance.
4. **Idempotency.** `(project, messageId)` unique; a missing `messageId` gets a deterministic hash of
   the message. Retries are free.
5. **Clock skew.** `timestamp = receivedAt − (sentAt − originalTimestamp)` when `sentAt` is present
   (Segment's correction); `originalTimestamp` is kept in `context`. Future timestamps beyond 1 h are
   clamped to `receivedAt`.
6. **Bots.** A user-agent pattern list (crawlers, headless, monitors); `bots: "drop"` (default) or
   `"keep"` (stored with `context.bot = true`, excluded from reports).
7. **IP.** The client IP comes from the adapter (`x-forwarded-for` only behind `trustProxy`). Per
   project `ipMode`: `"hash"` (default: SHA-256 of ip + project + daily rotating salt, truncated —
   enough for uniques, not reversible), `"drop"`, or `"keep"`. The `GeoLookup` port (`(ip) =>
{ country, region, city } | null`) runs before hashing; none by default. Headers-based geo
   (`cf-ipcountry`, `x-vercel-ip-country`) is a built-in `headerGeo()`.
8. **Ingest core** is `events.ingest(messages, meta)`, used by HTTP, the CLI importer and in-process
   calls alike.

## Consequences

- `@segment/analytics-node` and `@segment/analytics-next` work with `host` / `apiHost` / `cdnURL`
  pointed at us; a test proves it with the real packages.
- Bot detection and IP hashing are generic: proposed for the kit; internal until then.

# Ecosystem

`@xtandard/events` works on its own. Next to its siblings it answers one question — **what did
people do** — and hands the rest to them (ADR 0010). Every bridge is a plain function over
**structural types**: events never imports a sibling at runtime, so installing it pulls none of
them in, and any object with the right method (a fake in a test, your own logger) fits.

| Bridge                                  | Does                                                                                                       | Ships |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ----- |
| `@xtandard/events/bridges/audit`        | identity merges, GDPR erase / access, project and key changes → `@xtandard/audit`                          | 0.1   |
| `@xtandard/events/bridges/webhooks`     | stored events (and engine changes) → `@xtandard/webhooks` endpoints; filtered, batched destinations (0.4)  | 0.1   |
| `@xtandard/events/bridges/flags`        | `@xtandard/flags` evaluations → `Experiment Viewed`; the readout as a funnel, with significance (0.4)      | 0.1   |
| `@xtandard/events/bridges/entitlements` | usage events → `@xtandard/entitlements` meters, idempotent per event                                       | 0.4   |
| `@xtandard/events/bridges/links`        | `@xtandard/links` clicks, leads, sales → `Link Clicked` / `Lead` / `Sale` here; links' analytics from them | 0.4   |

The audit and webhooks bridges are `after` hooks: pass them in `createEvents({ hooks })` (an array
composes). They run once the write is committed, and their errors are isolated and reported via
`onHookError` — a failing audit log never undoes an erase, a webhooks outage never fails ingest.

## Audit — `bridges/audit`

`auditHooks(audit, options?)` records every admin-visible change into `@xtandard/audit` (anything
with a compatible `record(input)`):

```ts
import { createAuditCore } from "@xtandard/audit";
import { auditHooks, projectOf } from "@xtandard/events/bridges/audit";

const audit = createAuditCore({ storage });
const events = createEvents({
  store,
  hooks: auditHooks(audit, { tenant: (e) => projectOf(e) }), // one audit tenant per project
});

await events.persons.delete("default", personId, { actor: { id: "admin_1" } });
// → audit.record({ action: "events.person_deleted", actor: { id: "admin_1" },
//     targets: [{ type: "person", id }], metadata: { project, events: 42, identities: 2 }, … })
```

| Hook event             | Audit action                  | Targets                          | Metadata                                            |
| ---------------------- | ----------------------------- | -------------------------------- | --------------------------------------------------- |
| `person.merge`         | `events.person_merged`        | `person` (into), `person` (from) | `project`, `from`, `into`, `reason`, `distinctIds`  |
| `person.merge_refused` | `events.person_merge_refused` | the same                         | the same; `reason` is `identified` or `denied`      |
| `person.delete`        | `events.person_deleted`       | `person`                         | `project`, `events`, `identities` (what was erased) |
| `person.export`        | `events.person_exported`      | `person`                         | `project`, `events` (a count — never the data)      |
| `project.create`       | `events.project_created`      | `project`                        | `project`, `name`, `ipMode`, `botMode`              |
| `project.update`       | `events.project_updated`      | `project`                        | the same + `changed` (the fields that changed)      |
| `project.delete`       | `events.project_deleted`      | `project`                        | the same                                            |
| `key.create`           | `events.key_created`          | `project`, `write_key` (masked)  | `project`, `key` (masked, `wk_a1b2…`), `label`      |
| `key.revoke`           | `events.key_revoked`          | the same                         | the same                                            |
| `cohort.create`        | `events.cohort_created`       | `project`, `cohort`              | `project`, `cohort` (id), `name`                    |
| `cohort.update`        | `events.cohort_updated`       | the same                         | the same                                            |
| `cohort.delete`        | `events.cohort_deleted`       | the same                         | the same                                            |

`ingest` is never audited — it is the data, not an admin action. The actor comes from the
operation's `{ actor }` option (the panel passes the signed-in operator); changes without one
(merges during ingest, calls without `{ actor }`) get the system actor `{ id: "system:events",
type: "system" }`, since `@xtandard/audit` rejects actor-less events — `systemActor` sets another,
`false` leaves it out. Options: `tenant` (fixed, or per event; default: the audit log's ambient
tenant), `actionPrefix` (default `"events."`), `events` (the hook types to record; default
`AUDITED_EVENT_TYPES`, all of the above), `systemActor`.

### A typed audit catalog

An audit log with a `defineActions` catalog rejects actions it doesn't know. Merge the bridge's
catalog into yours — `EVENTS_AUDIT_ACTIONS` lists every action above (description, group
`"Analytics"`, target types), shaped like `@xtandard/audit`'s action specs:

```ts
import { createAuditCore, defineActions } from "@xtandard/audit";
import { auditHooks, EVENTS_AUDIT_ACTIONS } from "@xtandard/events/bridges/audit";

const actions = defineActions({ ...mine, ...EVENTS_AUDIT_ACTIONS });
const audit = createAuditCore({ storage, actions });
const events = createEvents({ store, hooks: auditHooks(audit) });
```

With a custom `actionPrefix`, use `eventsAuditActions(prefix)` instead (same specs, your prefix).

`auditHooks` takes a typed `AuditCore<typeof actions>` or a buffered `createRecorder(core)` as is:
`record()` may return a promise or nothing (the bridge awaits a thenable only), and the metadata is
a plain JSON object.

## Webhooks — `bridges/webhooks`

`webhooksHooks(webhooks, { application, … })` publishes through `@xtandard/webhooks` (anything with
a compatible `publish(application, input)`). Its main job is **destinations**: every stored event
becomes an `events.tracked` message whose payload is the stored event, delivered (signed, retried,
logged) to the endpoints subscribed to it — your warehouse loader, a CRM sync, a customer's own
pipeline.

```ts
import { createWebhooksCore } from "@xtandard/webhooks/core";
import { EVENTS_EVENT_TYPES, webhooksHooks } from "@xtandard/events/bridges/webhooks";

const webhooks = createWebhooksCore({ storage });
// The webhooks catalog only accepts known event types: register ours once.
for (const type of EVENTS_EVENT_TYPES) await webhooks.upsertEventType(type);

const events = createEvents({
  store,
  hooks: webhooksHooks(webhooks, {
    // each customer's endpoints receive their own account's events
    application: (_, stored) => stored?.groupId ?? "internal",
    events: ["Signed Up", "Order Completed"], // or a predicate: (e) => e.type === "track"
  }),
});
```

- **What is forwarded.** Every stored event of the batch — duplicates (already-seen `messageId`s)
  and dropped events never reach `after("ingest")` — filtered by `events` (names, `"$page"` etc.
  included, or a predicate). Kept bot events are skipped unless `includeBots: true`.
- **Payload.** The `StoredEvent` as JSON: `id`, `project`, `messageId`, `type`, `event`,
  `distinctId`, `userId`, `anonymousId`, `groupId`, `timestamp` (epoch ms), `receivedAt`,
  `properties`, `traits`, `context`, the stored `ip` (hashed by default), geo, `bot`. The message
  `timestamp` is the event's time.
- **Idempotency.** `events.tracked.<project>.<messageId>`: a client retry, a re-import or a
  re-delivered hook publishes once. Webhooks keys allow `a-z A-Z 0-9 . _ -` up to 256 characters:
  a key with anything else (a space, non-ASCII) or longer gets its sanitized prefix plus a hash of
  the raw key, so distinct messageIds never share a key.
- **Order and failures.** A batch is published in order; one failed publish doesn't stop the rest,
  and the failures are rethrown together (an `AggregateError`) to `onHookError`.
- **Engine changes.** The same bridge publishes `events.person_merged`, `.person_merge_refused`,
  `.person_deleted`, `.person_exported`, `.project_created` / `_updated` / `_deleted`,
  `.key_created` / `.key_revoked`, `.cohort_created` / `_updated` / `_deleted` (the cohort's id,
  name and timestamps, never its filter). Their payloads carry ids, counts and the actor id — never a
  person's traits or events, never a whole write key. `types: ["ingest"]` publishes only
  `events.tracked`; `types: [...]` without `"ingest"` only the changes.

`EVENTS_EVENT_TYPES` lists every type with a description (`groupName: "Events"`). `eventPrefix`
renames them all (register the renamed types too).

Ingest is the hot path: publishing is a database write per event in `@xtandard/webhooks` (delivery
happens later, in its dispatcher). For high volumes, forward only the events someone subscribes
to, or batch them (destinations below).

### Destinations

`destinations` turns the single `events.tracked` stream into several, each its own filtered,
shaped and optionally batched stream under its own event type — a CRM that wants sign-ups as
Segment messages, a warehouse that wants every event in batches, a 10 % sample for a debugging
endpoint:

```ts
for (const type of EVENTS_EVENT_TYPES) await webhooks.upsertEventType(type);
await webhooks.upsertEventType({
  name: "crm.events",
  description: "Sign-ups",
  groupName: "Events",
});

const events = createEvents({
  store,
  hooks: webhooksHooks(webhooks, {
    application: "my-app",
    destinations: [
      {
        name: "crm",
        eventType: "crm.events",
        types: ["identify", "track"],
        events: ["$identify", "Signed Up"],
        where: [
          { field: "properties.plan", filter: { kind: "text", operator: "ne", value: "free" } },
        ],
        format: "segment",
        transform: (msg, stored) => ({ ...(msg as object), source: stored.project }),
      },
      { name: "warehouse", format: "segment", batch: { maxSize: 500 } }, // → events.batch
      { name: "debug", sample: 0.1 },
    ],
  }),
});
```

| Option        | Does                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`        | Required, `a-z A-Z 0-9 . _ -`. In every idempotency key (`<eventType>.<name>.<project>.<messageId>`), so two destinations never dedupe each other.                                                                                                                                                                                                                                                                                                          |
| `eventType`   | What endpoints subscribe to. Default `events.tracked` (one message per event) or `events.batch` (batched); register custom ones in the webhooks catalog.                                                                                                                                                                                                                                                                                                    |
| `application` | Per destination; default the hooks' `application`.                                                                                                                                                                                                                                                                                                                                                                                                          |
| `events`      | Event names (`"Signed Up"`, `"$page"`) or a predicate.                                                                                                                                                                                                                                                                                                                                                                                                      |
| `types`       | Call types: `track`, `page`, `screen`, `identify`, `group`, `alias`.                                                                                                                                                                                                                                                                                                                                                                                        |
| `where`       | Property filters in the [reports' grammar](./REPORTS.md) (`@xtandard/lib/filters` column filters), validated when the hooks are built. SQL semantics: a missing property is NULL, so `ne` doesn't match it — use `isNull`.                                                                                                                                                                                                                                  |
| `sample`      | `0`–`1`. Deterministic (a hash of the destination name and the key), so a re-delivered batch samples the same events. `sampleBy: "distinctId"` (default) keeps or drops a user's whole stream; `"messageId"` samples events independently.                                                                                                                                                                                                                  |
| `includeBots` | Forward kept bot events. Default `false`.                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `format`      | `"stored"` (default, the `StoredEvent` as JSON) or `"segment"`: a [Segment spec](https://segment.com/docs/connections/spec/) message — `type`, `messageId`, ISO `timestamp` / `receivedAt` / `sentAt`, `userId`, `anonymousId`, `event` / `name` / `traits` / `groupId` / `previousId` per call, `properties`, and `context` with the stored `ip`, the geo as `context.location`, the account as `context.groupId`. `toSegmentMessage(stored)` is exported. |
| `transform`   | `(payload, stored) => payload \| null`, after `format`, may be async. `null` / `undefined` skips the event.                                                                                                                                                                                                                                                                                                                                                 |
| `batch`       | `true` or `{ maxSize = 100, maxBytes = 240 000 }`: the ingest batch's events, per application, as `{ batch: [...payloads], sentAt }` messages (Segment's batch shape), split by count and serialized size (under webhooks' 256 KiB limit). The idempotency key hashes the batch's message ids, so a re-delivered batch dedupes.                                                                                                                             |

Batching works per `after("ingest")` call — one engine ingest. Server-side calls batch with
`createEvents({ batch: true })` (100 messages / 1 s); HTTP ingest batches are the client's. The
default destination (no `destinations`) is `events` + `includeBots` with 0.1's keys, unchanged;
`destinations: []` publishes engine changes only. Each publish is isolated: one failing (an
unregistered type, a full queue) doesn't stop the others, and the failures reach `onHookError`.

## Flags — `bridges/flags`

Experiments without an experimentation product: `@xtandard/flags` decides who sees which variant,
events records who saw it and what they did next.

**Exposures.** `flagsExposureTracker(events, options?)` is a flags `onEvaluation` listener. Each
evaluation that resolved to a variant becomes an `Experiment Viewed` track (Segment's A/B testing
spec name) for the evaluated user:

```ts
import { createOpenFeatureProvider } from "@xtandard/flags/openfeature";
import { flagsExposureTracker } from "@xtandard/events/bridges/flags";

const provider = createOpenFeatureProvider({
  storage: flagsStorage,
  onEvaluation: flagsExposureTracker(events),
});
// an evaluation of "new-checkout" for targetingKey "u1" →
// events.track({ userId: "u1", event: "Experiment Viewed",
//   properties: { flag: "new-checkout", variant: "on", reason, environment, source } })
```

- **Who.** `context.targetingKey` is the `userId`; a string `context.groupId` becomes the event's
  account. Evaluations without a targeting key are skipped. `identify(evaluation)` overrides it
  (e.g. an anonymous device id → `anonymousId`; return `null` to skip).
- **Which.** Evaluations with an `errorCode` and those without a variant are skipped; a string,
  number or boolean value stands in for a missing variant key. `filter(evaluation)` overrides.
- **How often.** A flag read on every request would flood the store, so exposures are deduped per
  (flag, variant, user) for `dedupeMs` (default one hour; `0` = every evaluation), in a bounded
  in-memory map (`dedupeMaxEntries`, default 10 000, oldest evicted). Per process: N processes may
  record N exposures per window — the funnel counts persons, so that doesn't change the readout.
- **Fire and forget.** Flags never awaits a listener and reports its rejections to
  `onEvaluationError`; a failed track never slows or fails an evaluation. With
  `createEvents({ batch: true })` the track itself only queues.
- `event` (default `"Experiment Viewed"`), `project`, `properties(evaluation)` (extra properties).

If you use a tracking plan with `unknown: "reject"`, add `Experiment Viewed` to it.

**Readout.** `experimentFunnel(events, options)` is a two-step funnel — the exposure to `flag`,
then `conversionEvent` within the window — broken down by `properties.variant`:

```ts
import { experimentFunnel } from "@xtandard/events/bridges/flags";

const readout = await experimentFunnel(events, {
  flag: "new-checkout",
  conversionEvent: "Order Completed",
  from: "2026-12-01",
  to: "2026-12-15", // exposures in [from, to); conversions within windowMs (default 14 days)
});
readout.variants;
// [{ variant: "on",  exposed: 1204, converted: 301, conversion: 0.25, avgSecondsToConvert: 5400 },
//  { variant: "off", exposed: 1187, converted: 249, conversion: 0.21, avgSecondsToConvert: 6100 }]
```

The result is the full `FunnelResult` (`overall`, `breakdown`) plus `flag` and `variants`. Options:
`project`, `windowMs`, `unit: "group"` (count accounts), `conversionWhere` (filters on the
conversion step), `exposureEvent`, `maxVariants` (default 10). A person exposed to several variants
counts once, under the variant of the exposure whose chain went furthest (earliest on ties — the
funnel rule, [Reports](./REPORTS.md#funnels)). The counts are exact.

**Significance.** `experimentReport(events, options)` reads the same funnel and adds the
statistics: per variant the rate with its interval, and against a control the lift, its interval,
a p-value and whether it is significant — plus how many users the experiment needs.

```ts
import { experimentReport } from "@xtandard/events/bridges/flags";

const report = await experimentReport(events, {
  flag: "new-checkout",
  conversion: "Order Completed", // or a step: { event, where }
  from: "2026-12-01",
  to: "2026-12-15",
  // control: "off", windowMs, unit: "group", alpha: 0.05, minDetectableEffect: 0.1, power: 0.8
});
// report.control → "off"
// report.variants →
// [{ variant: "on",  exposed: 1000, converted: 130, rate: 0.13, interval: { low: 0.111, high: 0.152 },
//    control: false,
//    comparison: { absoluteLift: 0.03, relativeLift: 0.3, interval: { low: 0.002, high: 0.058 },
//                  test: "z", z: 2.10, pValue: 0.035, significant: true } },
//  { variant: "off", exposed: 1000, converted: 100, rate: 0.10, …, control: true, comparison: null }]
// report.sampleSize → { baselineRate: 0.1, minDetectableEffect: 0.1, perVariant: 14751, sufficient: false, … }
```

| Number                | Method                                                                                                                                                                                                                                                                             |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `interval` (a rate)   | **Wilson score** interval at 1 − α: unlike the normal approximation it stays in [0, 1] and behaves at 0 % / 100 % and small samples.                                                                                                                                               |
| `pValue`, `z`         | Two-sided **two-proportion z-test**, pooled standard error. `null` when `test` is `"insufficient"`.                                                                                                                                                                                |
| `comparison.test`     | `"z"`, or `"insufficient"` when an expected cell (`exposed × pooled rate` converters or non-converters, per variant) is below 5: the normal approximation is invalid there (0/2 vs 2/2 would be p = 0.046; Fisher's exact test says 0.33), so no p-value and `significant: false`. |
| `comparison.interval` | Of the absolute lift: **Newcombe's hybrid score** interval (the two Wilson intervals combined). Inside [-1, 1] and never zero-width, also at 0 % / 100 %, where the Wald interval collapses to a point. Can disagree with the z-test right at the α boundary.                      |
| `relativeLift`        | `absoluteLift / control.rate`; `null` when the control's rate is 0.                                                                                                                                                                                                                |
| `significant`         | `pValue < alpha` (default 0.05); `false` while the test is insufficient.                                                                                                                                                                                                           |
| `sampleSize`          | Per variant, equal groups: `n = (z₁₋α/₂·√(2p̄(1−p̄)) + z₁₋β·√(p₁(1−p₁)+p₂(1−p₂)))² / (p₂−p₁)²` with `p₂ = p₁·(1 + minDetectableEffect)`. `sufficient`: every variant has `n`.                                                                                                        |

The control is `control` when given, else the first of `control`, `off`, `false`, `baseline` that
was exposed, else the most exposed variant. The `"$other"` line (the variants past `maxVariants`
lumped together) is reported but never compared (`comparison: null`), never the control, and not
required by `sampleSize.sufficient`. Each variant is compared with the control on its own —
with many variants divide `alpha` by the number of comparisons (Bonferroni). Decide the sample
size first and read the result once it's reached: stopping at the first significant day inflates
false positives. The math is pure TypeScript (`normalCdf`, `normalQuantile`, `wilsonInterval`,
`twoProportionTest`, `minSampleSize` are exported), pinned in tests against Python's
`statistics.NormalDist`.

Over HTTP: `POST /api/projects/:p/experiments` (`events:read`) takes the same options (without
`project`) and returns the report; a group-scoped viewer token reads its account's exposures and
conversions only. The panel's **Experiments** tab lists the flags seen in `Experiment Viewed` and
draws the variant table with rate bars and their intervals.

## Entitlements — metering — `bridges/entitlements`

Usage-based plans meter things your product already tracks: API calls, exports, messages sent.
`entitlementsMeter(entitlements, { meters })` is an `after("ingest")` hook that maps stored events
to `@xtandard/entitlements` meters (numeric features) and consumes them per subject — so the event
stream and the meter can never disagree.

```ts
import { createEntitlements } from "@xtandard/entitlements";
import { entitlementsMeter } from "@xtandard/events/bridges/entitlements";

const entitlements = createEntitlements({ storage, catalog });
const events = createEvents({
  store,
  hooks: entitlementsMeter(entitlements, {
    meters: {
      // feature key → which events consume it, for whom, how much
      "api.calls": { event: "API Called", subject: (e) => e.groupId },
      messages: {
        event: ["Message Sent", "SMS Sent"],
        subject: (e) => e.groupId,
        quantity: (e) => Number(e.properties.count ?? 1),
        where: [{ field: "properties.test", filter: { kind: "boolean", operator: "isNull" } }],
      },
    },
    onDenied: ({ meter, subject }) => log.warn(`${subject} is over ${meter}`),
  }),
});
// after("ingest") → entitlements.consume("acme", "api.calls", 1,
//   { idempotencyKey: "events:7:default:<n>:<messageId>:api.calls", metadata: { project, messageId, event } })
```

- **Server events only (default).** Write keys are public: they sit in browser snippets and
  apps, so a batch sent with one — every HTTP ingest route — can name any `userId` and
  `context.groupId`. Metering those would let anyone bill, or exhaust the quota of, any account
  (`analytics.track("API Called", {}, { context: { groupId: "acme" } })` in a loop). So only
  batches whose `after("ingest")` `source` is `"server"` are metered: in-process `track` /
  `identify` / … and `ingest(messages, { project })` without a write key. A key only your backend
  holds (a server-side Segment SDK posting to `/v1/batch`) can be trusted with
  `serverWriteKeys: ["wk_…"]`; `source: "any"` meters every stored event (trusted clients only).
  Set the project's `clientGroups: "ignore"` as well.
- **Who.** `subject(event)` is the entitlements customer — usually the account (`e.groupId`).
  `null` / `undefined` / `""` skips the event.
- **How much.** `quantity(event)` (default 1). `0` skips; a negative or non-finite number is an
  error (reported, nothing consumed). `where` narrows a meter with the reports' filters.
- **Idempotent.** Each consume carries
  `events:<project length>:<project>:<messageId length>:<messageId>:<meter>` as its idempotency
  key (length-prefixed: meter names have dots and messageIds are client-chosen, so a plain join
  could collide): a replayed event (a re-run hook, a re-import into another store) is applied once **within
  entitlements' `idempotencyTtl`** (24 h by default) — at-least-once beyond it. (A client retry of
  the same `messageId` never reaches the hook: the store dedupes it.)
- **Post-hoc.** The event already happened, so a refused consume (over quota without overage)
  records nothing; it goes to `onDenied` with the result. To _refuse_ an action over quota, call
  `entitlements.consume()` before doing it, and track it afterwards.
- `projects` (only these), `includeBots` (default `false`), `source` (`"server"` / `"any"`),
  `serverWriteKeys`. Events are metered in order; a
  failing consume doesn't stop the rest, and the failures reach `onHookError`.

## Links — clicks in the same store — `bridges/links`

`@xtandard/links` writes clicks, leads and sales to an `AnalyticsSink`.
`linksAnalyticsSink(events, { project })` is one backed by events: they land next to your product
events — _clicked the campaign link → signed up → paid_ is one funnel — and links' dashboards read
them back.

```ts
import { createLinksCore } from "@xtandard/links";
import { linksAnalyticsSink } from "@xtandard/events/bridges/links";

const links = createLinksCore({
  storage,
  analytics: linksAnalyticsSink(events, { project: "links" }),
});
```

**Writes.** Each links event is a `track` in `project` (default `"default"`), named `Link Clicked`,
`Lead` or `Sale` (`eventNames` renames them), at the event's time, with `messageId`
`lnk_<tenant>_<id>` (so a re-sent event is stored once):

| Who                          | Identity                                                                                            |
| ---------------------------- | --------------------------------------------------------------------------------------------------- |
| a click                      | `anonymousId` = the click's `visitor` hash; without one, a per-click id (`lnk_click_<tenant>_<id>`) |
| a lead or sale               | `userId` = `customerId` — your own user id, so conversions join that user's person and funnels      |
| `identify(event)` (override) | returns `{ userId?, anonymousId? }`                                                                 |

Every links field is a snake_case property, so the events filter and break down like any other:
`tenant`, `link` (the link id), `domain`, `slug`, `click_id`, `destination`, `rule_id`, `variant`,
`country`, `continent`, `region`, `city`, `device`, `os`, `browser`, `language`, `referrer`,
`referrer_host`, `ip` (as links' privacy mode left it), `visitor`, `user_agent`, `bot`, `qr`,
`utm_source` / `_medium` / `_campaign` / `_term` / `_content`; leads and sales add `lead_id` /
`sale_id`, `customer_id`, `name`, `metadata`, and sales `amount` (minor units), `currency`,
`invoice_id`. Geo stays in properties: the event's own `country` / `city` columns come from the
events geo resolver at ingest, which a sink call doesn't have.

**Reads.** `query` answers links' `AnalyticsQuery` with trends — a dimension is its property
(`referrer` → `properties.referrer_host`), a filter an `inArray` (`"(none)"` → `isNull`), the tenant
and link ids filters on `properties.tenant` / `.link`; `events()` with event lists, newest first,
`before` as the exclusive `to`. `fromLinksStoredEvent(stored)` maps a stored event back.

**Bots.** Links flags bot clicks; they are stored as `Link Clicked` with `properties.bot: true`
(links' `botClicks`, never its `clicks`) — filter `properties.bot` out of your own click reports —
or not written at all with `bots: "drop"`.

**Against links' own sinks** — the bridge runs links' sink conformance cases (ported into
`test/bridges-links.test.ts`: links' suite isn't importable outside its repo) except those its
capabilities rule out:

- `capabilities.intervals` is `["day"]`: hourly buckets are refused.
- Breakdowns rank the top 50 values per metric (the trends limit): beyond 50 distinct values a
  row's leads or sales may fall into the uncounted rest; `limit` above 50 returns at most 50 rows.
- `uniques` is the distinct persons behind the click visitors (`exactUniques` stores: exact). A
  filter mixing `"(none)"` with values, or over 100 link ids, runs as several disjoint queries:
  every count is exact, `uniques` is their sum (an upper bound).
- No `deleteLink`: events are immutable (erase a person through data rights instead).
- Ranges are bounded by the store's `maxRangeDays` (366 by default).

## See also

- [Hooks](./HOOKS.md) — the `after` events the bridges consume.
- [Identity](./IDENTITY.md) — merges and data rights.
- [ADR 0010](./ADR/0010-ecosystem.md) — the decision.

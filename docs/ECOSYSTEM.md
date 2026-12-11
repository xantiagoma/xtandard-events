# Ecosystem

`@xtandard/events` works on its own. Next to its siblings it answers one question — **what did
people do** — and hands the rest to them (ADR 0010). Every bridge is a plain function over
**structural types**: events never imports a sibling at runtime, so installing it pulls none of
them in, and any object with the right method (a fake in a test, your own logger) fits.

| Bridge                                  | Does                                                                                    | Ships |
| --------------------------------------- | --------------------------------------------------------------------------------------- | ----- |
| `@xtandard/events/bridges/audit`        | identity merges, GDPR erase / access, project and key changes → `@xtandard/audit`       | 0.1   |
| `@xtandard/events/bridges/webhooks`     | stored events (and engine changes) → `@xtandard/webhooks` endpoints: destinations       | 0.1   |
| `@xtandard/events/bridges/flags`        | `@xtandard/flags` evaluations → `Experiment Viewed`; the experiment readout as a funnel | 0.1   |
| `@xtandard/events/bridges/entitlements` | usage events → `@xtandard/entitlements` meters                                          | 0.2   |
| `@xtandard/events/bridges/links`        | `@xtandard/links` clicks → `Link Clicked` in the same store; links' analytics from it   | 0.2   |

The audit and webhooks bridges are `after` hooks: pass them in `createEvents({ hooks })` (an array
composes). They run once the write is committed, and their errors are isolated and reported via
`onHookError` — a failing audit log never undoes an erase, a webhooks outage never fails ingest.

## Audit — `bridges/audit`

`auditHooks(audit, options?)` records every admin-visible change into `@xtandard/audit` (anything
with a compatible `record(input)`):

```ts
import { createAudit } from "@xtandard/audit";
import { auditHooks, projectOf } from "@xtandard/events/bridges/audit";

const audit = createAudit({ storage });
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

`ingest` is never audited — it is the data, not an admin action. The actor comes from the
operation's `{ actor }` option (the panel passes the signed-in operator); merges have none (they
happen during ingest). Options: `tenant` (fixed, or per event; default: the audit log's ambient
tenant), `actionPrefix` (default `"events."`), `events` (the hook types to record; default
`AUDITED_EVENT_TYPES`, all of the above).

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
  re-delivered hook publishes once.
- **Order and failures.** A batch is published in order; one failed publish doesn't stop the rest,
  and the failures are rethrown together (an `AggregateError`) to `onHookError`.
- **Engine changes.** The same bridge publishes `events.person_merged`, `.person_merge_refused`,
  `.person_deleted`, `.person_exported`, `.project_created` / `_updated` / `_deleted`,
  `.key_created` / `.key_revoked`. Their payloads carry ids, counts and the actor id — never a
  person's traits or events, never a whole write key. `types: ["ingest"]` publishes only
  `events.tracked`; `types: [...]` without `"ingest"` only the changes.

`EVENTS_EVENT_TYPES` lists every type with a description (`groupName: "Events"`). `eventPrefix`
renames them all (register the renamed types too).

Ingest is the hot path: publishing is a database write per event in `@xtandard/webhooks` (delivery
happens later, in its dispatcher). For high volumes, forward only the events someone subscribes
to, or batch them yourself in an `after("ingest")` hook.

## Flags — `bridges/flags`

Experiments without an experimentation product: `@xtandard/flags` decides who sees which variant,
events records who saw it and what they did next.

**Exposures.** `flagsExposureTracker(events, options?)` is a flags `onEvaluation` listener. Each
evaluation that resolved to a variant becomes an `Experiment Viewed` track (Segment's A/B testing
spec name) for the evaluated user:

```ts
import { createOpenFeatureProvider } from "@xtandard/flags";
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
funnel rule, [Reports](./REPORTS.md#funnels)). The counts are exact; significance testing is left
to your stats tool.

## Entitlements — metering (designed, 0.2)

Usage-based plans meter things your product already tracks: API calls, exports, seats, messages
sent. The bridge maps event names to `@xtandard/entitlements` features and consumes them per
account, in an `after("ingest")` hook — so the event stream and the meter can never disagree.

```ts
// Sketch — the 0.2 API.
import { meteringHooks } from "@xtandard/events/bridges/entitlements";

createEvents({
  store,
  hooks: meteringHooks(entitlements, {
    meters: {
      "Report Exported": { feature: "exports" }, // 1 per event
      "Message Sent": { feature: "messages", quantity: (e) => Number(e.properties.count ?? 1) },
    },
    customer: (e) => e.groupId, // the account; events without one are not metered
  }),
});
// after("ingest") → entitlements.consume(customer, feature, quantity, { idempotencyKey: messageId })
```

Until then, the same is a dozen lines of your own `after("ingest")` hook. Metering in a hook is
**post-hoc** (the event already happened): to _refuse_ an action over quota, call
`entitlements.consume()` before doing it, and track it afterwards.

## Links — clicks in the same store (designed, 0.2)

`@xtandard/links` writes clicks, leads and sales to an `AnalyticsSink`. The links bridge is a sink
backed by events: clicks become `Link Clicked` events (`anonymousId` = the visitor id,
`properties`: `link`, `domain`, `referrer`, `utm_*`, `device`, `variant`; geo and bot flags carry
over), leads and sales become `Link Lead` / `Link Sale`. Links' own dashboards query it back through
trends with breakdowns, and the same clicks join your product funnels — _clicked the campaign link
→ signed up → paid_ — in one place.

```ts
// Sketch — the 0.2 API.
import { linksAnalyticsSink } from "@xtandard/events/bridges/links";

const links = createLinks({ storage, analytics: linksAnalyticsSink(events, { project: "links" }) });
```

## See also

- [Hooks](./HOOKS.md) — the `after` events the bridges consume.
- [Identity](./IDENTITY.md) — merges and data rights.
- [ADR 0010](./ADR/0010-ecosystem.md) — the decision.

# The xtandard ecosystem × @xtandard/events

How events sits next to its siblings (ADR 0010), with in-memory fakes of the sibling packages so
nothing extra is installed ([`src/fakes.ts`](./src/fakes.ts)).

## What's here

1. **Webhooks destinations.** `webhooksHooks(webhooks, { application, events })`
   (`@xtandard/events/bridges/webhooks`) publishes each stored `Signed Up` / `Order Completed` as
   `events.tracked` to the webhooks application of the event's account — each customer's endpoints
   receive their own events. A second `webhooksHooks` with
   `destinations: [{ name: "warehouse", types: ["track"], format: "segment", batch: true }]` sends
   every track call as Segment messages in one `events.batch`. Register `EVENTS_EVENT_TYPES` first.
2. **Usage metering.** `entitlementsMeter(entitlements, { meters })`
   (`…/bridges/entitlements`) consumes each account's `orders` meter per `Order Completed`, with
   the event's `messageId` as the idempotency key.
3. **Audit.** `auditHooks(audit, { tenant })` (`…/bridges/audit`) records a GDPR erase
   (`events.person_deleted`) with the operator as actor; the webhooks bridge publishes it too.
4. **Experiments.** `flagsExposureTracker(events)` (`…/bridges/flags`) is the flags provider's
   `onEvaluation`: 40 users are split 50/50, each recorded once as `Experiment Viewed` (repeat
   evaluations are deduped); `experimentFunnel()` reads conversion out per variant and
   `experimentReport()` adds the lift, p-value and the sample size the test would need.
5. **Links.** `linksAnalyticsSink(events)` (`…/bridges/links`) stores a short-link click as a
   `Link Clicked` event and answers links' analytics query (clicks by country) from it.

## Run it

```bash
bun run examples:ecosystem --demo   # from the repo root; exits 0
```

With the real packages: `createAudit(…)` for `audit`, `createWebhooksCore(…)` for `webhooks`,
`createOpenFeatureProvider({ storage, onEvaluation: flagsExposureTracker(events) })` for flags,
`createEntitlements(…)` for metering and `createLinks({ analytics: linksAnalyticsSink(events) })`
for links — the shapes in [`src/fakes.ts`](./src/fakes.ts) are the parts used.

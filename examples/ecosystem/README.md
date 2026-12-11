# The xtandard ecosystem × @xtandard/events

How events sits next to its siblings (ADR 0010), with in-memory fakes of the sibling packages so
nothing extra is installed ([`src/fakes.ts`](./src/fakes.ts)).

## What's here

1. **Webhooks destinations.** `webhooksHooks(webhooks, { application, events })`
   (`@xtandard/events/bridges/webhooks`) publishes each stored `Signed Up` / `Order Completed` as
   `events.tracked` to the webhooks application of the event's account — each customer's endpoints
   receive their own events. Register `EVENTS_EVENT_TYPES` first.
2. **Usage metering.** An `after("ingest")` hook consumes an `orders` meter per account — the
   shape the 0.2 entitlements bridge will ship.
3. **Audit.** `auditHooks(audit, { tenant })` (`…/bridges/audit`) records a GDPR erase
   (`events.person_deleted`) with the operator as actor; the webhooks bridge publishes it too.
4. **Experiments.** `flagsExposureTracker(events)` (`…/bridges/flags`) is the flags provider's
   `onEvaluation`: 40 users are split 50/50, each recorded once as `Experiment Viewed` (repeat
   evaluations are deduped), and `experimentFunnel()` reads conversion out per variant.

## Run it

```bash
bun run examples:ecosystem --demo   # from the repo root; exits 0
```

With the real packages: `createAudit(…)` for `audit`, `createWebhooksCore(…)` for `webhooks`,
`createOpenFeatureProvider({ storage, onEvaluation: flagsExposureTracker(events) })` for flags and
`createEntitlements(…)` for metering — the shapes in [`src/fakes.ts`](./src/fakes.ts) are the parts
used.

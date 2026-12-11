// ECOSYSTEM and README "Ecosystem bridges": the audit, webhooks and flags bridges.
import { createEvents } from "@xtandard/events";
import { auditHooks, projectOf, type AuditRecorderLike } from "@xtandard/events/bridges/audit";
import {
  experimentFunnel,
  flagsExposureTracker,
  type FlagEvaluationLike,
} from "@xtandard/events/bridges/flags";
import {
  EVENTS_EVENT_TYPES,
  webhooksHooks,
  type WebhooksPublisherLike,
} from "@xtandard/events/bridges/webhooks";
import { createMemoryEventStore } from "@xtandard/events/store/memory";

// `createAudit(...)` from @xtandard/audit and `createWebhooksCore(...)` from @xtandard/webhooks.
declare const audit: AuditRecorderLike;
declare const webhooks: WebhooksPublisherLike & {
  upsertEventType(input: {
    name: string;
    description: string;
    groupName: string;
  }): Promise<unknown>;
};
// `createOpenFeatureProvider` from @xtandard/flags (its `onEvaluation` listener, structurally).
declare function createOpenFeatureProvider(options: {
  storage: unknown;
  onEvaluation?: (event: FlagEvaluationLike) => void | Promise<void>;
}): unknown;
declare const flagsStorage: unknown;
declare const personId: string;

const store = createMemoryEventStore();

// The webhooks catalog only accepts known event types: register ours once.
for (const type of EVENTS_EVENT_TYPES) await webhooks.upsertEventType(type);

export const events = createEvents({
  store,
  hooks: [
    auditHooks(audit, { tenant: (e) => projectOf(e) }), // one audit tenant per project
    webhooksHooks(webhooks, {
      // each customer's endpoints receive their own account's events
      application: (_, stored) => stored?.groupId ?? "internal",
      events: ["Signed Up", "Order Completed"], // or a predicate: (e) => e.type === "track"
    }),
  ],
});

await events.persons.delete("default", personId, { actor: { id: "admin_1" } });

// Flags: exposures …
export const provider = createOpenFeatureProvider({
  storage: flagsStorage,
  onEvaluation: flagsExposureTracker(events),
});

// … and the readout.
const readout = await experimentFunnel(events, {
  flag: "new-checkout",
  conversionEvent: "Order Completed",
  from: "2026-12-01",
  to: "2026-12-15", // exposures in [from, to); conversions within windowMs (default 14 days)
});
readout.variants.map((v) => [v.variant, v.exposed, v.converted, v.conversion]);

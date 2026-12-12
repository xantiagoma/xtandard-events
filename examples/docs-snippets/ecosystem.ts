// ECOSYSTEM and README "Ecosystem bridges": the audit, webhooks, flags, entitlements and links bridges.
import { createEvents } from "@xtandard/events";
import { auditHooks, projectOf, type AuditRecorderLike } from "@xtandard/events/bridges/audit";
import {
  entitlementsMeter,
  type EntitlementsConsumerLike,
} from "@xtandard/events/bridges/entitlements";
import {
  experimentFunnel,
  experimentReport,
  flagsExposureTracker,
  type FlagEvaluationLike,
} from "@xtandard/events/bridges/flags";
import { linksAnalyticsSink, type LinksAnalyticsSinkLike } from "@xtandard/events/bridges/links";
import {
  EVENTS_EVENT_TYPES,
  webhooksHooks,
  type WebhooksPublisherLike,
} from "@xtandard/events/bridges/webhooks";
import { createMemoryEventStore } from "@xtandard/events/store/memory";

// `createAuditCore(...)` from @xtandard/audit and `createWebhooksCore(...)` from @xtandard/webhooks.
declare const audit: AuditRecorderLike;
declare const webhooks: WebhooksPublisherLike & {
  upsertEventType(input: {
    name: string;
    description: string;
    groupName: string;
  }): Promise<unknown>;
};
// `createOpenFeatureProvider` from @xtandard/flags/openfeature (its `onEvaluation` listener, structurally).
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

// … with significance.
const report = await experimentReport(events, {
  flag: "new-checkout",
  conversion: "Order Completed", // or a step: { event, where }
  from: "2026-12-01",
  to: "2026-12-15",
});
report.variants.map((v) => [v.variant, v.rate, v.interval, v.comparison?.pValue ?? null]);
export const needed = report.sampleSize?.perVariant;

// Webhooks destinations.
export const withDestinations = createEvents({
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

// Entitlements metering (`createEntitlements(...)` from @xtandard/entitlements).
declare const entitlements: EntitlementsConsumerLike;
declare const log: { warn(message: string): void };
export const metered = createEvents({
  store,
  hooks: entitlementsMeter(entitlements, {
    meters: {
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

// Links: `createLinksCore({ storage, analytics })` from @xtandard/links.
declare function createLinksCore(options: {
  storage: unknown;
  analytics: LinksAnalyticsSinkLike;
}): unknown;
declare const linksStorage: unknown;
export const links = createLinksCore({
  storage: linksStorage,
  analytics: linksAnalyticsSink(events, { project: "links" }),
});

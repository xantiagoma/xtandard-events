/**
 * The xtandard ecosystem × @xtandard/events (ADR 0010), with in-memory fakes of the siblings
 * (src/fakes.ts): audit logs for data-rights operations, webhooks destinations, an A/B test read
 * out from flag exposures, and usage metering in an `after("ingest")` hook.
 *
 *   bun run demo     # or, from the repo root: bun run examples:ecosystem --demo
 */
import { createEvents, type EventsHooks } from "@xtandard/events";
import { auditHooks, projectOf } from "@xtandard/events/bridges/audit";
import { experimentFunnel, flagsExposureTracker } from "@xtandard/events/bridges/flags";
import { EVENTS_EVENT_TYPES, webhooksHooks } from "@xtandard/events/bridges/webhooks";
import { createMemoryEventStore } from "@xtandard/events/store/memory";
import { equal, info, ok, runDemo, step } from "../../shared/demo-kit.ts";
import { MESSAGES, PROJECT, RANGE, START } from "../../shared/data.ts";
import { fakeAudit, fakeEntitlements, fakeFlags, fakeWebhooks } from "./fakes.ts";

runDemo("The xtandard ecosystem × @xtandard/events", async () => {
  const audit = fakeAudit();
  const webhooks = fakeWebhooks();
  const entitlements = fakeEntitlements();
  for (const type of EVENTS_EVENT_TYPES) await webhooks.upsertEventType(type);

  // The entitlements bridge is designed for 0.2; until then it is this hook.
  const metering: EventsHooks = {
    async after(event) {
      if (event.type !== "ingest") return;
      for (const e of event.events) {
        if (e.event === "Order Completed" && e.groupId) {
          await entitlements.consume(e.groupId, "orders", 1);
        }
      }
    },
  };

  const events = createEvents({
    store: createMemoryEventStore(),
    hooks: [
      auditHooks(audit, { tenant: (e) => projectOf(e) }),
      webhooksHooks(webhooks, {
        application: (_, stored) => stored?.groupId ?? "internal", // one webhooks app per account
        events: ["Signed Up", "Order Completed"],
      }),
      metering,
    ],
    onHookError: (error) => {
      throw error;
    },
  });

  step("Webhooks: stored events fan out to each account's endpoints");
  await events.ingest(MESSAGES, { project: PROJECT });
  const tracked = webhooks.messages.filter((m) => m.input.eventType === "events.tracked");
  equal(
    tracked.map((m) => `${m.application}:${(m.input.payload as { event: string }).event}`),
    [
      "acme:Signed Up",
      "acme:Order Completed",
      "acme:Signed Up",
      "globex:Signed Up",
      "globex:Order Completed",
      "acme:Order Completed",
    ],
    "events.tracked per account",
  );
  info("idempotency key", tracked[0]!.input.idempotencyKey);

  step("Metering: orders per account");
  equal(Object.fromEntries(entitlements.usage), { "acme:orders": 2, "globex:orders": 1 }, "usage");

  step("Audit: a GDPR erase is recorded with its actor");
  const ben = await events.persons.byDistinctId(PROJECT, "ben");
  await events.persons.delete(PROJECT, ben!.id, { actor: { id: "admin_1", name: "Ada" } });
  const erased = audit.records.find((r) => r.action === "events.person_deleted");
  ok(erased, "events.person_deleted recorded");
  info("record", { actor: erased.actor, metadata: erased.metadata });
  ok(
    webhooks.messages.some((m) => m.input.eventType === "events.person_deleted"),
    "…and published as a webhook",
  );

  step("Flags: exposures from evaluations, the experiment read out by variant");
  const flags = fakeFlags({ onEvaluation: flagsExposureTracker(events) });
  const day = (d: number) => new Date(START + d * 86_400_000).toISOString();
  const users = Array.from({ length: 40 }, (_, i) => `user-${i}`);
  const variants = new Map<string, string>();
  for (const user of users) variants.set(user, flags.evaluate("new-checkout", user, day(1)));
  // Evaluated again later: deduped, still one exposure each.
  for (const user of users) flags.evaluate("new-checkout", user, day(1));
  await flags.settled();
  // "on" converts every other user, "off" every fourth.
  let i = 0;
  for (const user of users) {
    const every = variants.get(user) === "on" ? 2 : 4;
    if (i++ % every === 0) {
      await events.track({ userId: user, event: "Order Completed", timestamp: day(2) });
    }
  }
  const readout = await experimentFunnel(events, {
    project: PROJECT,
    flag: "new-checkout",
    conversionEvent: "Order Completed",
    ...RANGE,
  });
  for (const v of readout.variants) {
    info(`${v.variant}:`, { exposed: v.exposed, converted: v.converted, conversion: v.conversion });
  }
  equal(
    readout.variants.reduce((n, v) => n + v.exposed, 0),
    users.length,
    "every user exposed once",
  );
  const on = readout.variants.find((v) => v.variant === "on")!;
  const off = readout.variants.find((v) => v.variant === "off")!;
  ok(on.conversion > off.conversion, "the new checkout converts better");
});

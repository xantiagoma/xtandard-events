/**
 * The xtandard ecosystem × @xtandard/events (ADR 0010), with in-memory fakes of the siblings
 * (src/fakes.ts): audit logs for data-rights operations, webhooks destinations (per account, and a
 * batched Segment-format warehouse stream), usage metering, an A/B test read out from flag
 * exposures with its significance, and short-link clicks stored as events.
 *
 *   bun run demo     # or, from the repo root: bun run examples:ecosystem --demo
 */
import { createEvents } from "@xtandard/events";
import { auditHooks, projectOf } from "@xtandard/events/bridges/audit";
import { entitlementsMeter } from "@xtandard/events/bridges/entitlements";
import {
  experimentFunnel,
  experimentReport,
  flagsExposureTracker,
} from "@xtandard/events/bridges/flags";
import { linksAnalyticsSink } from "@xtandard/events/bridges/links";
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

  const events = createEvents({
    store: createMemoryEventStore(),
    hooks: [
      auditHooks(audit, { tenant: (e) => projectOf(e) }),
      webhooksHooks(webhooks, {
        application: (_, stored) => stored?.groupId ?? "internal", // one webhooks app per account
        events: ["Signed Up", "Order Completed"],
      }),
      // A second stream: every tracked event, as Segment messages, batched for a warehouse.
      webhooksHooks(webhooks, {
        application: "warehouse",
        types: ["ingest"],
        destinations: [{ name: "warehouse", types: ["track"], format: "segment", batch: true }],
      }),
      // Usage metering: each account's orders consume its "orders" meter, once per event.
      entitlementsMeter(entitlements, {
        meters: { orders: { event: "Order Completed", subject: (e) => e.groupId } },
      }),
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

  step("Destinations: the same events as one Segment-style batch for the warehouse");
  const [batch] = webhooks.messages.filter((m) => m.input.eventType === "events.batch");
  const segment = (batch!.input.payload as { batch: { type: string; event?: string }[] }).batch;
  ok(segment.length > 0 && segment.every((m) => m.type === "track"), "track calls, batched");
  info("first message", segment[0]);

  step("Metering: orders per account (idempotent per event)");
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

  step("Flags: is the lift significant?");
  const report = await experimentReport(events, {
    project: PROJECT,
    flag: "new-checkout",
    conversion: "Order Completed",
    ...RANGE,
  });
  const treated = report.variants.find((v) => !v.control)!;
  info(`${treated.variant} vs ${report.control}:`, {
    lift: treated.comparison?.absoluteLift,
    pValue: treated.comparison?.pValue,
    significant: treated.comparison?.significant,
  });
  info("users needed per variant for a +10 % lift", report.sampleSize?.perVariant);
  ok(report.control === "off", "off is the control");

  step("Links: short-link clicks stored as events, read back by links' analytics");
  const links = linksAnalyticsSink(events, { project: PROJECT });
  const clickAt = day(3);
  await links.ingest([
    {
      type: "click",
      id: "clk_1",
      at: clickAt,
      tenant: "acme",
      linkId: "lnk_launch",
      domain: "go.acme.test",
      slug: "launch",
      destination: "https://acme.test/launch",
      device: "mobile",
      os: "iOS",
      browser: "Safari",
      referrerHost: "(direct)",
      visitor: "v_1",
      country: "US",
      bot: false,
      qr: true,
    },
  ]);
  const stats = await links.query({
    tenant: "acme",
    from: day(0),
    to: day(5),
    groupBy: "country",
  });
  equal(stats.totals.clicks, 1, "links counts the click");
  equal(stats.breakdown?.[0]?.key, "US", "…broken down by country");
});

/**
 * Webhooks destinations (bridges/webhooks) and the Segment mapping (bridges/segment), against a
 * fake shaped like `@xtandard/webhooks`' core: `publish(application, { eventType, payload,
 * timestamp, idempotencyKey })`, which (like the real one) refuses unregistered event types and
 * payloads over 256 KiB.
 */
import { describe, expect, test } from "vitest";
import { toSegmentMessage } from "../src/bridges/segment.ts";
import {
  EVENTS_EVENT_TYPES,
  webhooksHooks,
  type WebhooksDestination,
  type WebhooksPublishInputLike,
} from "../src/bridges/webhooks.ts";
import { createEvents, type EventsOptions } from "../src/engine.ts";
import type { StoredEvent } from "../src/schema.ts";
import { createMemoryStorage } from "../src/storage/memory.ts";
import { createMemoryEventStore } from "../src/store/memory.ts";

const T0 = Date.UTC(2026, 11, 1, 10);

function fakeWebhooks(extraTypes: string[] = []) {
  const types = new Set([...EVENTS_EVENT_TYPES.map((t) => t.name), ...extraTypes]);
  const published: { app: string; input: WebhooksPublishInputLike }[] = [];
  return {
    published,
    async publish(app: string, input: WebhooksPublishInputLike) {
      if (!types.has(input.eventType)) throw new Error(`unknown event type ${input.eventType}`);
      if (JSON.stringify(input.payload).length > 262_144) throw new Error("payload too large");
      if (input.idempotencyKey && !/^[\w.-]{1,256}$/.test(input.idempotencyKey)) {
        throw new Error(`bad idempotency key ${input.idempotencyKey}`);
      }
      published.push({ app, input });
    },
  };
}

function setup(destinations: WebhooksDestination[], extra: Partial<EventsOptions> = {}) {
  const webhooks = fakeWebhooks(["crm.events", "warehouse.events"]);
  const hookErrors: unknown[] = [];
  const events = createEvents({
    store: createMemoryEventStore(),
    storage: createMemoryStorage(),
    now: () => T0,
    onHookError: (e) => void hookErrors.push(e),
    hooks: webhooksHooks(webhooks, { application: "app", destinations }),
    ...extra,
  });
  return { events, webhooks, hookErrors };
}

const of = (published: { input: WebhooksPublishInputLike }[], eventType: string) =>
  published.filter((p) => p.input.eventType === eventType).map((p) => p.input);

const messages = [
  { type: "track", userId: "u1", event: "Signed Up", properties: { plan: "pro" } },
  { type: "track", userId: "u2", event: "Signed Up", properties: { plan: "free" } },
  { type: "page", anonymousId: "a1", name: "Pricing", properties: { path: "/pricing" } },
  { type: "identify", userId: "u1", traits: { email: "u1@x.test" } },
  { type: "track", userId: "u1", event: "Order Completed", properties: { amount: 30 } },
];

describe("webhooks destinations", () => {
  test("names, call types and where filters, per destination", async () => {
    const { events, webhooks } = setup([
      {
        name: "crm",
        eventType: "crm.events",
        types: ["identify", "track"],
        events: ["Signed Up", "$identify"],
      },
      {
        name: "warehouse",
        eventType: "warehouse.events",
        where: [
          { field: "properties.plan", filter: { kind: "text", operator: "eq", value: "pro" } },
        ],
      },
    ]);
    await events.ingest(messages);
    expect(
      of(webhooks.published, "crm.events").map((i) => (i.payload as unknown as StoredEvent).event),
    ).toEqual(["Signed Up", "Signed Up", "$identify"]);
    const warehouse = of(webhooks.published, "warehouse.events");
    expect(warehouse.map((i) => (i.payload as unknown as StoredEvent).distinctId)).toEqual(["u1"]);
    // Destination names keep idempotency keys apart.
    expect(warehouse[0]!.idempotencyKey).toMatch(/^warehouse\.events\.warehouse\.default\./);
  });

  test("Segment format and a transform (drop or reshape)", async () => {
    const { events, webhooks } = setup([
      {
        name: "segment",
        format: "segment",
        transform: (payload, e) =>
          e.type === "identify" ? null : { ...(payload as object), projectId: e.project },
      },
    ]);
    await events.ingest(messages);
    const sent = of(webhooks.published, "events.tracked").map(
      (i) => i.payload as Record<string, unknown>,
    );
    expect(sent).toHaveLength(4);
    expect(sent[0]).toMatchObject({
      type: "track",
      event: "Signed Up",
      userId: "u1",
      properties: { plan: "pro" },
      timestamp: new Date(T0).toISOString(),
      projectId: "default",
    });
    expect(sent[2]).toMatchObject({ type: "page", name: "Pricing", anonymousId: "a1" });
    expect(sent[2]).not.toHaveProperty("userId");
  });

  test("sampling is deterministic and keeps a user's stream together", async () => {
    const run = async (sampleBy?: "messageId") => {
      const { events, webhooks } = setup([
        { name: "s", sample: 0.5, ...(sampleBy ? { sampleBy } : {}) },
      ]);
      await events.ingest(
        Array.from({ length: 200 }, (_, i) => ({
          type: "track",
          userId: `u${i % 40}`,
          event: "Tick",
          messageId: `m${i}`,
        })),
      );
      return of(webhooks.published, "events.tracked").map(
        (i) => i.payload as unknown as StoredEvent,
      );
    };
    const first = await run();
    const again = await run();
    expect(again.map((e) => e.messageId)).toEqual(first.map((e) => e.messageId));
    const users = new Set(first.map((e) => e.distinctId));
    expect(users.size).toBeGreaterThan(10);
    expect(users.size).toBeLessThan(30);
    // Every kept user is kept whole (5 events each).
    expect(first.length).toBe(users.size * 5);
    const byMessage = await run("messageId");
    expect(byMessage.length).toBeGreaterThan(60);
    expect(byMessage.length).toBeLessThan(140);
    const none = setup([{ name: "none", sample: 0 }]);
    await none.events.ingest(messages);
    expect(none.webhooks.published).toHaveLength(0);
  });

  test("batches: Segment batch shape, size and byte limits, per application", async () => {
    const { events, webhooks } = setup([
      {
        name: "bulk",
        format: "segment",
        batch: { maxSize: 2 },
        application: (_, stored) => (stored?.userId === "u2" ? "acme" : "app"),
      },
    ]);
    await events.ingest(messages);
    const batches = webhooks.published.filter((p) => p.input.eventType === "events.batch");
    expect(
      batches.map((b) => [b.app, (b.input.payload as { batch: unknown[] }).batch.length]),
    ).toEqual([
      ["app", 2],
      ["app", 2],
      ["acme", 1],
    ]);
    expect(batches[0]!.input.payload).toMatchObject({
      batch: [{ type: "track", event: "Signed Up" }, { type: "page" }],
      sentAt: new Date(T0).toISOString(),
    });
    const keys = batches.map((b) => b.input.idempotencyKey);
    expect(new Set(keys).size).toBe(3);

    // Re-delivering the same stored events yields the same keys (dedupe downstream).
    const again = setup([{ name: "bulk", batch: true }]);
    const again2 = setup([{ name: "bulk", batch: true }]);
    await again.events.ingest(messages.map((m, i) => ({ ...m, messageId: `k${i}` })));
    await again2.events.ingest(messages.map((m, i) => ({ ...m, messageId: `k${i}` })));
    expect(again.webhooks.published.map((p) => p.input.idempotencyKey)).toEqual(
      again2.webhooks.published.map((p) => p.input.idempotencyKey),
    );

    const big = setup([{ name: "big", batch: { maxBytes: 3_000 } }]);
    await big.events.ingest(
      Array.from({ length: 6 }, (_, i) => ({
        type: "track",
        userId: "u",
        event: "Blob",
        properties: { blob: "x".repeat(1_000), i },
      })),
    );
    const sizes = big.webhooks.published.map(
      (p) => (p.input.payload as { batch: unknown[] }).batch.length,
    );
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(6);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(2);
  });

  test("bots skipped unless included; a failing destination doesn't stop the others", async () => {
    const { events, webhooks, hookErrors } = setup(
      [
        { name: "bad", eventType: "nope.unregistered" },
        { name: "bots", includeBots: true },
      ],
      { bots: { mode: "keep" } },
    );
    await events.ingest([{ type: "page", anonymousId: "a", name: "Home" }], {
      userAgent: "Googlebot/2.1 (+http://www.google.com/bot.html)",
    });
    await events.ingest([{ type: "page", anonymousId: "b", name: "Home" }]);
    expect(webhooks.published.map((p) => (p.input.payload as unknown as StoredEvent).bot)).toEqual([
      true,
      false,
    ]);
    expect(hookErrors).toHaveLength(1); // "bad" skipped the bot event, failed on the other
    expect((hookErrors[0] as Error).message).toMatch(/unknown event type nope/);
  });

  test("an async transform; empty destinations publish engine changes only", async () => {
    const { events, webhooks } = setup([
      { name: "enrich", transform: async (p) => ({ wrapped: p }) },
    ]);
    await events.track({ userId: "u1", event: "X" });
    expect(webhooks.published[0]!.input.payload).toMatchObject({ wrapped: { event: "X" } });

    const quiet = setup([]);
    await quiet.events.ingest(messages);
    await quiet.events.projects.create({ id: "web" });
    expect(quiet.webhooks.published.map((p) => p.input.eventType)).toEqual([
      "events.project_created",
    ]);
  });

  test("bad destinations fail fast", () => {
    const w = fakeWebhooks();
    expect(() => webhooksHooks(w, { application: "a", destinations: [{ name: "a b" }] })).toThrow(
      /name/,
    );
    expect(() =>
      webhooksHooks(w, { application: "a", destinations: [{ name: "s", sample: 2 }] }),
    ).toThrow(/sample/);
    expect(() =>
      webhooksHooks(w, {
        application: "a",
        destinations: [
          {
            name: "w",
            where: [{ field: "nope", filter: { kind: "text", operator: "eq", value: "" } }],
          },
        ],
      }),
    ).toThrow(/unknown field/);
  });
});

describe("toSegmentMessage", () => {
  const base: StoredEvent = {
    id: "e1",
    project: "default",
    messageId: "m1",
    type: "track",
    event: "Order Completed",
    distinctId: "u1",
    userId: "u1",
    anonymousId: "a1",
    groupId: "acme",
    timestamp: T0,
    receivedAt: T0 + 1000,
    sentAt: T0 + 500,
    properties: { amount: 30 },
    traits: null,
    context: { library: { name: "analytics.js" }, location: { latitude: 1 } },
    ip: "h_abc",
    country: "US",
    region: null,
    city: "Boston",
    bot: false,
  };

  test("track: ids, times, context (ip, location, account)", () => {
    expect(toSegmentMessage(base)).toEqual({
      type: "track",
      messageId: "m1",
      event: "Order Completed",
      userId: "u1",
      anonymousId: "a1",
      properties: { amount: 30 },
      timestamp: new Date(T0).toISOString(),
      receivedAt: new Date(T0 + 1000).toISOString(),
      sentAt: new Date(T0 + 500).toISOString(),
      context: {
        library: { name: "analytics.js" },
        ip: "h_abc",
        location: { latitude: 1, country: "US", city: "Boston" },
        groupId: "acme",
      },
    });
  });

  test("page, identify, group, alias; bots flagged", () => {
    const page = toSegmentMessage({
      ...base,
      type: "page",
      event: "$page",
      properties: { name: "Pricing", category: "Docs", path: "/p" },
      bot: true,
    });
    expect(page).toMatchObject({ name: "Pricing", category: "Docs", context: { bot: true } });
    expect(page).not.toHaveProperty("event");
    const identify = toSegmentMessage({
      ...base,
      type: "identify",
      event: "$identify",
      traits: { a: 1 },
    });
    expect(identify.traits).toEqual({ a: 1 });
    expect(identify).not.toHaveProperty("properties");
    const group = toSegmentMessage({ ...base, type: "group", event: "$group", traits: null });
    expect(group).toMatchObject({ groupId: "acme", traits: {} });
    expect(group.context).not.toHaveProperty("groupId");
    const alias = toSegmentMessage({
      ...base,
      type: "alias",
      event: "$alias",
      properties: { previousId: "a0" },
      anonymousId: null,
      sentAt: null,
      ip: null,
      country: null,
      city: null,
      groupId: null,
      context: {},
    });
    expect(alias).toEqual({
      type: "alias",
      messageId: "m1",
      userId: "u1",
      previousId: "a0",
      timestamp: new Date(T0).toISOString(),
      receivedAt: new Date(T0 + 1000).toISOString(),
      context: {},
    });
  });
});

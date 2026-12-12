/**
 * The entitlements metering bridge against a fake shaped like `@xtandard/entitlements`:
 * `consume(customer, feature, amount, { idempotencyKey, metadata })` with per-customer
 * idempotency claims (a repeated key returns `{ allowed: true, duplicate: true }` and consumes
 * nothing) and a hard limit per feature (over it: `{ allowed: false }`, nothing recorded).
 */
import { describe, expect, test } from "vitest";
import {
  entitlementsMeter,
  meterIdempotencyKey,
  type EntitlementsDenial,
  type EntitlementsMeterOptions,
} from "../src/bridges/entitlements.ts";
import { createEvents, type EventsOptions } from "../src/engine.ts";
import { createMemoryStorage } from "../src/storage/memory.ts";
import { createMemoryEventStore } from "../src/store/memory.ts";

function fakeEntitlements(limits: Record<string, number> = {}) {
  const usage = new Map<string, number>();
  const claims = new Set<string>();
  const calls: {
    customer: string;
    feature: string;
    amount: number;
    key?: string;
    metadata?: unknown;
  }[] = [];
  return {
    usage,
    calls,
    async consume(
      customer: string,
      feature: string,
      amount = 1,
      options: { idempotencyKey?: string; metadata?: Record<string, unknown> } = {},
    ) {
      calls.push({
        customer,
        feature,
        amount,
        key: options.idempotencyKey,
        metadata: options.metadata,
      });
      const claim = options.idempotencyKey ? `${customer}/${options.idempotencyKey}` : null;
      if (claim && claims.has(claim)) return { allowed: true, duplicate: true };
      const k = `${customer}:${feature}`;
      const next = (usage.get(k) ?? 0) + amount;
      if (limits[feature] !== undefined && next > limits[feature]) {
        return { allowed: false, reason: "limit_reached" };
      }
      if (claim) claims.add(claim);
      usage.set(k, next);
      return { allowed: true, reason: "within_limit" };
    },
  };
}

function setup(
  entitlements: ReturnType<typeof fakeEntitlements>,
  options: Partial<EntitlementsMeterOptions> = {},
  extra: Partial<EventsOptions> = {},
) {
  const hookErrors: unknown[] = [];
  const events = createEvents({
    store: createMemoryEventStore(),
    storage: createMemoryStorage(),
    onHookError: (e) => void hookErrors.push(e),
    hooks: entitlementsMeter(entitlements, {
      meters: {
        "api.calls": { event: "API Called", subject: (e) => e.groupId },
        messages: {
          event: ["Message Sent", "SMS Sent"],
          quantity: (e) => Number(e.properties.count ?? 1),
          subject: (e) => e.groupId,
          // Filters read like SQL: a missing property is NULL (`ne true` would skip it too).
          where: [{ field: "properties.test", filter: { kind: "boolean", operator: "isNull" } }],
        },
      },
      ...options,
    }),
    ...extra,
  });
  return { events, hookErrors };
}

const inAcme = { context: { groupId: "acme" } };

describe("entitlementsMeter", () => {
  test("meters matching events per subject, with quantities", async () => {
    const ent = fakeEntitlements();
    const { events } = setup(ent);
    await events.track({ userId: "u1", event: "API Called", ...inAcme });
    await events.track({ userId: "u1", event: "API Called", ...inAcme });
    await events.track({
      userId: "u2",
      event: "Message Sent",
      properties: { count: 3 },
      context: { groupId: "globex" },
    });
    await events.track({
      userId: "u2",
      event: "SMS Sent",
      properties: { count: 2 },
      context: { groupId: "globex" },
    });
    await events.track({
      userId: "u2",
      event: "SMS Sent",
      properties: { test: true },
      context: { groupId: "globex" },
    }); // where
    await events.track({ userId: "u3", event: "API Called" }); // no account: not metered
    await events.track({ userId: "u1", event: "Page Viewed", ...inAcme }); // no meter
    expect(Object.fromEntries(ent.usage)).toEqual({ "acme:api.calls": 2, "globex:messages": 5 });
    expect(ent.calls[0]).toMatchObject({
      customer: "acme",
      feature: "api.calls",
      amount: 1,
      metadata: { project: "default", event: "API Called" },
    });
    expect(ent.calls[0]!.key).toMatch(/^events:7:default:\d+:.+:api\.calls$/);
  });

  test("idempotent per event × meter: a replayed event consumes once", async () => {
    const ent = fakeEntitlements();
    const { events } = setup(ent);
    await events.track({ userId: "u1", event: "API Called", messageId: "m1", ...inAcme });
    // The store dedupes the same messageId, so the hook doesn't even see it again…
    await events.track({ userId: "u1", event: "API Called", messageId: "m1", ...inAcme });
    expect(ent.calls).toHaveLength(1);
    // …and a second engine on another store (a replayed import) hits the idempotency key.
    const second = setup(ent);
    await second.events.track({ userId: "u1", event: "API Called", messageId: "m1", ...inAcme });
    expect(ent.calls).toHaveLength(2);
    expect(ent.calls[1]!.key).toBe(ent.calls[0]!.key);
    expect(ent.usage.get("acme:api.calls")).toBe(1);
    expect(meterIdempotencyKey({ project: "p", messageId: "m" } as never, "x")).toBe(
      "events:1:p:1:m:x",
    );
    // Meter names contain dots and messageIds are client-chosen: no two tuples share a key.
    const key = (project: string, messageId: string, meter: string) =>
      meterIdempotencyKey({ project, messageId } as never, meter);
    expect(key("p", "m.api", "calls")).not.toBe(key("p", "m", "api.calls"));
    expect(key("p", "m:1", "x")).not.toBe(key("p", "m", "1:x"));
    expect(key("a:1", "b", "c")).not.toBe(key("a", "1:b", "c"));
  });

  test("denied consumes reach onDenied; errors are isolated and reported", async () => {
    const ent = fakeEntitlements({ "api.calls": 1 });
    const denials: EntitlementsDenial[] = [];
    const { events, hookErrors } = setup(ent, { onDenied: (d) => void denials.push(d) });
    await events.ingest([
      { type: "track", userId: "u1", event: "API Called", ...inAcme },
      { type: "track", userId: "u1", event: "API Called", ...inAcme },
      { type: "track", userId: "u1", event: "Message Sent", properties: { count: "x" }, ...inAcme },
      { type: "track", userId: "u1", event: "Message Sent", properties: { count: -1 }, ...inAcme },
      { type: "track", userId: "u1", event: "Message Sent", properties: { count: 0 }, ...inAcme },
      { type: "track", userId: "u1", event: "Message Sent", ...inAcme },
    ]);
    expect(denials).toHaveLength(1);
    expect(denials[0]).toMatchObject({
      meter: "api.calls",
      subject: "acme",
      quantity: 1,
      result: { allowed: false },
    });
    expect(Object.fromEntries(ent.usage)).toEqual({ "acme:api.calls": 1, "acme:messages": 1 });
    expect(hookErrors).toHaveLength(1);
    expect((hookErrors[0] as AggregateError).errors.map((e) => (e as Error).name)).toEqual([
      "RangeError",
      "RangeError",
    ]);
  });

  test("server events only by default: a write-key batch (browser, HTTP) can't bill an account", async () => {
    const keys = { projects: [{ id: "default", writeKeys: ["wk_public", "wk_backend"] }] };
    const msg = (messageId: string) => ({
      type: "track",
      userId: "attacker",
      event: "API Called",
      messageId,
      ...inAcme,
    });
    const ent = fakeEntitlements();
    const { events } = setup(ent, {}, keys);
    await events.ingest([msg("w1")], { writeKey: "wk_public" });
    await events.ingest([msg("w2")], { writeKey: "wk_backend" });
    expect(ent.calls).toHaveLength(0);
    await events.track({ userId: "u1", event: "API Called", messageId: "s1", ...inAcme });
    await events.ingest([msg("s2")], { project: "default" });
    expect(ent.calls.map((c) => c.metadata)).toMatchObject([
      { messageId: "s1" },
      { messageId: "s2" },
    ]);

    // A key only your backend holds (a server-side Segment SDK) can be trusted by name…
    const trusted = fakeEntitlements();
    const one = setup(trusted, { serverWriteKeys: ["wk_backend"] }, keys);
    await one.events.ingest([msg("w1")], { writeKey: "wk_public" });
    await one.events.ingest([msg("w2")], { writeKey: "wk_backend" });
    expect(trusted.calls.map((c) => c.metadata)).toMatchObject([{ messageId: "w2" }]);
    // …or every source metered (`source: "any"`: client-sent events bill too).
    const any = fakeEntitlements();
    const all = setup(any, { source: "any" }, keys);
    await all.events.ingest([msg("w1")], { writeKey: "wk_public" });
    expect(any.calls).toHaveLength(1);
  });

  test("the after(ingest) event says where the batch came from", async () => {
    const seen: unknown[] = [];
    const events = createEvents({
      store: createMemoryEventStore(),
      storage: createMemoryStorage(),
      projects: [{ id: "default", writeKeys: ["wk_k"] }],
      hooks: {
        after: (e) => {
          if (e.type === "ingest") seen.push([e.source, e.writeKey]);
        },
      },
    });
    await events.track({ userId: "u", event: "A" });
    await events.ingest([{ type: "track", userId: "u", event: "B" }], { writeKey: "wk_k" });
    expect(seen).toEqual([
      ["server", null],
      ["write-key", "wk_k"],
    ]);
  });

  test("projects filter, bots skipped unless included, bad meters fail fast", async () => {
    const ent = fakeEntitlements();
    const { events } = setup(
      ent,
      { projects: ["web"] },
      { projects: [{ id: "web" }, { id: "ios" }] },
    );
    await events.track({ project: "ios", userId: "u", event: "API Called", ...inAcme });
    await events.track({ project: "web", userId: "u", event: "API Called", ...inAcme });
    expect(ent.calls.map((c) => c.key?.split(":")[2])).toEqual(["web"]);

    const bots = fakeEntitlements();
    for (const includeBots of [false, true]) {
      const { events: e } = setup(bots, { includeBots }, { bots: { mode: "keep" } });
      await e.ingest(
        [
          {
            type: "track",
            userId: "u",
            event: "API Called",
            messageId: `b${includeBots}`,
            ...inAcme,
          },
        ],
        {
          userAgent: "Googlebot/2.1 (+http://www.google.com/bot.html)",
        },
      );
    }
    expect(bots.calls).toHaveLength(1);

    expect(() =>
      entitlementsMeter(ent, { meters: { x: { event: [], subject: () => "a" } } }),
    ).toThrow(/event name/);
    expect(() =>
      entitlementsMeter(ent, {
        meters: {
          x: {
            event: "e",
            subject: () => "a",
            where: [{ field: "bad", filter: { kind: "text", operator: "eq", value: "" } }],
          },
        },
      }),
    ).toThrow(/unknown field/);
  });
});

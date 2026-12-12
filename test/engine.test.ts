import * as v from "valibot";
import { describe, expect, test, vi } from "vitest";
import { defineCatalog } from "../src/catalog.ts";
import { fromSegment } from "../src/importers.ts";
import { createEvents, personExportJson, toNdjson, type EventsOptions } from "../src/engine.ts";
import type { AfterEvent, BeforeEvent, EventsHooks } from "../src/hooks/contract.ts";
import { headerGeo } from "../src/ingest/geo.ts";
import { createMemoryStorage } from "../src/storage/memory.ts";
import { createMemoryEventStore } from "../src/store/memory.ts";
import type { EventStore } from "../src/store/contract.ts";
import type { StoredEvent } from "../src/schema.ts";
import type { Catalog } from "../src/catalog.ts";

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 2, 2, 10); // a Monday
const CHROME =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";

function setup<C extends Catalog | undefined = undefined>(extra: Partial<EventsOptions<C>> = {}) {
  let t = T0;
  const store = createMemoryEventStore();
  const storage = createMemoryStorage();
  const before: BeforeEvent[] = [];
  const after: AfterEvent[] = [];
  const recorder: EventsHooks = {
    before: (e) => void before.push(e),
    after: (e) => void after.push(e),
  };
  const events = createEvents<C>({
    store,
    storage,
    now: () => t,
    ip: { salt: "secret" },
    hooks: recorder,
    ...extra,
  } as EventsOptions<C>);
  return {
    events,
    store,
    storage,
    before,
    after,
    setNow: (ms: number) => (t = ms),
    advance: (ms: number) => (t += ms),
    types: (list: { type: string }[]) => list.map((e) => e.type),
  };
}

describe("a realistic Segment session", () => {
  test("anonymous pages → identify → group → track → alias, one person, one account", async () => {
    const { events, setNow, after } = setup();
    const at = (min: number) => new Date(T0 + min * 60_000).toISOString();
    setNow(T0 + 60 * 60_000);

    const r1 = await events.ingest(
      [
        { type: "page", anonymousId: "anon-1", name: "Home", messageId: "m1", timestamp: at(0) },
        { type: "page", anonymousId: "anon-1", name: "Pricing", messageId: "m2", timestamp: at(1) },
        {
          type: "identify",
          anonymousId: "anon-1",
          userId: "user-1",
          traits: { email: "ana@example.com", name: "Ana" },
          messageId: "m3",
          timestamp: at(2),
        },
        {
          type: "group",
          userId: "user-1",
          groupId: "acme",
          traits: { name: "Acme Inc", plan: "pro" },
          messageId: "m4",
          timestamp: at(3),
        },
        {
          type: "track",
          userId: "user-1",
          event: "Project Created",
          properties: { template: "blank" },
          messageId: "m5",
          timestamp: at(4),
        },
        {
          type: "alias",
          previousId: "legacy-7",
          userId: "user-1",
          messageId: "m6",
          timestamp: at(5),
        },
      ],
      { context: { userAgent: CHROME } },
    );
    expect(r1).toEqual({ accepted: 6, duplicates: 0, dropped: 0, rejected: [] });

    const person = (await events.persons.byDistinctId("default", "anon-1"))!;
    expect(person.distinctIds.sort()).toEqual(["anon-1", "legacy-7", "user-1"]);
    expect(person).toMatchObject({
      identified: true,
      traits: { email: "ana@example.com", name: "Ana" },
      groups: ["acme"],
      firstSeen: T0,
      lastSeen: T0 + 5 * 60_000,
    });
    expect(await events.groups.get("default", "acme")).toMatchObject({
      traits: { name: "Acme Inc", plan: "pro" },
      memberCount: 1,
    });

    const timeline = await events.persons.timeline({ project: "default", personId: person.id });
    expect(timeline.items.map((e) => e.messageId)).toEqual(["m6", "m5", "m4", "m3", "m2", "m1"]);
    const byId = Object.fromEntries(timeline.items.map((e) => [e.messageId, e]));
    expect(byId.m1).toMatchObject({ event: "$page", properties: { name: "Home" }, groupId: null });
    expect(byId.m4!.groupId).toBe("acme");
    expect(byId.m5).toMatchObject({
      event: "Project Created",
      groupId: "acme",
      distinctId: "user-1",
    });
    expect(byId.m1!.id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);

    const account = await events.groups.timeline({ project: "default", groupId: "acme" });
    expect(account.items.map((e) => e.messageId)).toEqual(["m6", "m5", "m4"]);

    // Reports see one person.
    const trends = await events.query.trends({
      project: "default",
      from: T0 - DAY,
      to: T0 + DAY,
      interval: "day",
      series: [{ event: "$any", math: "uniques" }],
    });
    expect(trends.lines[0]!.total).toBe(1);
    const funnel = await events.query.funnel({
      project: "default",
      from: T0 - DAY,
      to: T0 + DAY,
      steps: [{ event: "$page" }, { event: "Project Created" }],
    });
    expect(funnel.overall.steps.map((s) => s.count)).toEqual([1, 1]);

    expect(after.map((e) => e.type)).toEqual(["ingest"]);
  });

  test("an anonymous visitor who logs into a known account merges into it", async () => {
    const { events, after, before } = setup();
    await events.identify({ userId: "u1", traits: { plan: "pro" } });
    await events.page({ anonymousId: "phone", name: "Home" });
    const anon = await events.persons.byDistinctId("default", "phone");
    await events.identify({ userId: "u1", anonymousId: "phone" });
    const merged = await events.persons.byDistinctId("default", "phone");
    expect(merged!.id).not.toBe(anon!.id);
    expect(merged!.distinctIds.sort()).toEqual(["phone", "u1"]);
    expect(before.filter((e) => e.type === "person.merge")).toHaveLength(1);
    expect(after.find((e) => e.type === "person.merge")).toMatchObject({
      from: anon!.id,
      into: merged!.id,
      reason: "identify",
    });
  });

  test("two identified users never merge implicitly: person.merge_refused", async () => {
    const { events, after } = setup();
    await events.identify({ userId: "u1", anonymousId: "device" });
    await events.identify({ userId: "u2" });
    await events.track({ userId: "u2", anonymousId: "device", event: "Logged In" });
    const one = await events.persons.byDistinctId("default", "u1");
    const two = await events.persons.byDistinctId("default", "u2");
    expect(one!.id).not.toBe(two!.id);
    expect(after.find((e) => e.type === "person.merge_refused")).toMatchObject({
      from: one!.id,
      into: two!.id,
      reason: "identified",
    });
  });

  test("a before(person.merge) denial skips the merge without failing ingest", async () => {
    const { events, after } = setup({
      hooks: {
        before(e) {
          if (e.type === "person.merge") throw new Error("not now");
        },
        after(e) {
          if (e.type === "person.merge_refused") refusals.push(e.reason);
        },
      },
    });
    const refusals: string[] = [];
    await events.identify({ userId: "u1" });
    await events.page({ anonymousId: "a" });
    await events.identify({ userId: "u1", anonymousId: "a" });
    expect(refusals).toEqual(["denied"]);
    expect(after).toEqual([]);
  });
});

describe("ingest", () => {
  test("idempotent re-ingest: duplicates are counted, not stored twice", async () => {
    const { events, store } = setup();
    const batch = [
      { type: "track", event: "A", anonymousId: "x", messageId: "1" },
      // No messageId but a client timestamp: the content hash dedupes retries.
      { type: "track", event: "B", anonymousId: "x", timestamp: new Date(T0).toISOString() },
    ];
    expect(await events.ingest(batch)).toMatchObject({ accepted: 2, duplicates: 0 });
    expect(await events.ingest(batch)).toMatchObject({ accepted: 0, duplicates: 2 });
    // The same messageId twice in one batch.
    expect(
      await events.ingest([
        { type: "track", event: "C", anonymousId: "x", messageId: "z" },
        { type: "track", event: "C", anonymousId: "x", messageId: "z" },
      ]),
    ).toMatchObject({ accepted: 1, duplicates: 1 });
    expect((await store.events({ project: "default" })).items).toHaveLength(3);
  });

  test("no messageId and no timestamp: every occurrence is a new event (Segment semantics)", async () => {
    const { events, store } = setup();
    const message = { type: "track", userId: "u1", event: "Clicked" };
    expect(await events.ingest([message, message])).toMatchObject({ accepted: 2, duplicates: 0 });
    expect(await events.ingest([message])).toMatchObject({ accepted: 1, duplicates: 0 });
    expect((await store.events({ project: "default" })).items).toHaveLength(3);
  });

  test("repeated in-process calls are not deduped; messageId and timestamp are stamped at call time", async () => {
    const { events, store, setNow } = setup();
    await events.track({ userId: "u1", event: "Clicked" });
    setNow(T0 + 5000);
    await events.track({ userId: "u1", event: "Clicked" });
    const items = (await store.events({ project: "default" })).items;
    expect(items.map((e) => e.timestamp).sort()).toEqual([T0, T0 + 5000]);
    for (const e of items) expect(e.messageId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    // A given messageId / timestamp is kept.
    await events.track({ userId: "u1", event: "Clicked", messageId: "m-1", timestamp: T0 - DAY });
    await events.track({ userId: "u1", event: "Clicked", messageId: "m-1", timestamp: T0 - DAY });
    const kept = (await store.events({ project: "default" })).items.filter(
      (e) => e.messageId === "m-1",
    );
    expect(kept).toHaveLength(1);
    expect(kept[0]!.timestamp).toBe(T0 - DAY);
  });

  test("bad messages are rejected individually", async () => {
    const { events } = setup();
    const r = await events.ingest([
      { type: "track", event: "ok", anonymousId: "x" },
      { type: "track", anonymousId: "x", messageId: "bad-1" },
      "nope",
      { type: "track", event: "big", anonymousId: "x", properties: { s: "x".repeat(40_000) } },
    ]);
    expect(r.accepted).toBe(1);
    expect(r.rejected).toEqual([
      { index: 1, messageId: "bad-1", code: "invalid", reason: "event is required for track" },
      { index: 2, code: "invalid", reason: "message must be an object" },
      { index: 3, code: "too_large", reason: "message is larger than 32 KB" },
    ]);
  });

  test("batch limit, non-arrays, unknown projects and write keys", async () => {
    const { events } = setup();
    const many = Array.from({ length: 20 }, () => ({
      type: "track",
      event: "x",
      anonymousId: "a",
      properties: { s: "x".repeat(30_000) },
    }));
    await expect(events.ingest(many)).rejects.toMatchObject({ name: "PayloadTooLargeError" });
    await expect(events.ingest("x" as never)).rejects.toMatchObject({ name: "ValidationError" });
    await expect(events.ingest([], { project: "nope" })).rejects.toMatchObject({
      name: "UnknownProjectError",
    });
    await expect(events.ingest([], { writeKey: "wk_nope" })).rejects.toMatchObject({
      name: "InvalidWriteKeyError",
    });
    await events.projects.create({ id: "web" });
    await events.projects.create({ id: "ios" });
    const key = await events.keys.create("web", { label: "site" });
    const r = await events.ingest([{ type: "track", event: "x", anonymousId: "a" }], {
      writeKey: key.key,
    });
    expect(r.accepted).toBe(1);
    expect((await events.query.events({ project: "web" })).items).toHaveLength(1);
    await expect(events.ingest([], { writeKey: key.key, project: "ios" })).rejects.toMatchObject({
      name: "InvalidWriteKeyError",
    });
    await events.keys.revoke(key.key);
    await expect(events.ingest([], { writeKey: key.key })).rejects.toMatchObject({
      name: "InvalidWriteKeyError",
    });
  });

  test("static projects and their write keys", async () => {
    const { events } = setup({ projects: [{ id: "app", writeKeys: ["app-key"], ipMode: "keep" }] });
    await events.ingest(
      [{ type: "track", event: "x", anonymousId: "a", context: { ip: "1.2.3.4" } }],
      {
        writeKey: "app-key",
      },
    );
    const [e] = (await events.query.events({ project: "app" })).items;
    expect(e!.ip).toBe("1.2.3.4");
    await expect(events.projects.update("app", { name: "x" })).rejects.toMatchObject({
      name: "ReadonlyError",
    });
    await expect(events.keys.create("app")).rejects.toMatchObject({ name: "ReadonlyError" });
    await expect(events.keys.revoke("app-key")).rejects.toMatchObject({ name: "ReadonlyError" });
    await expect(events.projects.delete("app")).rejects.toMatchObject({ name: "ReadonlyError" });
  });

  test("clock skew: corrected against the server clock", async () => {
    const { events, setNow } = setup();
    setNow(T0);
    const clientNow = T0 + 3 * 3600_000; // client clock 3 h ahead
    await events.ingest([
      {
        type: "track",
        event: "x",
        anonymousId: "a",
        messageId: "skewed",
        timestamp: new Date(clientNow - 60_000).toISOString(),
        sentAt: new Date(clientNow).toISOString(),
      },
      {
        type: "track",
        event: "y",
        anonymousId: "a",
        messageId: "future",
        timestamp: T0 + 5 * 3600_000,
      },
    ]);
    const items = (await events.query.events({ project: "default" })).items;
    const skewed = items.find((e) => e.messageId === "skewed")!;
    expect(skewed.timestamp).toBe(T0 - 60_000);
    expect(skewed.context.originalTimestamp).toBe(new Date(clientNow - 60_000).toISOString());
    expect(skewed.receivedAt).toBe(T0);
    expect(items.find((e) => e.messageId === "future")!.timestamp).toBe(T0);
  });

  test("bots: dropped by default, kept and flagged with botMode keep", async () => {
    const { events, store } = setup();
    const bot = { type: "page", anonymousId: "crawler", context: { userAgent: "Googlebot/2.1" } };
    const r = await events.ingest([
      bot,
      { type: "page", anonymousId: "human", context: { userAgent: CHROME } },
    ]);
    expect(r).toMatchObject({ accepted: 1, dropped: 1 });
    // A server SDK with an HTTP-library user agent is not a bot.
    expect(
      await events.ingest([{ type: "track", event: "Server", userId: "u" }], {
        userAgent: "analytics-node-next/1.0 node-fetch",
      }),
    ).toMatchObject({ accepted: 1, dropped: 0 });

    await events.projects.update("default", { botMode: "keep" });
    expect(await events.ingest([{ ...bot, messageId: "kept" }])).toMatchObject({ accepted: 1 });
    const kept = (await store.events({ project: "default", includeBots: true })).items.find(
      (e) => e.messageId === "kept",
    )!;
    expect(kept).toMatchObject({ bot: true, context: { bot: true } });
    expect(await events.persons.byDistinctId("default", "crawler")).toBeNull();
    // Bots never count in reports.
    expect(
      (await events.query.events({ project: "default" })).items.map((e) => e.messageId),
    ).not.toContain("kept");
  });

  test("custom bot patterns and detector", async () => {
    const a = setup({ bots: { patterns: ["InternalProbe"] } });
    expect(
      await a.events.ingest([
        { type: "page", anonymousId: "x", context: { userAgent: "InternalProbe/1" } },
      ]),
    ).toMatchObject({ dropped: 1 });
    const b = setup({ bots: { detect: (ua) => ua === "" } });
    expect(await b.events.ingest([{ type: "page", anonymousId: "x" }])).toMatchObject({
      dropped: 1,
    });
  });

  test("ip modes: hash (default), drop, keep; geo runs before hashing", async () => {
    const seen: (string | undefined)[] = [];
    const { events } = setup({
      geo: async (request, ip) => {
        seen.push(ip);
        return headerGeo()(request, ip);
      },
    });
    const request = new Request("http://x/", {
      headers: { "cf-ipcountry": "de", "cf-ipcity": "Berlin" },
    });
    await events.ingest([{ type: "track", event: "x", anonymousId: "a", messageId: "h" }], {
      ip: "203.0.113.7",
      request,
    });
    const hashed = (await events.query.events({ project: "default" })).items[0]!;
    expect(hashed.ip).toMatch(/^[0-9a-f]{32}$/);
    expect(hashed).toMatchObject({ country: "DE", city: "Berlin", region: null });
    expect(hashed.context.ip).toBeUndefined();
    expect(seen).toEqual(["203.0.113.7"]);

    await events.projects.update("default", { ipMode: "drop" });
    await events.ingest([{ type: "track", event: "x", anonymousId: "a", messageId: "d" }], {
      ip: "203.0.113.7",
    });
    await events.projects.update("default", { ipMode: "keep" });
    await events.ingest(
      [
        {
          type: "track",
          event: "x",
          anonymousId: "a",
          messageId: "k",
          context: { ip: "198.51.100.1" },
        },
      ],
      { ip: "203.0.113.7" },
    );
    const items = (await events.query.events({ project: "default" })).items;
    const by = (id: string) => items.find((e) => e.messageId === id)!;
    expect(by("d").ip).toBeNull();
    expect(by("k").ip).toBe("198.51.100.1");
  });

  test("ingest hooks: before sees the batch and can deny it; after sees what was stored", async () => {
    const { events, before, after } = setup();
    await events.ingest(
      [
        { type: "track", event: "A", anonymousId: "x", messageId: "1" },
        { type: "track", anonymousId: "x" },
      ],
      { request: new Request("http://x/"), ip: "1.1.1.1" },
    );
    await events.ingest([{ type: "track", event: "A", anonymousId: "x", messageId: "1" }]);
    const b = before.filter((e) => e.type === "ingest");
    expect(b).toHaveLength(2);
    expect(b[0]).toMatchObject({ project: "default", meta: { ip: "1.1.1.1" } });
    expect("request" in (b[0] as { meta: object }).meta).toBe(false);
    const a = after.filter((e) => e.type === "ingest");
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ duplicates: 0, rejected: [{ index: 1 }] });
    expect((a[0] as { events: readonly unknown[] }).events).toHaveLength(1);

    const denied = setup({
      hooks: {
        before(e) {
          if (e.type === "ingest") throw new Error("quota exceeded");
        },
      },
    });
    await expect(
      denied.events.ingest([{ type: "track", event: "A", anonymousId: "x" }]),
    ).rejects.toThrow(/quota/);
    expect((await denied.store.events({ project: "default" })).items).toEqual([]);
  });
});

describe("export round-trip", () => {
  test("an NDJSON export re-imported through fromSegment rebuilds the same identities", async () => {
    const { events, advance } = setup();
    await events.track({ anonymousId: "old", event: "Visited" });
    advance(1000);
    await events.page({ anonymousId: "a1", name: "Home" });
    advance(1000);
    await events.identify({ anonymousId: "a1", userId: "u1", traits: { email: "u1@example.com" } });
    advance(1000);
    await events.alias({ previousId: "old", userId: "u1" });
    advance(1000);
    await events.group({ userId: "u1", groupId: "acme" });
    const original = (await events.persons.byDistinctId("default", "u1"))!;
    expect([...original.distinctIds].sort()).toEqual(["a1", "old", "u1"]);

    const alias = (await events.query.events({ project: "default", events: ["$alias"] })).items[0]!;
    expect(alias.properties.previousId).toBe("old");

    const text = await new Response(toNdjson(events.export({ project: "default" }))).text();
    const fresh = setup().events;
    const messages = text
      .trim()
      .split("\n")
      .map((line) => fromSegment(JSON.parse(line)));
    const result = await fresh.ingest(messages);
    expect(result).toMatchObject({ accepted: 5, rejected: [] });
    const copy = (await fresh.persons.byDistinctId("default", "u1"))!;
    expect([...copy.distinctIds].sort()).toEqual(["a1", "old", "u1"]);
    expect(copy.groups).toEqual(["acme"]);
    expect(copy.traits).toMatchObject({ email: "u1@example.com" });
  });
});

describe("client groups", () => {
  test('clientGroups "ignore": write-key ingest can\'t set context.groupId or send group calls', async () => {
    const { events, store } = setup();
    await events.projects.create({ id: "web", clientGroups: "ignore" });
    const key = await events.keys.create("web");
    // Server-side (in-process) calls are trusted: u1 belongs to acme.
    await events.group({ project: "web", userId: "u1", groupId: "acme" });
    const r = await events.ingest(
      [
        { type: "track", userId: "u1", event: "Viewed", context: { groupId: "victim" } },
        { type: "group", userId: "u1", groupId: "victim", traits: { name: "Pwned" } },
      ],
      { writeKey: key.key },
    );
    expect(r).toMatchObject({ accepted: 1, dropped: 1, rejected: [] });
    const viewed = (await store.events({ project: "web" })).items.find(
      (e) => e.event === "Viewed",
    )!;
    expect(viewed.groupId).toBe("acme");
    expect(await events.groups.get("web", "victim")).toBeNull();
    expect((await events.persons.byDistinctId("web", "u1"))!.groups).toEqual(["acme"]);
    // In-process calls with context.groupId are still trusted.
    await events.track({
      project: "web",
      userId: "u1",
      event: "Did",
      context: { groupId: "beta" },
    });
    const did = (await store.events({ project: "web" })).items.find((e) => e.event === "Did")!;
    expect(did.groupId).toBe("beta");
    // The default ("trust") keeps Segment's behaviour.
    expect((await events.projects.get("default"))!.clientGroups ?? "trust").toBe("trust");
    await expect(
      events.projects.create({ id: "bad", clientGroups: "nope" as never }),
    ).rejects.toMatchObject({ name: "ValidationError" });
  });
});

describe("tracking plan", () => {
  const catalog = defineCatalog({
    events: {
      "Signed Up": v.object({ plan: v.picklist(["free", "pro"]) }),
      "Order Completed": v.object({ total: v.number() }),
    },
    unknown: "allow",
    onViolation: "allow",
  });

  test("allow: violations are stored and flagged in context.violations", async () => {
    const { events, store } = setup({ catalog });
    await events.track({ anonymousId: "a", event: "Signed Up", properties: { plan: "pro" } });
    await events.track({ anonymousId: "a", event: "Anything", properties: { x: 1 } });
    await events.ingest([
      { type: "track", anonymousId: "a", event: "Signed Up", properties: { plan: "gold" } },
    ]);
    const items = (await store.events({ project: "default" })).items;
    expect(items).toHaveLength(3);
    const flagged = items.filter((e) => e.context.violations);
    expect(flagged).toHaveLength(1);
    expect(flagged[0]!.context.violations).toEqual([{ message: expect.any(String), path: "plan" }]);
  });

  test("reject: violations and unknown names are rejected; in-process calls throw", async () => {
    const strict = defineCatalog({
      events: { "Signed Up": v.object({ plan: v.picklist(["free", "pro"]) }) },
      unknown: "reject",
      onViolation: "reject",
    });
    const { events } = setup({ catalog: strict });
    const r = await events.ingest([
      {
        type: "track",
        anonymousId: "a",
        event: "Signed Up",
        properties: { plan: "gold" },
        messageId: "v",
      },
      { type: "track", anonymousId: "a", event: "Other", messageId: "u" },
      { type: "page", anonymousId: "a", name: "Pages are never checked" },
    ]);
    expect(r.accepted).toBe(1);
    expect(r.rejected).toEqual([
      {
        index: 0,
        messageId: "v",
        code: "catalog_violation",
        reason: 'event "Signed Up" violates the tracking plan',
        issues: [{ message: expect.any(String), path: "plan" }],
      },
      {
        index: 1,
        messageId: "u",
        code: "unknown_event",
        reason: 'event "Other" is not in the tracking plan',
      },
    ]);
    await expect(
      events.track({ anonymousId: "a", event: "Signed Up", properties: { plan: "gold" as "pro" } }),
    ).rejects.toMatchObject({ name: "CatalogViolationError", event: "Signed Up" });
    await expect(
      events.track({
        anonymousId: "a",
        event: "Other" as "Signed Up",
        properties: { plan: "pro" },
      }),
    ).rejects.toMatchObject({ name: "CatalogViolationError" });
    await expect(
      events.track({ event: "Signed Up", properties: { plan: "pro" } }),
    ).rejects.toMatchObject({
      name: "ValidationError",
    });
  });
});

describe("GDPR", () => {
  test("an erase that interleaves with an in-flight ingest leaves nothing behind", async () => {
    const base = createMemoryEventStore();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let gated = false;
    const store: EventStore = Object.assign(Object.create(base) as EventStore, {
      insertEvents: async (e: StoredEvent[]) => {
        if (gated) await gate;
        return base.insertEvents(e);
      },
    });
    const events = createEvents({ store, storage: createMemoryStorage() });
    await events.identify({ userId: "alice", traits: { email: "a@example.com" }, messageId: "m1" });
    const person = await events.persons.byDistinctId("default", "alice");
    gated = true;
    const inflight = events.ingest([
      { type: "track", userId: "alice", event: "Paid", messageId: "m2" },
    ]);
    await new Promise((r) => setTimeout(r, 10));
    const erased = events.persons.delete("default", person!.id);
    await new Promise((r) => setTimeout(r, 10));
    gated = false;
    release();
    await inflight;
    await erased;
    expect((await events.query.events({ project: "default" })).items).toEqual([]);
    expect(await events.persons.byDistinctId("default", "alice")).toBeNull();
  });

  test("export then delete a person (all mapped ids), with hooks", async () => {
    const { events, after, before } = setup();
    await events.page({ anonymousId: "a1" });
    await events.identify({ anonymousId: "a1", userId: "u1", traits: { email: "x@example.com" } });
    await events.group({ userId: "u1", groupId: "acme", traits: { name: "Acme" } });
    await events.track({ userId: "u1", event: "Did" });
    await events.track({ anonymousId: "other", event: "Did" });
    const person = (await events.persons.byDistinctId("default", "u1"))!;

    const exported = await events.persons.export("default", person.id, { actor: { id: "admin" } });
    expect(exported.person.id).toBe(person.id);
    expect(exported.groups.map((g) => g.id)).toEqual(["acme"]);
    // Events are streamed from the store, not buffered; the after hook fires once read.
    expect(Array.isArray(exported.events)).toBe(false);
    expect(after.find((e) => e.type === "person.export")).toBeUndefined();
    const exportedEvents: StoredEvent[] = [];
    for await (const e of exported.events) exportedEvents.push(e);
    expect(exportedEvents).toHaveLength(4);
    expect(after.find((e) => e.type === "person.export")).toMatchObject({
      events: 4,
      actor: { id: "admin" },
    });
    // The JSON document keeps the { exportedAt, person, groups, events: [...] } shape.
    const again = await events.persons.export("default", person.id);
    const doc = JSON.parse(await new Response(personExportJson(again)).text());
    expect(doc).toMatchObject({ person: { id: person.id }, groups: [{ id: "acme" }] });
    expect(doc.events.map((e: StoredEvent) => e.id)).toEqual(exportedEvents.map((e) => e.id));

    const result = await events.persons.delete("default", person.id);
    expect(result).toEqual({ events: 4, identities: 2 });
    expect(await events.persons.get("default", person.id)).toBeNull();
    expect(await events.persons.byDistinctId("default", "a1")).toBeNull();
    expect((await events.query.events({ project: "default" })).items).toHaveLength(1);
    expect(before.map((e) => e.type)).toContain("person.delete");
    expect(after.find((e) => e.type === "person.delete")).toMatchObject({ result });

    await expect(events.persons.delete("default", person.id)).rejects.toMatchObject({
      name: "NotFoundError",
    });
    await expect(events.persons.export("default", "nope")).rejects.toMatchObject({
      name: "NotFoundError",
    });
  });
});

describe("queries", () => {
  test("validation, limits and unknown projects", async () => {
    const { events } = setup();
    await expect(
      events.query.trends({
        project: "default",
        from: 0,
        to: 400 * DAY,
        interval: "day",
        series: [{ event: "$any", math: "total" }],
      }),
    ).rejects.toMatchObject({ name: "ReportLimitError" });
    await expect(
      events.query.trends({
        project: "default",
        from: 0,
        to: DAY,
        interval: "hour" as never,
        series: [{ event: "$any", math: "total" }],
      }),
    ).rejects.toMatchObject({ name: "ValidationError" });
    await expect(
      events.query.funnel({ project: "default", from: 0, to: DAY, steps: [{ event: "a" }] }),
    ).rejects.toMatchObject({ name: "ValidationError" });
    await expect(
      events.query.retention({
        project: "default",
        from: 0,
        to: DAY,
        interval: "day",
        periods: 99,
      }),
    ).rejects.toMatchObject({ name: "ReportLimitError" });
    await expect(
      events.query.trends({
        project: "nope",
        from: 0,
        to: DAY,
        interval: "day",
        series: [{ event: "$any", math: "total" }],
      }),
    ).rejects.toMatchObject({ name: "UnknownProjectError" });
    await expect(events.query.events({ project: "default", limit: 0 })).rejects.toMatchObject({
      name: "ValidationError",
    });
    await expect(events.query.eventNames("nope")).rejects.toMatchObject({
      name: "UnknownProjectError",
    });
    expect(
      await events.query.retention({ project: "default", from: 0, to: DAY, interval: "day" }),
    ).toMatchObject({
      periods: 8,
    });
  });

  test("maintenance: UnsupportedError without the store method; else runs under the lock", async () => {
    const events = createEvents({ store: createMemoryEventStore() });
    await expect(events.maintenance.rebuildRollups("default")).rejects.toMatchObject({
      name: "UnsupportedError",
    });
    await expect(events.maintenance.reconcilePersons("default")).rejects.toMatchObject({
      name: "UnsupportedError",
    });

    const base = createMemoryEventStore();
    const calls: string[] = [];
    const store: EventStore = {
      ...base,
      capabilities: { ...base.capabilities, identityLocks: true },
      async withProjectLock(project, fn) {
        calls.push(`lock ${project}`);
        return fn(store);
      },
      async rebuildRollups(project) {
        calls.push(`rebuild ${project}`);
        return { rows: 1, fixed: 0 };
      },
      async reconcilePersons(project, options) {
        calls.push(`reconcile ${project} ${options?.graceMs}`);
        return { emptyPersons: 0, danglingIdentities: 0, unresolvedEvents: 0 };
      },
    };
    const locked = createEvents({ store });
    expect(await locked.maintenance.rebuildRollups("app")).toEqual({ rows: 1, fixed: 0 });
    expect((await locked.maintenance.reconcilePersons("app", { graceMs: 5 })).emptyPersons).toBe(0);
    expect(calls).toEqual(["lock app", "rebuild app", "lock app", "reconcile app 5"]);
    const ro = createEvents({ store, readonly: true });
    await expect(ro.maintenance.rebuildRollups("app")).rejects.toMatchObject({
      name: "ReadonlyError",
    });
  });

  test("missing capabilities → UnsupportedError", async () => {
    const store = createMemoryEventStore({
      capabilities: { funnels: false, retention: false, trends: false, timelines: false },
    });
    const events = createEvents({ store });
    const range = { project: "default", from: 0, to: DAY };
    await expect(
      events.query.trends({ ...range, interval: "day", series: [{ event: "x", math: "total" }] }),
    ).rejects.toMatchObject({ name: "UnsupportedError" });
    await expect(
      events.query.funnel({ ...range, steps: [{ event: "a" }, { event: "b" }] }),
    ).rejects.toMatchObject({ name: "UnsupportedError" });
    await expect(events.query.retention({ ...range, interval: "day" })).rejects.toMatchObject({
      name: "UnsupportedError",
    });
    await expect(
      events.persons.timeline({ project: "default", personId: "p" }),
    ).rejects.toMatchObject({ name: "UnsupportedError" });
    await expect(events.query.events({ project: "default", groupId: "g" })).rejects.toMatchObject({
      name: "UnsupportedError",
    });
  });

  test("event names, property keys, lists, export and NDJSON", async () => {
    const { events, advance } = setup();
    await events.track({ anonymousId: "a", event: "A", properties: { k: 1 } });
    await events.group({ anonymousId: "a", groupId: "g1" });
    expect((await events.query.eventNames("default")).map((e) => e.event).sort()).toEqual([
      "$group",
      "A",
    ]);
    expect(await events.query.propertyKeys("default", "A")).toContain("k");
    // eventNames is cached per project for 10 s (engine clock).
    await events.track({ anonymousId: "a", event: "B" });
    expect((await events.query.eventNames("default")).map((e) => e.event)).not.toContain("B");
    advance(10_000);
    expect((await events.query.eventNames("default")).map((e) => e.event)).toContain("B");
    expect((await events.persons.list({ project: "default" })).items).toHaveLength(1);
    expect((await events.groups.list({ project: "default" })).items.map((g) => g.id)).toEqual([
      "g1",
    ]);
    const exported: string[] = [];
    for await (const e of events.export({ project: "default" })) exported.push(e.event);
    expect(exported).toEqual(["A", "$group", "B"]);
    expect(() => events.export({ project: "" })).toThrow(/project/);

    const text = await new Response(toNdjson(events.export({ project: "default" }))).text();
    expect(
      text
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l).event),
    ).toEqual(["A", "$group", "B"]);
    expect(await new Response(toNdjson([{ a: 1 }, { b: 2 }])).text()).toBe('{"a":1}\n{"b":2}\n');
  });
});

describe("projects and keys through the engine", () => {
  test("hooks with actors; a before hook can deny", async () => {
    const { events, before, after } = setup();
    const actor = { id: "admin" };
    const project = await events.projects.create({ id: "web", name: "Web" }, { actor });
    await events.projects.update("web", { name: "Website" }, { actor });
    const key = await events.keys.create("web", { label: "browser" }, { actor });
    await events.keys.revoke(key.key, { actor });
    expect(await events.keys.revoke(key.key)).toMatchObject({ revokedAt: expect.any(String) });
    expect(await events.keys.list("web")).toHaveLength(1);
    expect(await events.keys.lookup(key.key)).toBeNull();
    await events.projects.delete("web", { actor });
    expect(await events.projects.get("web")).toBeNull();

    expect(before.map((e) => e.type)).toEqual([
      "project.create",
      "project.update",
      "key.create",
      "key.revoke",
      "project.delete",
    ]);
    expect(after.map((e) => e.type)).toEqual(before.map((e) => e.type));
    expect(after[0]).toMatchObject({ project, actor });
    expect(after[1]).toMatchObject({ project: { name: "Website" }, previous: { name: "Web" } });
    expect((before[2] as { key: { key: string } }).key.key).toBe(key.key);

    await expect(events.keys.revoke("wk_unknown")).rejects.toMatchObject({ name: "NotFoundError" });
    await expect(events.projects.create({ id: "Bad Id" })).rejects.toMatchObject({
      name: "ValidationError",
    });
    expect(before).toHaveLength(5); // validation fails before hooks run

    const denied = setup({
      hooks: {
        before(e) {
          if (e.type === "project.create") throw new Error("nope");
        },
      },
    });
    await expect(denied.events.projects.create({ id: "x" })).rejects.toThrow("nope");
    expect(await denied.events.projects.get("x")).toBeNull();
  });

  test("deleting a project drops its events; the implicit default can be reset", async () => {
    const { events, store } = setup();
    await events.projects.create({ id: "web" });
    await events.track({ project: "web", anonymousId: "a", event: "x" });
    await events.projects.delete("web");
    expect((await store.events({ project: "web" })).items).toEqual([]);
    await events.track({ anonymousId: "a", event: "x" });
    await events.projects.delete("default");
    expect((await store.events({ project: "default" })).items).toEqual([]);
    expect(await events.projects.get("default")).not.toBeNull();
  });

  test("the default memory storage warns once on managed writes", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const events = createEvents({ store: createMemoryEventStore() });
    await events.projects.create({ id: "a" });
    await events.projects.create({ id: "b" });
    const calls = warn.mock.calls.filter((c) => String(c[0]).includes("stored in memory"));
    expect(calls.length).toBeLessThanOrEqual(1);
    warn.mockRestore();
  });
});

describe("engine modes", () => {
  test("readonly blocks every write", async () => {
    const { events } = setup({ readonly: true });
    expect(events.readonly).toBe(true);
    for (const run of [
      () => events.track({ anonymousId: "a", event: "x" }),
      () => events.ingest([]),
      () => events.projects.create({ id: "x" }),
      () => events.projects.update("default", { name: "x" }),
      () => events.projects.delete("default"),
      () => events.keys.create("default"),
      () => events.keys.revoke("k"),
      () => events.persons.delete("default", "p"),
    ]) {
      await expect(run()).rejects.toMatchObject({ name: "ReadonlyError" });
    }
    expect(await events.projects.list()).toHaveLength(1);
  });

  test("batched in-process calls: queued, flushed by size, timer, flush() and close()", async () => {
    vi.useFakeTimers();
    try {
      const errors: unknown[] = [];
      const { events, store } = setup({
        batch: { maxSize: 3, intervalMs: 500 },
        onError: (e) => errors.push(e),
      });
      const count = async () => (await store.events({ project: "default" })).items.length;
      await events.track({ anonymousId: "a", event: "1" });
      await events.track({ anonymousId: "a", event: "1" }); // a repeat is its own event
      expect(await count()).toBe(0);
      await events.track({ anonymousId: "a", event: "3" }); // size flush
      await events.flush();
      expect(await count()).toBe(3);

      await events.page({ anonymousId: "a" });
      await vi.advanceTimersByTimeAsync(600); // timer flush
      // The timer only starts the flush; its ingest (Web Crypto, store) settles on real
      // microtasks/macrotasks, so poll instead of asserting on the next tick (flaked under load).
      await vi.waitFor(async () => expect(await count()).toBe(4), { timeout: 5000, interval: 20 });

      await events.track({ anonymousId: "a", event: "" }); // rejected → onError
      await events.track({ project: "nope", anonymousId: "a", event: "x" }); // throws → onError
      await events.close();
      expect(errors.map((e) => (e as Error).name)).toEqual([
        "ValidationError",
        "UnknownProjectError",
      ]);
      await expect(events.track({ anonymousId: "a", event: "late" })).rejects.toThrow(/closed/);
    } finally {
      vi.useRealTimers();
    }
  });

  test("in-process calls: all six types, project override, type errors", async () => {
    const { events, store } = setup();
    await events.projects.create({ id: "ios" });
    await events.track({ anonymousId: "a", event: "T", properties: { n: 1 } });
    await events.page({ anonymousId: "a", name: "P" });
    await events.screen({ project: "ios", anonymousId: "a", name: "S" });
    await events.identify({ anonymousId: "a", userId: "u", traits: { name: "N" } });
    await events.group({ userId: "u", groupId: "g" });
    await events.alias({ previousId: "old", userId: "u" });
    expect((await store.events({ project: "default" })).items.map((e) => e.type).sort()).toEqual([
      "alias",
      "group",
      "identify",
      "page",
      "track",
    ]);
    expect((await store.events({ project: "ios" })).items[0]).toMatchObject({
      type: "screen",
      properties: { name: "S" },
    });
    await expect(events.track(null as never)).rejects.toMatchObject({ name: "ValidationError" });
    expect(() => createEvents({} as never)).toThrow(/store/);
  });
});

describe("time zones (ADR 0014)", () => {
  test("reports bucket in the project's timezone unless the query names one", async () => {
    const { events, setNow } = setup({
      projects: [{ id: "ny", timezone: "America/New_York" }],
    });
    setNow(Date.UTC(2026, 2, 12));
    // 03:30Z on Mar 9 is Mar 8, 23:30 in New York (EDT)
    await events.track({
      project: "ny",
      userId: "u1",
      event: "A",
      timestamp: "2026-03-09T03:30:00Z",
    });
    await events.flush();
    const q = {
      project: "ny",
      from: "2026-03-08T00:00:00-05:00",
      to: "2026-03-10T00:00:00-04:00",
      interval: "day" as const,
      series: [{ event: "A", math: "total" as const }],
    };
    const local = await events.query.trends(q);
    expect(local.lines[0]!.buckets).toEqual([
      { at: "2026-03-08T00:00:00.000-05:00", value: 1 },
      { at: "2026-03-09T00:00:00.000-04:00", value: 0 },
    ]);
    const utc = await events.query.trends({ ...q, timeZone: "UTC" });
    expect(utc.lines[0]!.buckets.map((b) => b.at)).toEqual([
      "2026-03-08T00:00:00.000Z",
      "2026-03-09T00:00:00.000Z",
      "2026-03-10T00:00:00.000Z",
    ]);
    expect(utc.lines[0]!.buckets.map((b) => b.value)).toEqual([0, 1, 0]);
    const cohorts = await events.query.retention({
      project: "ny",
      from: q.from,
      to: q.to,
      interval: "day",
      periods: 1,
    });
    expect(cohorts.cohorts.map((c) => [c.at, c.size])).toEqual([
      ["2026-03-08T00:00:00.000-05:00", 1],
      ["2026-03-09T00:00:00.000-04:00", 0],
    ]);
  });

  test("a UTC-only store refuses project zones and zoned queries", async () => {
    const store = createMemoryEventStore({ capabilities: { timeZones: false } });
    expect(() =>
      createEvents({ store, projects: [{ id: "ny", timezone: "America/New_York" }] }),
    ).toThrow(/UTC only/);
    const events = createEvents({ store, storage: createMemoryStorage() });
    await expect(events.projects.create({ id: "web", timezone: "Europe/Berlin" })).rejects.toThrow(
      expect.objectContaining({ name: "ValidationError" }),
    );
    expect((await events.projects.create({ id: "web", timezone: "UTC" })).timezone).toBe("UTC");
    await expect(
      events.query.trends({
        project: "web",
        from: 0,
        to: 86_400_000,
        interval: "day",
        series: [{ event: "A", math: "total" }],
        timeZone: "Europe/Berlin",
      }),
    ).rejects.toThrow(expect.objectContaining({ name: "ReportLimitError" }));
  });
});

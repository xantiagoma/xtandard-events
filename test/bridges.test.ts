import { describe, expect, test } from "vitest";
import {
  AUDITED_EVENT_TYPES,
  auditHooks,
  EVENTS_AUDIT_ACTIONS,
  eventsAuditActions,
  type AuditRecordInputLike,
} from "../src/bridges/audit.ts";
import { EVENT_NAMES, maskKey, projectOf } from "../src/bridges/events.ts";
import { cohort } from "../src/index.ts";
import {
  EXPOSURE_EVENT,
  experimentFunnel,
  flagsExposureTracker,
  type ExposureTrackCall,
  type FlagEvaluationLike,
} from "../src/bridges/flags.ts";
import {
  EVENTS_EVENT_TYPES,
  webhooksHooks,
  type WebhooksPublishInputLike,
} from "../src/bridges/webhooks.ts";
import { createEvents, type EventsOptions } from "../src/engine.ts";
import { createMemoryStorage } from "../src/storage/memory.ts";
import { createMemoryEventStore } from "../src/store/memory.ts";

const T0 = Date.UTC(2026, 11, 1, 10);
const iso = (ms: number) => new Date(ms).toISOString();
const actor = { id: "admin_1", name: "Ada", email: "ada@acme.test", type: "user" };

function setup(extra: Partial<EventsOptions> = {}) {
  let t = T0;
  const hookErrors: unknown[] = [];
  const events = createEvents({
    store: createMemoryEventStore(),
    storage: createMemoryStorage(),
    now: () => t,
    ip: { salt: "s" },
    onHookError: (error) => void hookErrors.push(error),
    ...extra,
  });
  return { events, hookErrors, advance: (ms: number) => (t += ms) };
}

/** An anonymous visit and a signed-in one, then identify ties them (a merge). */
async function identityScript(events: ReturnType<typeof setup>["events"]) {
  await events.track({ anonymousId: "anon-1", event: "Viewed Pricing" });
  await events.track({ userId: "u1", event: "Signed Up" });
  await events.identify({ anonymousId: "anon-1", userId: "u1", traits: { email: "u1@x.test" } });
}

describe("EVENTS_AUDIT_ACTIONS", () => {
  test("covers every audited hook type, exactly; the prefix is configurable", () => {
    const names = AUDITED_EVENT_TYPES.map((t) => `events.${EVENT_NAMES[t]}`).sort();
    expect(Object.keys(EVENTS_AUDIT_ACTIONS).sort()).toEqual(names);
    // Every after-hook type but ingest is audited.
    expect([...AUDITED_EVENT_TYPES].sort()).toEqual(
      (Object.keys(EVENT_NAMES) as (keyof typeof EVENT_NAMES)[])
        .filter((t) => t !== "ingest")
        .sort(),
    );
    expect(Object.keys(eventsAuditActions("analytics."))).toContain("analytics.person_deleted");
    for (const spec of Object.values(EVENTS_AUDIT_ACTIONS)) {
      expect(spec).toMatchObject({ description: expect.any(String), group: "Analytics" });
    }
  });

  test("every action the bridge emits is in the catalog, with its target types", async () => {
    const recorded: AuditRecordInputLike[] = [];
    const audit = { record: (input: AuditRecordInputLike) => void recorded.push(input) };
    const { events } = setup({ hooks: auditHooks(audit) });
    await events.track({ anonymousId: "a", event: "Viewed" });
    await events.identify({ anonymousId: "a", userId: "u1" }); // merge
    await events.identify({ userId: "u2" });
    await events.identify({ anonymousId: "b", userId: "u3" });
    await events.alias({ previousId: "u2", userId: "u1" }); // explicit merge
    await events.identify({ anonymousId: "b", userId: "u1" }); // refused: b's person is identified
    const person = (await events.persons.byDistinctId("default", "u1"))!;
    for await (const _ of (await events.persons.export("default", person.id, { actor })).events);
    await events.persons.delete("default", person.id, { actor });
    const project = await events.projects.create({ id: "ios", name: "iOS" }, { actor });
    await events.projects.update(project.id, { botMode: "keep" }, { actor });
    const key = await events.keys.create("ios", { label: "app" }, { actor });
    await events.keys.revoke(key.key, { actor });
    const c = await events.cohorts.create("ios", { name: "Buyers", filter: cohort.did("Paid") });
    await events.cohorts.update("ios", c.id, { name: "Purchasers" });
    await events.cohorts.delete("ios", c.id);
    await events.projects.delete("ios", { actor });

    const emitted = new Set(recorded.map((r) => r.action));
    expect([...emitted].sort()).toEqual(Object.keys(EVENTS_AUDIT_ACTIONS).sort());
    for (const r of recorded) {
      const spec = EVENTS_AUDIT_ACTIONS[r.action as keyof typeof EVENTS_AUDIT_ACTIONS];
      expect(spec, r.action).toBeDefined();
      for (const t of r.targets ?? []) expect(spec.targets).toContain(t.type);
    }
  });
});

describe("auditHooks", () => {
  test("systemActor: custom, or false to leave the actor out", async () => {
    const recorded: AuditRecordInputLike[] = [];
    const audit = { record: (input: AuditRecordInputLike) => void recorded.push(input) };
    const custom = setup({ hooks: auditHooks(audit, { systemActor: { id: "svc:ingest" } }) });
    await custom.events.track({ anonymousId: "a", event: "X" });
    await custom.events.track({ userId: "u", event: "X" });
    await custom.events.identify({ anonymousId: "a", userId: "u" }); // merge: no operator
    expect(recorded.at(-1)!.actor).toEqual({ id: "svc:ingest" });
    const none = setup({ hooks: auditHooks(audit, { systemActor: false }) });
    await none.events.track({ anonymousId: "b", event: "X" });
    await none.events.track({ userId: "v", event: "X" });
    await none.events.identify({ anonymousId: "b", userId: "v" });
    expect(recorded.at(-1)!.actor).toBeUndefined();
  });

  test("records merges, erase, export, project and key changes; never ingest", async () => {
    const recorded: AuditRecordInputLike[] = [];
    const audit = { record: (input: AuditRecordInputLike) => void recorded.push(input) };
    const { events } = setup({ hooks: auditHooks(audit, { tenant: (e) => projectOf(e) }) });

    await events.track({ anonymousId: "anon-1", event: "Viewed Pricing" }); // ingest: not audited
    await events.track({ userId: "u1", event: "Signed Up" });
    await events.identify({ anonymousId: "anon-1", userId: "u1" }); // merge
    const person = (await events.persons.byDistinctId("default", "u1"))!;
    const personExport = await events.persons.export("default", person.id, { actor });
    for await (const _ of personExport.events); // the export hook fires once the events are read
    await events.persons.delete("default", person.id, { actor });
    const project = await events.projects.create({ id: "ios", name: "iOS" }, { actor });
    await events.projects.update(project.id, { ipMode: "drop" }, { actor });
    const key = await events.keys.create("ios", { label: "app" }, { actor });
    await events.keys.revoke(key.key, { actor });
    await events.projects.delete("ios", { actor });

    expect(recorded.map((r) => r.action)).toEqual([
      "events.person_merged",
      "events.person_exported",
      "events.person_deleted",
      "events.project_created",
      "events.project_updated",
      "events.key_created",
      "events.key_revoked",
      "events.project_deleted",
    ]);
    expect(recorded.map((r) => r.tenant)).toEqual([
      "default",
      "default",
      "default",
      "ios",
      "ios",
      "ios",
      "ios",
      "ios",
    ]);
    const [merged, exported, erased, created, updated, keyCreated] = recorded;
    // Merges are ingest-driven: no operator, so the system actor (audit rejects actor-less events).
    expect(merged!.actor).toEqual({ id: "system:events", type: "system" });
    expect(merged!.targets).toEqual([
      { type: "person", id: person.id },
      { type: "person", id: expect.any(String) },
    ]);
    expect(merged!.metadata).toMatchObject({ project: "default", reason: "identify" });
    expect(exported).toMatchObject({
      actor,
      targets: [{ type: "person", id: person.id }],
      metadata: { project: "default", events: 3 },
    });
    expect(erased!.metadata).toEqual({ project: "default", events: 3, identities: 2 });
    expect(erased!.description).toBe(`Erased person ${person.id}: 3 events, 2 identities`);
    expect(created!.targets).toEqual([{ type: "project", id: "ios", name: "iOS" }]);
    expect(updated!.metadata).toMatchObject({ ipMode: "drop", changed: ["ipMode"] });
    // A write key is a credential: only a masked prefix reaches the log.
    expect(JSON.stringify(recorded)).not.toContain(key.key);
    expect(keyCreated!.targets).toEqual([
      { type: "project", id: "ios" },
      { type: "write_key", id: maskKey(key.key), name: "app" },
    ]);
    expect(keyCreated!.occurredAt).toBe(iso(T0));
  });

  test("events filter, action prefix, fixed tenant; refused merges", async () => {
    const recorded: AuditRecordInputLike[] = [];
    const audit = { record: async (input: AuditRecordInputLike) => void recorded.push(input) };
    const { events } = setup({
      hooks: auditHooks(audit, {
        tenant: "acme",
        actionPrefix: "analytics.",
        events: ["person.merge_refused"],
      }),
    });
    await events.identify({ anonymousId: "a", userId: "u1" });
    await events.identify({ anonymousId: "b", userId: "u2" });
    await events.identify({ anonymousId: "a", userId: "u2" }); // both identified → refused
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      tenant: "acme",
      action: "analytics.person_merge_refused",
      metadata: { reason: "identified" },
    });
    expect(AUDITED_EVENT_TYPES).not.toContain("ingest");
  });

  test("a failing audit log never undoes the write", async () => {
    const { events, hookErrors } = setup({
      hooks: auditHooks({
        record: () => {
          throw new Error("audit down");
        },
      }),
    });
    await events.projects.create({ id: "web" });
    expect(await events.projects.get("web")).not.toBeNull();
    expect(hookErrors.map((e) => (e as Error).message)).toEqual(["audit down"]);
  });
});

describe("webhooksHooks", () => {
  function publisher() {
    const published: { app: string; input: WebhooksPublishInputLike }[] = [];
    return {
      published,
      webhooks: {
        publish: async (app: string, input: WebhooksPublishInputLike) =>
          void published.push({ app, input }),
      },
    };
  }

  test("fans stored events out as events.tracked, filtered by name, payload = stored event", async () => {
    const { published, webhooks } = publisher();
    const { events } = setup({
      hooks: webhooksHooks(webhooks, {
        application: (_, stored) => stored?.groupId ?? "internal",
        events: ["Signed Up", "Order Completed"],
      }),
    });
    await events.group({ userId: "u1", groupId: "acme" });
    await events.track({ userId: "u1", event: "Signed Up", messageId: "m1" });
    await events.track({ userId: "u1", event: "Viewed Pricing" }); // filtered out
    await events.track({ userId: "u2", event: "Order Completed", properties: { amount: 9 } });
    await events.track({ userId: "u1", event: "Signed Up", messageId: "m1" }); // duplicate: not stored

    const tracked = published.filter((p) => p.input.eventType === "events.tracked");
    expect(tracked.map((p) => [p.app, (p.input.payload as { event: string }).event])).toEqual([
      ["acme", "Signed Up"],
      ["internal", "Order Completed"],
    ]);
    const [signedUp] = tracked;
    const stored = (await events.query.events({ project: "default", events: ["Signed Up"] }))
      .items[0]!;
    expect(signedUp!.input).toEqual({
      eventType: "events.tracked",
      payload: JSON.parse(JSON.stringify(stored)),
      timestamp: iso(stored.timestamp),
      idempotencyKey: "events.tracked.default.m1",
    });
  });

  test("idempotency keys stay distinct when messageIds aren't key-safe or are long", async () => {
    const { published, webhooks } = publisher();
    const { events } = setup({ hooks: webhooksHooks(webhooks, { application: "app" }) });
    const long = "x".repeat(199); // ingest caps messageIds at 200
    const ids = ["a b", "a_b", "é1", "ü1", `${long}1`, `${long}2`, "plain-id.1"];
    for (const messageId of ids) await events.track({ userId: "u1", event: "E", messageId });
    const keys = published
      .filter((p) => p.input.eventType === "events.tracked")
      .map((p) => p.input.idempotencyKey!);
    expect(keys).toHaveLength(ids.length);
    expect(new Set(keys).size).toBe(ids.length);
    for (const k of keys) expect(k).toMatch(/^[\w.-]{1,256}$/);
    // Already safe keys are unchanged.
    expect(keys.at(-1)).toBe("events.tracked.default.plain-id.1");
    expect(keys[1]).toBe("events.tracked.default.a_b");
    expect(keys[0]).toMatch(/^events\.tracked\.default\.a_b\.[0-9a-f]{16}$/);
  });

  test("predicate filter, bots skipped unless included, types filter", async () => {
    const bot = "Googlebot/2.1 (+http://www.google.com/bot.html)";
    for (const includeBots of [false, true]) {
      const { published, webhooks } = publisher();
      const { events } = setup({
        bots: { mode: "keep" },
        hooks: webhooksHooks(webhooks, {
          application: "app",
          events: (e) => e.type === "page",
          includeBots,
          types: ["ingest"],
        }),
      });
      await events.ingest(
        [
          { type: "page", anonymousId: "a", name: "Home" },
          { type: "track", anonymousId: "a", event: "Clicked" },
        ],
        { userAgent: bot },
      );
      await events.ingest([{ type: "page", anonymousId: "b", name: "Home" }]);
      await events.projects.create({ id: "web" }); // not in `types`
      expect(published).toHaveLength(includeBots ? 2 : 1);
      expect(published.every((p) => p.input.eventType === "events.tracked")).toBe(true);
    }
  });

  test("engine changes: ids and counts, masked keys, dedupe keys", async () => {
    const { published, webhooks } = publisher();
    const { events } = setup({ hooks: webhooksHooks(webhooks, { application: "app" }) });
    await identityScript(events);
    const person = (await events.persons.byDistinctId("default", "u1"))!;
    const personExport = await events.persons.export("default", person.id, { actor });
    for await (const _ of personExport.events); // the export hook fires once the events are read
    await events.persons.delete("default", person.id, { actor });
    const key = await events.keys.create("default", { label: "web" }, { actor });
    await events.keys.revoke(key.key);

    const types = published.map((p) => p.input.eventType);
    expect(types).toEqual([
      "events.tracked",
      "events.tracked",
      "events.person_merged",
      "events.tracked",
      "events.person_exported",
      "events.person_deleted",
      "events.key_created",
      "events.key_revoked",
    ]);
    const by = (t: string) => published.find((p) => p.input.eventType === t)!.input;
    expect(by("events.person_deleted").payload).toEqual({
      project: "default",
      personId: person.id,
      result: { events: 3, identities: 2 },
      actor: "admin_1",
    });
    // An export's payload names the person and the count, never their data.
    expect(by("events.person_exported").payload).toEqual({
      project: "default",
      personId: person.id,
      events: 3,
      actor: "admin_1",
    });
    expect(JSON.stringify(published)).not.toContain(key.key);
    expect(by("events.key_revoked").payload).toMatchObject({
      key: { key: maskKey(key.key), project: "default", label: "web" },
      actor: null,
    });
    for (const { input } of published) expect(input.idempotencyKey).toMatch(/^[\w.-]{1,256}$/);
    expect(EVENTS_EVENT_TYPES.map((t) => t.name)).toEqual(
      expect.arrayContaining([...new Set(types)]),
    );
  });

  test("one failed publish doesn't stop the batch; failures reach onHookError", async () => {
    const sent: string[] = [];
    const { events, hookErrors } = setup({
      hooks: webhooksHooks(
        {
          publish: async (_app, input) => {
            const name = (input.payload as { event: string }).event;
            if (name.startsWith("bad")) throw new Error(name);
            sent.push(name);
          },
        },
        { application: "app" },
      ),
    });
    const result = await events.ingest([
      { type: "track", anonymousId: "a", event: "bad-1" },
      { type: "track", anonymousId: "a", event: "ok-1" },
      { type: "track", anonymousId: "a", event: "bad-2" },
      { type: "track", anonymousId: "a", event: "ok-2" },
    ]);
    expect(result.accepted).toBe(4);
    expect(sent).toEqual(["ok-1", "ok-2"]);
    expect(hookErrors).toHaveLength(1);
    expect((hookErrors[0] as AggregateError).errors.map((e) => (e as Error).message)).toEqual([
      "bad-1",
      "bad-2",
    ]);
  });
});

describe("flagsExposureTracker", () => {
  const evaluation = (over: Partial<FlagEvaluationLike> = {}): FlagEvaluationLike => ({
    flagKey: "new-checkout",
    value: true,
    variant: "on",
    reason: "TARGETING_MATCH",
    context: { targetingKey: "u1", groupId: "acme", plan: "pro" },
    projectKey: "default",
    environmentKey: "production",
    source: "provider",
    at: iso(T0),
    ...over,
  });

  test("tracks Experiment Viewed per (flag, variant, user), deduped per window", async () => {
    let t = T0;
    const calls: ExposureTrackCall[] = [];
    const tracker = flagsExposureTracker(
      { track: async (call) => void calls.push(call) },
      { project: "web", now: () => t, properties: (e) => ({ plan: e.context?.plan as string }) },
    );
    await tracker(evaluation());
    await tracker(evaluation()); // deduped
    await tracker(evaluation({ variant: "off" })); // another variant
    await tracker(evaluation({ context: { targetingKey: "u2" } })); // another user
    t += 3_600_000;
    await tracker(evaluation()); // window elapsed

    expect(calls).toHaveLength(4);
    expect(calls[0]).toEqual({
      project: "web",
      event: EXPOSURE_EVENT,
      userId: "u1",
      timestamp: iso(T0),
      context: { groupId: "acme" },
      properties: {
        plan: "pro",
        flag: "new-checkout",
        variant: "on",
        reason: "TARGETING_MATCH",
        environment: "production",
        source: "provider",
      },
    });
    expect(calls.map((c) => [c.userId, c.properties.variant])).toEqual([
      ["u1", "on"],
      ["u1", "off"],
      ["u2", "on"],
      ["u1", "on"],
    ]);
  });

  test("skips errors, anonymous evaluations and variant-less values; value as variant", async () => {
    const calls: ExposureTrackCall[] = [];
    const tracker = flagsExposureTracker(
      { track: async (call) => void calls.push(call) },
      { dedupeMs: 0 },
    );
    await tracker(evaluation({ errorCode: "FLAG_NOT_FOUND", reason: "ERROR" }));
    await tracker(evaluation({ context: {} }));
    await tracker(evaluation({ variant: undefined, value: { json: true } }));
    await tracker(evaluation({ variant: undefined, value: "blue" }));
    await tracker(evaluation({ variant: undefined, value: "blue" })); // dedupe off
    expect(calls.map((c) => c.properties.variant)).toEqual(["blue", "blue"]);
  });

  test("dedupe memory is bounded (oldest evicted)", async () => {
    const calls: ExposureTrackCall[] = [];
    const tracker = flagsExposureTracker(
      { track: async (call) => void calls.push(call) },
      { dedupeMaxEntries: 2, now: () => T0 },
    );
    for (const u of ["u1", "u2", "u3", "u1"]) {
      await tracker(evaluation({ context: { targetingKey: u } }));
    }
    expect(calls.map((c) => c.userId)).toEqual(["u1", "u2", "u3", "u1"]); // u1 evicted by u3
  });

  test("custom identify (anonymous ids) and event name", async () => {
    const calls: ExposureTrackCall[] = [];
    const tracker = flagsExposureTracker(
      { track: async (call) => void calls.push(call) },
      {
        event: "$exposure",
        identify: (e) => ({ anonymousId: e.context?.deviceId as string }),
      },
    );
    await tracker(evaluation({ context: { deviceId: "d1" } }));
    expect(calls[0]).toMatchObject({ event: "$exposure", anonymousId: "d1" });
    expect(calls[0]!.userId).toBeUndefined();
  });
});

describe("experimentFunnel", () => {
  test("exposure → conversion broken down by variant, on the real engine", async () => {
    const { events, advance } = setup();
    const tracker = flagsExposureTracker(events);
    const DAY = 86_400_000;
    const expose = (user: string, variant: string, at: number) =>
      tracker({ flagKey: "new-checkout", variant, context: { targetingKey: user }, at: iso(at) });

    // on: 3 exposed, 2 convert; off: 2 exposed, 1 converts; another flag's exposure is ignored.
    await expose("a", "on", T0);
    await expose("b", "on", T0);
    await expose("c", "on", T0);
    await expose("d", "off", T0);
    await expose("e", "off", T0);
    await tracker({ flagKey: "other", variant: "on", context: { targetingKey: "f" }, at: iso(T0) });
    advance(30 * DAY); // conversions are in the past (future timestamps are clamped)
    const buy = (userId: string, at: number) =>
      events.track({ userId, event: "Order Completed", timestamp: at });
    await buy("a", T0 + 60_000);
    await buy("b", T0 + 120_000);
    await buy("d", T0 + 60_000);
    await buy("f", T0 + 60_000);
    await buy("c", T0 + 20 * DAY); // outside the window

    const result = await experimentFunnel(events, {
      flag: "new-checkout",
      conversionEvent: "Order Completed",
      from: T0 - DAY,
      to: T0 + DAY,
    });
    expect(result.flag).toBe("new-checkout");
    expect(result.overall.steps.map((s) => s.count)).toEqual([5, 3]);
    expect(result.variants).toEqual([
      { variant: "on", exposed: 3, converted: 2, conversion: 2 / 3, avgSecondsToConvert: 90 },
      { variant: "off", exposed: 2, converted: 1, conversion: 0.5, avgSecondsToConvert: 60 },
    ]);
  });

  test("passes window, unit, conversion filters and names through", async () => {
    let seen: unknown;
    await experimentFunnel(
      {
        query: {
          funnel: async (q) => {
            seen = q;
            return { overall: { steps: [] } };
          },
        },
      },
      {
        project: "web",
        flag: "f",
        conversionEvent: "Paid",
        conversionWhere: [
          { field: "properties.amount", filter: { kind: "number", operator: "gte", value: 10 } },
        ],
        from: "2026-12-01",
        to: "2026-12-08",
        windowMs: 3_600_000,
        unit: "group",
        exposureEvent: "$exposure",
        maxVariants: 3,
      },
    );
    expect(seen).toMatchObject({
      project: "web",
      windowMs: 3_600_000,
      unit: "group",
      breakdown: { field: "properties.variant", limit: 3 },
      steps: [
        { event: "$exposure", where: [{ field: "properties.flag" }] },
        { event: "Paid", where: [{ field: "properties.amount" }] },
      ],
    });
  });
});

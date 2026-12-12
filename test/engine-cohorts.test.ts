import { describe, expect, test } from "vitest";
import { createEvents } from "../src/engine.ts";
import type { AfterEvent, BeforeEvent } from "../src/hooks/contract.ts";
import { cohort } from "../src/index.ts";
import { cohortKey } from "../src/keys.ts";
import { createMemoryStorage } from "../src/storage/memory.ts";
import { createMemoryEventStore } from "../src/store/memory.ts";
import { DEFAULT_CAPABILITIES, type EventStore } from "../src/store/contract.ts";

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 2, 2, 10);

async function setup(store: EventStore = createMemoryEventStore()) {
  const storage = createMemoryStorage();
  const before: BeforeEvent[] = [];
  const after: AfterEvent[] = [];
  // "Now" is after every event (future timestamps would be clamped to receipt time).
  const t = T0 + 3 * DAY;
  const events = createEvents({
    store,
    storage,
    now: () => t,
    ip: { salt: "s" },
    hooks: { before: (e) => void before.push(e), after: (e) => void after.push(e) },
  });
  const at = (d: number) => new Date(T0 + d * DAY).toISOString();
  await events.ingest([
    { type: "identify", userId: "u1", traits: { plan: "pro" }, messageId: "i1", timestamp: at(0) },
    { type: "identify", userId: "u2", traits: { plan: "free" }, messageId: "i2", timestamp: at(0) },
    { type: "track", userId: "u1", event: "Signed Up", messageId: "a", timestamp: at(0) },
    { type: "track", userId: "u1", event: "Purchased", messageId: "b", timestamp: at(1) },
    { type: "track", userId: "u2", event: "Signed Up", messageId: "c", timestamp: at(0) },
    { type: "page", userId: "u2", name: "Pricing", messageId: "d", timestamp: at(1) },
  ]);
  return { events, storage, before, after, at };
}

describe("engine cohorts (ADR 0016)", () => {
  test("create / get / list / update / delete on kit KV, with hooks", async () => {
    const { events, storage, before, after } = await setup();
    const c = await events.cohorts.create("default", {
      name: "Buyers",
      filter: cohort.did("Purchased"),
    });
    expect(c.id).toMatch(/^coh_[0-9A-Z]{26}$/);
    expect(c).toMatchObject({ project: "default", name: "Buyers" });
    expect(await storage.getItem(cohortKey("default", c.id))).toEqual(c);
    expect(await events.cohorts.get("default", c.id)).toEqual(c);
    expect(await events.cohorts.get("other", c.id)).toBeNull();
    expect(await events.cohorts.get("default", "nope")).toBeNull();

    const b = await events.cohorts.create("default", { name: "Annual", filter: cohort.did("x") });
    expect((await events.cohorts.list("default")).map((x) => x.name)).toEqual(["Annual", "Buyers"]);

    const u = await events.cohorts.update("default", c.id, { name: "Purchasers" });
    expect(u).toMatchObject({ id: c.id, name: "Purchasers", filter: c.filter });
    const described = await events.cohorts.update("default", c.id, { description: "Paid once" });
    expect(described.description).toBe("Paid once");
    const cleared = await events.cohorts.update("default", c.id, { description: "" });
    expect(cleared).not.toHaveProperty("description");
    await events.cohorts.delete("default", b.id);
    expect((await events.cohorts.list("default")).map((x) => x.id)).toEqual([c.id]);
    await expect(events.cohorts.delete("default", b.id)).rejects.toMatchObject({
      name: "NotFoundError",
    });

    const types = (xs: { type: string }[]) =>
      xs.map((e) => e.type).filter((x) => x.startsWith("cohort."));
    expect(types(before)).toEqual([
      "cohort.create",
      "cohort.create",
      "cohort.update",
      "cohort.update",
      "cohort.update",
      "cohort.delete",
    ]);
    expect(types(after)).toEqual(types(before));
    const upd = after.find((e) => e.type === "cohort.update");
    expect(upd).toMatchObject({ project: "default", previous: { name: "Buyers" } });
  });

  test("validation: name and filter", async () => {
    const { events } = await setup();
    await expect(
      events.cohorts.create("default", { name: "", filter: cohort.did("x") }),
    ).rejects.toMatchObject({ name: "ValidationError" });
    await expect(
      events.cohorts.create("default", { name: "x", filter: { type: "nope" } as never }),
    ).rejects.toMatchObject({ name: "ValidationError" });
    await expect(
      events.cohorts.create("default", {
        name: "x",
        filter: cohort.traits([
          { field: "properties.plan", filter: { kind: "text", operator: "eq", value: "pro" } },
        ]),
      }),
    ).rejects.toMatchObject({ name: "ValidationError" });
    await expect(
      events.cohorts.create("missing", { name: "x", filter: cohort.did("x") }),
    ).rejects.toMatchObject({ name: "UnknownProjectError" });
  });

  test("members / count by id or inline filter; reports take a saved id", async () => {
    const { events } = await setup();
    const c = await events.cohorts.create("default", {
      name: "Pro",
      filter: cohort.traits([
        { field: "traits.plan", filter: { kind: "text", operator: "eq", value: "pro" } },
      ]),
    });
    const u1 = (await events.persons.byDistinctId("default", "u1"))!.id;
    expect(await events.cohorts.members("default", c.id)).toEqual({ items: [u1], next: null });
    expect(await events.cohorts.count("default", c.id)).toBe(1);
    expect(await events.cohorts.count("default", cohort.did("Signed Up"))).toBe(2);
    await expect(events.cohorts.members("default", "coh_missing")).rejects.toMatchObject({
      name: "NotFoundError",
    });

    const range = { project: "default", from: T0, to: T0 + 2 * DAY };
    const trends = await events.query.trends({
      ...range,
      interval: "day",
      series: [{ event: "Signed Up", math: "total" }],
      cohort: c.id,
    });
    expect(trends.lines[0]!.total).toBe(1);
    const funnel = await events.query.funnel({
      ...range,
      steps: [{ event: "Signed Up" }, { event: "Purchased" }],
      cohort: c.id,
    });
    expect(funnel.overall.steps.map((s) => s.count)).toEqual([1, 1]);
    await expect(
      events.query.trends({
        ...range,
        interval: "day",
        series: [{ event: "Signed Up", math: "total" }],
        cohort: "coh_missing",
      }),
    ).rejects.toMatchObject({ name: "NotFoundError" });

    const paths = await events.query.paths({ ...range, start: "Signed Up", steps: 2 });
    expect(paths.units).toBe(2);
    expect(paths.nodes.find((n) => n.step === 0)).toMatchObject({ event: "Signed Up", count: 2 });
    expect(paths.links.find((l) => l.to === "Purchased")).toMatchObject({
      step: 0,
      from: "Signed Up",
      count: 1,
      avgSeconds: 86_400,
    });
    const buyers = await events.query.paths({
      ...range,
      start: "Signed Up",
      steps: 2,
      cohort: cohort.did("Purchased"),
    });
    expect(buyers.units).toBe(1);
  });

  test("deleting a project deletes its cohorts", async () => {
    const { events } = await setup();
    await events.projects.create({ id: "p2" });
    const c = await events.cohorts.create("p2", { name: "x", filter: cohort.did("x") });
    await events.projects.delete("p2");
    expect(await events.cohorts.get("p2", c.id)).toBeNull();
  });

  test("a store without the flags: UnsupportedError / ReportLimitError", async () => {
    const base = createMemoryEventStore();
    const store: EventStore = Object.assign(Object.create(base) as EventStore, {
      capabilities: { ...DEFAULT_CAPABILITIES },
    });
    const { events } = await setup(store);
    await expect(
      events.cohorts.create("default", { name: "x", filter: cohort.did("x") }),
    ).rejects.toMatchObject({ name: "UnsupportedError" });
    await expect(events.cohorts.count("default", cohort.did("x"))).rejects.toMatchObject({
      name: "UnsupportedError",
    });
    await expect(
      events.query.paths({ project: "default", from: T0, to: T0 + DAY }),
    ).rejects.toMatchObject({ name: "UnsupportedError" });
    await expect(
      events.query.funnel({
        project: "default",
        from: T0,
        to: T0 + DAY,
        steps: [{ event: "a" }, { event: "b" }],
        order: "unordered",
      }),
    ).rejects.toMatchObject({ name: "ReportLimitError" });
  });

  test("readonly engines refuse cohort writes", async () => {
    const events = createEvents({
      store: createMemoryEventStore(),
      storage: createMemoryStorage(),
      readonly: true,
    });
    await expect(
      events.cohorts.create("default", { name: "x", filter: cohort.did("x") }),
    ).rejects.toMatchObject({ name: "ReadonlyError" });
  });
});

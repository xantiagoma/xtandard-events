/**
 * The event-store conformance suite (ADR 0003). The test API is injected (the kit's pattern), so
 * it runs under vitest, `bun:test` or anything with the same `describe` / `test` / `expect` shape.
 *
 * Every case uses its own fresh project ids, so `makeStore` may return the same (migrated) store
 * for every case; it is called once per case.
 *
 * Cases skip by capability flag, never by store: `funnels` / `retention` / `timelines` /
 * `timeZones` off skip those reports (and check `UnsupportedError`), `dedupe: false` skips the
 * cross-batch duplicate case, `deletes: false` the erase cases, `identityLocks` /
 * `transactions` / `parquet` off their sections.
 *
 * @module
 */

import type { EventType, StoredEvent } from "../schema.ts";
import type {
  CohortFilter,
  EventStore,
  FunnelLine,
  Page,
  PathsResult,
  TrendsLine,
} from "../store/contract.ts";
import {
  loadCohortFixtures,
  loadReportFixtures,
  reportFixtures,
  reportFixtures2,
} from "./fixtures.ts";
import { loadZoneFixtures, zoneFixtures } from "./zone-fixtures.ts";

/** The matchers the suite uses. vitest's and `bun:test`'s `expect` both satisfy it. */
export interface ConformanceMatchers {
  /** `Object.is` equality. */
  toBe(expected: unknown): void;
  /** Deep equality. */
  toEqual(expected: unknown): void;
  /** `=== null`. */
  toBeNull(): void;
}

/** The injected test API: pass `{ describe, test, expect }` from your runner. */
export interface ConformanceTestApi {
  /** Group tests. */
  describe(name: string, fn: () => void): void;
  /** Register one test (the third argument is the timeout in ms). */
  test(name: string, fn: () => Promise<void>, timeout?: number): void;
  /** Make an assertion. */
  expect(actual: unknown): ConformanceMatchers;
}

/** A factory for the store under test (may return the same store every time). */
export type MakeEventStore = () => EventStore | Promise<EventStore>;

/** Options for {@link runEventStoreConformance}. */
export interface EventStoreConformanceOptions {
  /** Name of the top-level `describe`. Default `"EventStore conformance"`. */
  name?: string;
  /** Per-test timeout in ms. Default 30 000. */
  timeout?: number;
}

let projectCounter = 0;
const salt = Math.random().toString(36).slice(2, 8);
/** A project id no other case uses. */
const freshProject = (tag: string): string => `cf_${salt}_${tag}_${projectCounter++}`;

const BASE = Date.UTC(2026, 0, 5); // a Monday
const HOUR = 3_600_000;

let eventCounter = 0;

/** A minimal stored event for the generic cases. */
function makeEvent(project: string, over: Partial<StoredEvent> = {}): StoredEvent {
  const n = eventCounter++;
  return {
    id: `ev${String(n).padStart(8, "0")}`,
    project,
    messageId: `m${n}`,
    type: "track",
    event: "Clicked",
    distinctId: "d1",
    userId: null,
    anonymousId: "d1",
    groupId: null,
    timestamp: BASE + n,
    receivedAt: BASE + n,
    sentAt: null,
    properties: {},
    traits: null,
    context: {},
    ip: null,
    country: null,
    region: null,
    city: null,
    bot: false,
    ...over,
  };
}

const round = (v: number | null): number | null => (v === null ? null : Math.round(v * 1e6) / 1e6);

/** Funnel numbers rounded to 6 decimals (SQL and JS float arithmetic may differ in the last bit). */
const roundFunnel = (l: FunnelLine): FunnelLine => ({
  ...l,
  steps: l.steps.map((s) => ({
    ...s,
    conversion: round(s.conversion)!,
    stepConversion: round(s.stepConversion)!,
    avgSecondsFromPrevious: round(s.avgSecondsFromPrevious),
  })),
});

/** Paths averages rounded to 6 decimals. */
const roundPaths = (r: PathsResult): PathsResult => ({
  ...r,
  links: r.links.map((l) => ({ ...l, avgSeconds: round(l.avgSeconds)! })),
});

const roundTrends = (lines: TrendsLine[]): TrendsLine[] =>
  lines.map((l) => ({
    ...l,
    total: round(l.total)!,
    buckets: l.buckets.map((b) => ({ ...b, value: round(b.value)! })),
  }));

/** Await `fn` and return the thrown error's `name` (or `"none"`). */
async function errorName(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
    return "none";
  } catch (error) {
    return (error as Error).name;
  }
}

async function collect<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
}

/** Page through `events()` to the end. */
async function allPages(
  fetch: (cursor: string | undefined) => Promise<Page<StoredEvent>>,
): Promise<StoredEvent[]> {
  const out: StoredEvent[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 1000; i++) {
    const page = await fetch(cursor);
    out.push(...page.items);
    if (!page.next) return out;
    cursor = page.next;
  }
  throw new Error("paging did not end");
}

/**
 * Register the event-store conformance suite.
 *
 * @example
 * ```ts
 * import { describe, expect, test } from "vitest";
 * import { runEventStoreConformance } from "@xtandard/events/testing";
 * import { createMemoryEventStore } from "@xtandard/events/store/memory";
 *
 * runEventStoreConformance({ describe, test, expect }, () => createMemoryEventStore());
 * ```
 */
export function runEventStoreConformance(
  api: ConformanceTestApi,
  makeStore: MakeEventStore,
  options: EventStoreConformanceOptions = {},
): void {
  const { describe, expect } = api;
  const timeout = options.timeout ?? 30_000;
  const test = (name: string, fn: (store: EventStore) => Promise<void>) =>
    api.test(name, async () => fn(await makeStore()), timeout);

  describe(options.name ?? "EventStore conformance", () => {
    describe("insertEvents", () => {
      test("inserts and skips duplicates by messageId (in a batch and across batches)", async (s) => {
        if (s.capabilities.dedupe === false) return;
        const p = freshProject("ins");
        const a = makeEvent(p, { messageId: "a" });
        const b = makeEvent(p, { messageId: "b" });
        const a2 = makeEvent(p, { messageId: "a" });
        expect(await s.insertEvents([a, b, a2])).toEqual({
          inserted: ["a", "b"],
          duplicates: ["a"],
        });
        const c = makeEvent(p, { messageId: "c" });
        expect(await s.insertEvents([makeEvent(p, { messageId: "b" }), c])).toEqual({
          inserted: ["c"],
          duplicates: ["b"],
        });
        const page = await s.events({ project: p, limit: 10 });
        expect(page.items.map((e) => e.id)).toEqual([c.id, b.id, a.id]);
        expect(page.items[2]).toEqual(a);
      });

      test("messageIds are unique per project only", async (s) => {
        const p1 = freshProject("iso");
        const p2 = freshProject("iso");
        const r1 = await s.insertEvents([makeEvent(p1, { messageId: "same" })]);
        const r2 = await s.insertEvents([makeEvent(p2, { messageId: "same" })]);
        expect(r1.inserted).toEqual(["same"]);
        expect(r2.inserted).toEqual(["same"]);
      });

      test("an empty batch is a no-op", async (s) => {
        expect(await s.insertEvents([])).toEqual({ inserted: [], duplicates: [] });
      });

      test("round-trips every field (JSON, nulls, unicode, bot)", async (s) => {
        const p = freshProject("rt");
        const e = makeEvent(p, {
          type: "identify",
          event: "$identify",
          userId: "u-ñ",
          anonymousId: null,
          distinctId: "u-ñ",
          groupId: "g1",
          sentAt: BASE - 5,
          properties: { nested: { a: [1, "two", null, true] }, emoji: "🎉" },
          traits: { email: "x@example.com" },
          context: { page: { url: "https://example.com/?q=1" } },
          ip: "hash",
          country: "CO",
          region: "ANT",
          city: "Medellín",
          bot: true,
        });
        await s.insertEvents([e]);
        const [got] = await collect(s.exportEvents({ project: p }));
        expect(got).toEqual(e);
      });
    });

    describe("identity primitives", () => {
      test("ensurePerson creates once, then returns the same person", async (s) => {
        const p = freshProject("ens");
        const a = await s.ensurePerson(p, "anon-1", 1000);
        expect(a.created).toBe(true);
        const b = await s.ensurePerson(p, "anon-1", 2000);
        expect(b).toEqual({ personId: a.personId, created: false });
        const person = await s.getPerson(p, a.personId);
        expect(person?.distinctIds).toEqual(["anon-1"]);
        expect(person?.firstSeen).toBe(1000);
        expect(person?.lastSeen).toBe(1000);
        expect(person?.identified).toBe(false);
        expect(person?.traits).toEqual({});
      });

      test("concurrent ensurePerson calls agree on one person", async (s) => {
        const p = freshProject("race");
        const results = await Promise.all(
          Array.from({ length: 8 }, () => s.ensurePerson(p, "racer", 5)),
        );
        const ids = new Set(results.map((r) => r.personId));
        expect(ids.size).toBe(1);
        expect(results.filter((r) => r.created).length).toBe(1);
        const list = await s.listPersons({ project: p });
        expect(list.items.length).toBe(1);
      });

      test("resolve returns known ids only", async (s) => {
        const p = freshProject("res");
        const { personId } = await s.ensurePerson(p, "x", 1);
        const map = await s.resolve(p, ["x", "unknown"]);
        expect([...map.entries()]).toEqual([["x", personId]]);
        expect((await s.resolve(p, [])).size).toBe(0);
        expect((await s.resolve(freshProject("res"), ["x"])).size).toBe(0);
      });

      test("linkIdentity inserts and re-points", async (s) => {
        const p = freshProject("link");
        const a = await s.ensurePerson(p, "a", 1);
        const b = await s.ensurePerson(p, "b", 2);
        await s.linkIdentity(p, "c", a.personId);
        await s.linkIdentity(p, "b", a.personId);
        const map = await s.resolve(p, ["a", "b", "c"]);
        expect(map.get("b")).toBe(a.personId);
        expect(map.get("c")).toBe(a.personId);
        const person = await s.getPerson(p, a.personId);
        expect([...(person?.distinctIds ?? [])].sort()).toEqual(["a", "b", "c"]);
        // A person left without any identity (multi-writer race) is deleted with its memberships.
        expect(await s.getPerson(p, b.personId)).toBeNull();
      });

      test("linkIdentity deletes a person left with no identities, keeps one that has others", async (s) => {
        const p = freshProject("link-orphan");
        const keep = await s.ensurePerson(p, "u", 1);
        const orphan = await s.ensurePerson(p, "a", 2);
        const shared = await s.ensurePerson(p, "x", 3);
        await s.linkIdentity(p, "y", shared.personId);
        await s.upsertGroup(p, "acme", { seenAt: 2 });
        await s.addGroupMember(p, "acme", orphan.personId, 2);
        await s.linkIdentity(p, "a", keep.personId);
        await s.linkIdentity(p, "y", keep.personId);
        expect(await s.getPerson(p, orphan.personId)).toBeNull();
        expect(await s.currentGroup(p, orphan.personId)).toBeNull();
        expect((await s.getPerson(p, shared.personId))?.distinctIds).toEqual(["x"]);
        const listed = (await s.listPersons({ project: p, limit: 50 })).items.map((x) => x.id);
        expect(listed.sort()).toEqual([keep.personId, shared.personId].sort());
        expect((await s.getGroup(p, "acme"))?.memberCount ?? 0).toBe(0);
      });

      test("updatePerson: set, setOnce, seenAt, identified", async (s) => {
        const p = freshProject("upd");
        const { personId } = await s.ensurePerson(p, "u", 5000);
        await s.updatePerson(p, personId, { set: { name: "Ada", plan: "free" }, seenAt: 7000 });
        await s.updatePerson(p, personId, {
          set: { plan: "pro" },
          setOnce: { name: "Bob", source: "ads" },
          seenAt: 3000,
          identified: true,
        });
        const person = await s.getPerson(p, personId);
        expect(person?.traits).toEqual({ name: "Ada", plan: "pro", source: "ads" });
        expect(person?.firstSeen).toBe(3000);
        expect(person?.lastSeen).toBe(7000);
        expect(person?.identified).toBe(true);
        // a missing person is a no-op
        await s.updatePerson(p, "nobody", { set: { a: 1 } });
        expect(await s.getPerson(p, "nobody")).toBeNull();
      });

      test("mergePersons: identities, traits (into wins), seen range, identified, memberships; idempotent", async (s) => {
        const p = freshProject("merge");
        const from = (await s.ensurePerson(p, "anon", 1000)).personId;
        const into = (await s.ensurePerson(p, "user", 5000)).personId;
        await s.linkIdentity(p, "anon-2", from);
        await s.updatePerson(p, from, { set: { name: "Anon", referrer: "x" }, seenAt: 9000 });
        await s.updatePerson(p, into, { set: { name: "Ada" }, identified: true });
        await s.addGroupMember(p, "g1", from, 1500);
        await s.addGroupMember(p, "g2", from, 2000);
        await s.addGroupMember(p, "g2", into, 6000);
        await s.mergePersons(p, from, into);
        await s.mergePersons(p, from, into);
        expect(await s.getPerson(p, from)).toBeNull();
        const person = await s.getPerson(p, into);
        expect([...(person?.distinctIds ?? [])].sort()).toEqual(["anon", "anon-2", "user"]);
        expect(person?.traits).toEqual({ name: "Ada", referrer: "x" });
        expect(person?.firstSeen).toBe(1000);
        expect(person?.lastSeen).toBe(9000);
        expect(person?.identified).toBe(true);
        expect(person?.groups).toEqual(["g2", "g1"]);
        const map = await s.resolve(p, ["anon", "anon-2", "user"]);
        expect(new Set(map.values())).toEqual(new Set([into]));
        expect((await s.getGroup(p, "g2"))?.memberCount).toBe(1);
        expect((await s.getGroup(p, "g1"))?.memberCount).toBe(1);
        // merging a person into itself does nothing
        await s.mergePersons(p, into, into);
        expect((await s.getPerson(p, into))?.id).toBe(into);
      });

      test("groups: upsert, members, currentGroup, getGroup", async (s) => {
        const p = freshProject("grp");
        const a = (await s.ensurePerson(p, "a", 1)).personId;
        const b = (await s.ensurePerson(p, "b", 1)).personId;
        await s.upsertGroup(p, "acme", { set: { name: "Acme", plan: "pro" }, seenAt: 2000 });
        await s.upsertGroup(p, "acme", { set: { plan: "team" }, seenAt: 1000 });
        await s.addGroupMember(p, "acme", a, 3000);
        await s.addGroupMember(p, "acme", b, 3000);
        await s.addGroupMember(p, "globex", a, 4000);
        expect(await s.currentGroup(p, a)).toBe("globex");
        expect(await s.currentGroup(p, b)).toBe("acme");
        expect(await s.currentGroup(p, "nobody")).toBeNull();
        await s.addGroupMember(p, "acme", a, 5000);
        expect(await s.currentGroup(p, a)).toBe("acme");
        expect(await s.getGroup(p, "acme")).toEqual({
          id: "acme",
          project: p,
          traits: { name: "Acme", plan: "team" },
          firstSeen: 1000,
          lastSeen: 2000,
          memberCount: 2,
        });
        // addGroupMember creates a missing group
        const globex = await s.getGroup(p, "globex");
        expect(globex?.memberCount).toBe(1);
        expect(globex?.traits).toEqual({});
        expect(await s.getGroup(p, "nope")).toBeNull();
        expect((await s.getPerson(p, a))?.groups).toEqual(["acme", "globex"]);
      });

      test("listPersons: lastSeen desc, keyset paging, search, groupId", async (s) => {
        const p = freshProject("lp");
        const ids: string[] = [];
        for (let i = 0; i < 7; i++) {
          const { personId } = await s.ensurePerson(p, `visitor-${i}`, 1000 + i);
          ids.push(personId);
        }
        await s.updatePerson(p, ids[2]!, { set: { email: "Ada@Example.com" } });
        await s.updatePerson(p, ids[4]!, { set: { name: "ADA Lovelace" } });
        await s.addGroupMember(p, "acme", ids[1]!, 1);
        await s.addGroupMember(p, "acme", ids[5]!, 1);
        const seen: string[] = [];
        let cursor: string | undefined;
        for (;;) {
          const page = await s.listPersons({ project: p, limit: 3, cursor });
          seen.push(...page.items.map((x) => x.id));
          if (!page.next) break;
          cursor = page.next;
        }
        expect(seen).toEqual([...ids].reverse());
        const ada = await s.listPersons({ project: p, search: "ada" });
        expect(ada.items.map((x) => x.id)).toEqual([ids[4], ids[2]]);
        const byId = await s.listPersons({ project: p, search: "TOR-3" });
        expect(byId.items.map((x) => x.id)).toEqual([ids[3]]);
        expect(byId.items[0]?.distinctIds).toEqual(["visitor-3"]);
        const acme = await s.listPersons({ project: p, groupId: "acme" });
        expect(acme.items.map((x) => x.id)).toEqual([ids[5], ids[1]]);
        const none = await s.listPersons({ project: p, search: "100%_" });
        expect(none.items).toEqual([]);
      });

      test("listGroups: lastSeen desc, keyset paging, search", async (s) => {
        const p = freshProject("lg");
        for (let i = 0; i < 5; i++) {
          await s.upsertGroup(p, `org-${i}`, { set: { name: `Org ${i}` }, seenAt: 100 + i });
        }
        await s.upsertGroup(p, "special", { set: { name: "The Initech" }, seenAt: 1 });
        const seen: string[] = [];
        let cursor: string | undefined;
        for (;;) {
          const page = await s.listGroups({ project: p, limit: 2, cursor });
          seen.push(...page.items.map((g) => g.id));
          if (!page.next) break;
          cursor = page.next;
        }
        expect(seen).toEqual(["org-4", "org-3", "org-2", "org-1", "org-0", "special"]);
        expect(
          (await s.listGroups({ project: p, search: "initech" })).items.map((g) => g.id),
        ).toEqual(["special"]);
        expect(
          (await s.listGroups({ project: p, search: "ORG-2" })).items.map((g) => g.id),
        ).toEqual(["org-2"]);
      });
    });

    describe("events()", () => {
      async function seed(s: EventStore) {
        const p = freshProject("ev");
        const anon = (await s.ensurePerson(p, "anon", BASE)).personId;
        const user = (await s.ensurePerson(p, "user", BASE)).personId;
        const events: StoredEvent[] = [];
        for (let i = 0; i < 12; i++) {
          events.push(
            makeEvent(p, {
              distinctId: i % 3 === 0 ? "anon" : i % 3 === 1 ? "user" : "other",
              event: i % 2 === 0 ? "Clicked" : "Viewed",
              type: (i === 5 ? "page" : "track") as EventType,
              groupId: i % 4 === 0 ? "acme" : null,
              // two events share a timestamp: ids break the tie
              timestamp: BASE + (i === 7 ? 6 : i) * HOUR,
              receivedAt: BASE + 100 * HOUR + i,
              properties: { i, tier: i % 2 === 0 ? "gold" : "silver" },
              bot: i === 11,
            }),
          );
        }
        await s.insertEvents(events);
        return { p, anon, user, events };
      }

      const newestFirst = (rows: StoredEvent[]) =>
        [...rows].sort((a, b) => b.timestamp - a.timestamp || (a.id < b.id ? 1 : -1));

      test("newest first, keyset paging without duplicates or gaps, bots hidden", async (s) => {
        const { p, events } = await seed(s);
        const all = await allPages((cursor) => s.events({ project: p, limit: 4, cursor }));
        expect(all.map((e) => e.id)).toEqual(
          newestFirst(events.filter((e) => !e.bot)).map((e) => e.id),
        );
        const withBots = await allPages((cursor) =>
          s.events({ project: p, limit: 5, cursor, includeBots: true }),
        );
        expect(withBots.length).toBe(12);
        const exact = await s.events({ project: p, limit: 11 });
        expect(exact.next).toBeNull();
      });

      test("person timeline spans every mapped distinct id (after a merge)", async (s) => {
        if (!s.capabilities.timelines) return;
        const { p, anon, user, events } = await seed(s);
        await s.mergePersons(p, anon, user);
        const rows = await allPages((cursor) =>
          s.events({ project: p, personId: user, cursor, limit: 3 }),
        );
        const expected = events.filter(
          (e) => !e.bot && (e.distinctId === "anon" || e.distinctId === "user"),
        );
        expect(rows.map((e) => e.id)).toEqual(newestFirst(expected).map((e) => e.id));
      });

      test("group, distinctId, events, types, where and time filters", async (s) => {
        const { p, events } = await seed(s);
        const ids = async (q: Omit<Parameters<EventStore["events"]>[0], "project">) =>
          (await s.events({ project: p, limit: 100, ...q })).items.map((e) => e.id).sort();
        const pick = (f: (e: StoredEvent) => boolean) =>
          events
            .filter((e) => !e.bot && f(e))
            .map((e) => e.id)
            .sort();
        expect(await ids({ groupId: "acme" })).toEqual(pick((e) => e.groupId === "acme"));
        expect(await ids({ distinctId: "other" })).toEqual(pick((e) => e.distinctId === "other"));
        expect(await ids({ events: ["Viewed"] })).toEqual(pick((e) => e.event === "Viewed"));
        expect(await ids({ types: ["page"] })).toEqual(pick((e) => e.type === "page"));
        expect(
          await ids({
            where: [
              { field: "properties.tier", filter: { kind: "text", operator: "eq", value: "gold" } },
              { field: "properties.i", filter: { kind: "number", operator: "gte", value: 4 } },
            ],
          }),
        ).toEqual(pick((e) => e.properties.tier === "gold" && (e.properties.i as number) >= 4));
        expect(
          await ids({ from: BASE + 3 * HOUR, to: new Date(BASE + 6 * HOUR).toISOString() }),
        ).toEqual(pick((e) => e.timestamp >= BASE + 3 * HOUR && e.timestamp < BASE + 6 * HOUR));
      });

      test("like is case-sensitive with Postgres semantics (escapes, wildcards); ilike is not", async (s) => {
        const p = freshProject("like");
        const plans = ["Pro", "pro", "Pro_x", "Pro%", "[Pro]*", "Pr?o", "PRO"];
        await s.insertEvents(plans.map((plan) => makeEvent(p, { properties: { plan } })));
        const match = async (operator: "like" | "ilike", value: string) =>
          (
            await s.events({
              project: p,
              limit: 100,
              where: [{ field: "properties.plan", filter: { kind: "text", operator, value } }],
            })
          ).items
            .map((e) => e.properties.plan as string)
            .sort();
        const sorted = (xs: string[]) => [...xs].sort();
        expect(await match("like", "Pro%")).toEqual(sorted(["Pro", "Pro_x", "Pro%"]));
        expect(await match("like", "_ro")).toEqual(sorted(["Pro", "pro"]));
        expect(await match("like", "Pro\\_x")).toEqual(["Pro_x"]);
        expect(await match("like", "Pro\\%")).toEqual(["Pro%"]);
        expect(await match("like", "[Pro]%")).toEqual(["[Pro]*"]);
        expect(await match("like", "%]*")).toEqual(["[Pro]*"]);
        expect(await match("like", "Pr?%")).toEqual(["Pr?o"]);
        expect(await match("like", "P%O")).toEqual(["PRO"]);
        expect(await match("ilike", "pro")).toEqual(sorted(["Pro", "pro", "PRO"]));
      });

      test("live mode: after a cursor, oldest first by receivedAt", async (s) => {
        const { p, events } = await seed(s);
        const start = await s.events({ project: p, after: "" });
        expect(start.items).toEqual([]);
        const live = [
          makeEvent(p, { receivedAt: BASE + 200 * HOUR }),
          makeEvent(p, { receivedAt: BASE + 201 * HOUR }),
        ];
        await s.insertEvents(live);
        const page = await s.events({ project: p, after: start.next! });
        expect(page.items.map((e) => e.id)).toEqual(live.map((e) => e.id));
        const again = await s.events({ project: p, after: page.next! });
        expect(again.items).toEqual([]);
        expect(again.next).toBe(page.next);
        const fromStart = await s.events({ project: p, after: start.next!, limit: 1 });
        expect(fromStart.items.map((e) => e.id)).toEqual([live[0]!.id]);
        expect(events.length).toBe(12);
      });

      test("bad cursors and bad fields are ValidationErrors", async (s) => {
        const p = freshProject("bad");
        // All-digit path segments are refused: Postgres would index into arrays, SQLite and the
        // reference would not.
        expect(
          await errorName(() =>
            s.events({
              project: p,
              where: [
                {
                  field: "properties.items.0.sku",
                  filter: { kind: "text", operator: "eq", value: "A1" },
                },
              ],
            }),
          ),
        ).toBe("ValidationError");
        expect(
          await errorName(() =>
            s.trends({
              project: p,
              from: 0,
              to: 86_400_000,
              interval: "day",
              series: [{ event: "$any", math: "total" }],
              breakdown: { field: "properties.items.0.sku" },
            }),
          ),
        ).toBe("ValidationError");
        // Text filter values: at most 256 characters, no NUL (a long LIKE pattern is a regex on
        // Mongo; a NUL breaks it), on every store and every filter position.
        const text = (operator: string, value: unknown) =>
          errorName(() =>
            s.events({
              project: p,
              where: [
                {
                  field: "properties.plan",
                  filter: {
                    kind: "text",
                    operator,
                    ...(Array.isArray(value) ? { values: value } : { value }),
                  } as never,
                },
              ],
            }),
          );
        expect(await text("eq", "x".repeat(257))).toBe("ValidationError");
        expect(await text("like", `${"%a".repeat(128)}%`)).toBe("ValidationError");
        expect(await text("inArray", ["ok", "y".repeat(257)])).toBe("ValidationError");
        expect(await text("contains", "a\0b")).toBe("ValidationError");
        expect(await text("eq", "x".repeat(256))).toBe("none");
        expect(
          await errorName(() =>
            s.trends({
              project: p,
              from: 0,
              to: 86_400_000,
              interval: "day",
              series: [
                {
                  event: "$any",
                  math: "total",
                  where: [
                    {
                      field: "properties.plan",
                      filter: { kind: "text", operator: "ne", value: "z".repeat(300) },
                    },
                  ],
                },
              ],
            }),
          ),
        ).toBe("ValidationError");
        // Out-of-range or fractional times / cursor positions never reach the database.
        const cursor = (key: unknown) =>
          btoa(JSON.stringify(key)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
        for (const run of [
          () => s.events({ project: p, from: 1e20 }),
          () => s.events({ project: p, to: -1e20 }),
          () => s.events({ project: p, cursor: cursor([1.5, "z"]) }),
          () => s.events({ project: p, cursor: cursor([1e20, "z"]) }),
          () => s.events({ project: p, after: cursor([2 ** 53, "z"]) }),
          () =>
            s.trends({
              project: p,
              from: 1e20,
              to: 1e20 + 86_400_000,
              interval: "day",
              series: [{ event: "$any", math: "total" }],
            }),
        ]) {
          expect(await errorName(run)).toBe("ValidationError");
        }
        expect(await errorName(() => s.events({ project: p, cursor: "not a cursor" }))).toBe(
          "ValidationError",
        );
        expect(
          await errorName(() =>
            s.events({
              project: p,
              where: [{ field: "password", filter: { kind: "text", operator: "eq", value: "x" } }],
            }),
          ),
        ).toBe("ValidationError");
        expect(
          await errorName(() =>
            s.events({
              project: p,
              where: [
                { field: "properties.a'b", filter: { kind: "text", operator: "eq", value: "x" } },
              ],
            }),
          ),
        ).toBe("ValidationError");
      });
    });

    describe("pickers", () => {
      test("eventNames by count, lastSeen; propertyKeys sorted", async (s) => {
        const p = freshProject("pick");
        const D = 86_400_000;
        await s.insertEvents([
          makeEvent(p, { event: "A", timestamp: 10, properties: { x: 1, b: 2 } }),
          makeEvent(p, { event: "B", timestamp: 30, properties: { y: 1 } }),
          makeEvent(p, { event: "A", timestamp: D + 20, properties: { a: 1 } }),
          makeEvent(p, { event: "$page", type: "page", timestamp: 5, properties: { path: "/" } }),
          makeEvent(p, { event: "A", timestamp: 2 * D, properties: { botonly: 1 }, bot: true }),
        ]);
        // Activity names come from the daily rollups (lastSeen: the UTC day start); without
        // rollups, from the 90 days up to the latest event.
        expect(await s.eventNames(p)).toEqual([
          { event: "A", type: "track", count: 2, lastSeen: s.capabilities.rollups ? D : D + 20 },
          { event: "$page", type: "page", count: 1, lastSeen: s.capabilities.rollups ? 0 : 5 },
          { event: "B", type: "track", count: 1, lastSeen: s.capabilities.rollups ? 0 : 30 },
        ]);
        expect(await s.propertyKeys(p)).toEqual(["a", "b", "path", "x", "y"]);
        expect(await s.propertyKeys(p, "A")).toEqual(["a", "b", "x"]);
        // Scoped to one account.
        await s.insertEvents([
          makeEvent(p, { event: "A", timestamp: 40, groupId: "g1", properties: { g: 1 } }),
          makeEvent(p, { event: "B", timestamp: 41, groupId: "g2", properties: { h: 1 } }),
        ]);
        expect(await s.propertyKeys(p, undefined, "g1")).toEqual(["g"]);
        expect(await s.propertyKeys(p, "B", "g1")).toEqual([]);
        expect(await s.propertyKeys(p, "B", "g2")).toEqual(["h"]);
        expect(await s.eventNames(freshProject("pick"))).toEqual([]);
      });
    });

    describe("pickers (bounded)", () => {
      test("eventNames: bookkeeping names over the 90 days up to the latest event; never a full scan", async (s) => {
        const p = freshProject("pick90");
        const D = 86_400_000;
        const identify = { type: "identify" as const, event: "$identify" };
        await s.insertEvents([
          makeEvent(p, { event: "A", timestamp: 10 }),
          makeEvent(p, { ...identify, timestamp: 1 }), // outside the window
          makeEvent(p, { ...identify, timestamp: 50 * D }),
          makeEvent(p, { ...identify, timestamp: 100 * D + 7 }), // the latest non-bot event
          makeEvent(p, { type: "group", event: "$group", timestamp: 60 * D }),
          makeEvent(p, { event: "C", timestamp: 99 * D + 3 }),
          makeEvent(p, { ...identify, timestamp: 200 * D, bot: true }), // bots never count
        ]);
        const names = await s.eventNames(p);
        const expected = [
          { event: "$identify", type: "identify", count: 2, lastSeen: 100 * D + 7 },
          { event: "$group", type: "group", count: 1, lastSeen: 60 * D },
          ...(s.capabilities.rollups ? [{ event: "A", type: "track", count: 1, lastSeen: 0 }] : []),
          {
            event: "C",
            type: "track",
            count: 1,
            lastSeen: s.capabilities.rollups ? 99 * D : 99 * D + 3,
          },
        ];
        expect(names).toEqual(expected);
      });
    });

    describe("data rights", () => {
      test("deletePerson removes events of every mapped id, identities, memberships; rollups follow", async (s) => {
        if (s.capabilities.deletes === false) return;
        const p = freshProject("del");
        const ids = await loadReportFixtures(s, p);
        const before = await collect(s.exportEvents({ project: p }));
        const fast = { project: p, from: "2026-03-02", to: "2026-03-23", interval: "day" as const };
        const slowWhere = [
          { field: "event", filter: { kind: "text" as const, operator: "isNotNull" as const } },
        ];
        await s.addGroupMember(p, "acme", ids.u1!, Date.UTC(2026, 2, 2));
        const result = await s.deletePerson(p, ids.u1!);
        // P1 = a1 + u1: #1–#9
        expect(result).toEqual({ events: 9, identities: 2 });
        expect(await s.getPerson(p, ids.u1!)).toBeNull();
        expect((await s.resolve(p, ["a1", "u1"])).size).toBe(0);
        expect((await s.getGroup(p, "acme"))?.memberCount ?? 0).toBe(0);
        const after = await collect(s.exportEvents({ project: p }));
        expect(after.length).toBe(before.length - 9);
        expect(after.some((e) => e.distinctId === "a1" || e.distinctId === "u1")).toBe(false);
        const a = await s.trends({
          ...fast,
          series: [
            { event: "$any", math: "total" },
            { event: "Signed Up", math: "total" },
          ],
        });
        const b = await s.trends({
          ...fast,
          series: [
            { event: "$any", math: "total", where: slowWhere },
            { event: "Signed Up", math: "total", where: slowWhere },
          ],
        });
        expect(a.lines.map((l) => l.buckets)).toEqual(b.lines.map((l) => l.buckets));
        // $any over the range: 38 − 3 non-activity − 1 bot − #16 (before) − #33 (at `to`) = 32, − 7 of P1
        expect(a.lines[0]!.total).toBe(25);
        expect(a.lines[1]!.total).toBe(7);
        expect(await s.deletePerson(p, "nobody")).toEqual({ events: 0, identities: 0 });
      });

      test("exportEvents: oldest first, range, person, bots included", async (s) => {
        const p = freshProject("exp");
        const ids = await loadReportFixtures(s, p);
        const all = await collect(s.exportEvents({ project: p }));
        expect(all.length).toBe(38);
        expect(all[0]!.id).toBe("fx016");
        for (let i = 1; i < all.length; i++) {
          const ok =
            all[i - 1]!.timestamp < all[i]!.timestamp ||
            (all[i - 1]!.timestamp === all[i]!.timestamp && all[i - 1]!.id < all[i]!.id);
          expect(ok).toBe(true);
        }
        const week = await collect(
          s.exportEvents({ project: p, from: "2026-03-16T00:00:00Z", to: "2026-03-23T00:00:00Z" }),
        );
        expect(week.map((e) => e.id)).toEqual([
          "fx030",
          "fx031",
          "fx009",
          "fx034",
          "fx035",
          "fx036",
          "fx032",
        ]);
        const p2 = await collect(s.exportEvents({ project: p, personId: ids.u2! }));
        expect(p2.map((e) => e.id)).toEqual([
          "fx010",
          "fx011",
          "fx012",
          "fx013",
          "fx014",
          "fx015",
          "fx037",
        ]);
      });

      test("deleteProject drops the project and nothing else", async (s) => {
        if (s.capabilities.deletes === false) return;
        const p = freshProject("dp");
        const other = freshProject("dp");
        await loadReportFixtures(s, p);
        await loadReportFixtures(s, other);
        await s.upsertGroup(p, "g", { seenAt: 1 });
        await s.deleteProject(p);
        expect((await collect(s.exportEvents({ project: p }))).length).toBe(0);
        expect((await s.listPersons({ project: p })).items).toEqual([]);
        expect((await s.listGroups({ project: p })).items).toEqual([]);
        expect(await s.eventNames(p)).toEqual([]);
        const t = await s.trends({
          project: p,
          from: "2026-03-02",
          to: "2026-03-09",
          interval: "week",
          series: [{ event: "$any", math: "total" }],
        });
        expect(t.lines[0]!.total).toBe(0);
        expect((await collect(s.exportEvents({ project: other }))).length).toBe(38);
        expect((await s.listPersons({ project: other })).items.length).toBe(7);
        // the project is usable again
        expect((await s.insertEvents([reportFixtures.events(p)[0]!])).inserted).toEqual(["msg-1"]);
      });
    });

    describe("multi-writer (ADR 0015)", () => {
      test("withProjectLock is present iff capabilities.identityLocks; writes through the view persist", async (s) => {
        expect(typeof s.withProjectLock === "function").toBe(s.capabilities.identityLocks === true);
        if (!s.capabilities.identityLocks || !s.withProjectLock) return;
        const p = freshProject("lock");
        const out = await s.withProjectLock(p, async (view) => {
          const { personId } = await view.ensurePerson(p, "d1", BASE);
          await view.linkIdentity(p, "d2", personId);
          await view.insertEvents([makeEvent(p, { distinctId: "d2" })]);
          // reads through the view see the transaction's own writes
          expect((await view.resolve(p, ["d1", "d2"])).size).toBe(2);
          return personId;
        });
        const resolved = await s.resolve(p, ["d1", "d2"]);
        expect(resolved.get("d1")).toBe(out);
        expect(resolved.get("d2")).toBe(out);
        expect((await s.events({ project: p, personId: out })).items.length).toBe(1);
      });

      test("withProjectLock: holders of one project run one at a time", async (s) => {
        if (!s.capabilities.identityLocks || !s.withProjectLock) return;
        const p = freshProject("lock_seq");
        const log: string[] = [];
        const hold = (tag: string, ms: number) =>
          s.withProjectLock!(p, async (view) => {
            log.push(`${tag}<`);
            await view.ensurePerson(p, tag, BASE);
            await new Promise((r) => setTimeout(r, ms));
            log.push(`>${tag}`);
          });
        await Promise.all([hold("a", 60), hold("b", 1), hold("c", 1)]);
        for (let i = 0; i < log.length; i += 2) {
          expect(log[i + 1]).toBe(`>${log[i]!.slice(0, -1)}`);
        }
        expect((await s.resolve(p, ["a", "b", "c"])).size).toBe(3);
      });

      test("withProjectLock: a throw rolls back the view's writes (capabilities.transactions)", async (s) => {
        if (!s.capabilities.identityLocks || !s.capabilities.transactions || !s.withProjectLock) {
          return;
        }
        const p = freshProject("lock_rb");
        let threw = false;
        try {
          await s.withProjectLock(p, async (view) => {
            await view.ensurePerson(p, "d1", BASE);
            await view.insertEvents([makeEvent(p)]);
            throw new Error("boom");
          });
        } catch {
          threw = true;
        }
        expect(threw).toBe(true);
        expect((await s.resolve(p, ["d1"])).size).toBe(0);
        expect((await s.events({ project: p })).items.length).toBe(0);
        // the lock is free again
        await s.withProjectLock(p, async (view) => void (await view.ensurePerson(p, "d1", BASE)));
        expect((await s.resolve(p, ["d1"])).size).toBe(1);
      });

      test("reconcilePersons: a consistent project is unchanged; unmapped non-bot events are counted", async (s) => {
        if (!s.reconcilePersons) return;
        const p = freshProject("rec");
        const { personId } = await s.ensurePerson(p, "d1", BASE);
        await s.linkIdentity(p, "d2", personId);
        await s.insertEvents([
          makeEvent(p, { distinctId: "d1" }),
          makeEvent(p, { distinctId: "x" }),
          makeEvent(p, { distinctId: "x" }),
          makeEvent(p, { distinctId: "y", bot: true }),
        ]);
        const before = await s.getPerson(p, personId);
        expect(await s.reconcilePersons(p, { graceMs: 0 })).toEqual({
          emptyPersons: 0,
          danglingIdentities: 0,
          unresolvedEvents: 2,
        });
        expect(await s.getPerson(p, personId)).toEqual(before);
        expect((await s.reconcilePersons(p, { graceMs: 0 })).emptyPersons).toBe(0);
      });

      test("rebuildRollups: correct rollups need no fix; trends still answer from rollups", async (s) => {
        if (!s.rebuildRollups) return;
        expect(s.capabilities.rollups).toBe(true);
        const p = freshProject("rr");
        const ids = await loadReportFixtures(s, p);
        const q = {
          project: p,
          from: "2026-03-02",
          to: "2026-03-23",
          interval: "day" as const,
          series: [{ event: "$any", math: "total" as const }],
        };
        const before = await s.trends(q);
        const first = await s.rebuildRollups(p);
        expect(first.fixed).toBe(0);
        expect(first.rows > 0).toBe(true);
        await s.deletePerson(p, ids.u1!);
        expect((await s.rebuildRollups(p)).fixed).toBe(0);
        expect((await s.trends(q)).lines[0]!.total).toBe(before.lines[0]!.total - 7);
      });
    });

    describe("parquet (capabilities.parquet)", () => {
      /** A temp directory (Node / Bun file system), removed after `fn`. */
      async function inTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
        const [{ mkdtemp, rm }, { tmpdir }, { join }] = await Promise.all([
          import("node:fs/promises"),
          import("node:os"),
          import("node:path"),
        ]);
        const dir = await mkdtemp(join(tmpdir(), "xtandard-events-parquet-"));
        try {
          await fn(dir);
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }
      const parquetOf = (s: EventStore) =>
        s.capabilities.parquet && s.exportParquet && s.importParquet
          ? { exportParquet: s.exportParquet.bind(s), importParquet: s.importParquet.bind(s) }
          : null;

      test("round trip: export → import into a fresh project → identical events, rollups follow", async (s) => {
        const pq = parquetOf(s);
        if (!pq) return;
        const p = freshProject("pq");
        const copy = freshProject("pq");
        await loadReportFixtures(s, p);
        const rich = makeEvent(p, {
          type: "identify",
          event: "$identify",
          userId: "u-ñ",
          anonymousId: null,
          distinctId: "u-ñ",
          groupId: "g1",
          sentAt: BASE - 5,
          properties: { nested: { a: [1, "two", null, true] }, emoji: "🎉", n: 1.5, big: 2 ** 40 },
          traits: { email: "x@example.com" },
          context: { page: { url: "https://example.com/?q='1'" } },
          ip: "hash",
          country: "CO",
          region: "ANT",
          city: "Medellín",
          bot: true,
        });
        await s.insertEvents([rich]);
        await inTempDir(async (dir) => {
          const path = `${dir}/events.parquet`;
          expect((await pq.exportParquet({ project: p, path })).rows).toBe(39);
          expect(await pq.importParquet(path, { project: copy })).toEqual({
            inserted: 39,
            duplicates: 0,
          });
          // idempotent by messageId
          expect(await pq.importParquet(path, { project: copy })).toEqual({
            inserted: 0,
            duplicates: 39,
          });
          const original = await collect(s.exportEvents({ project: p }));
          const copied = await collect(s.exportEvents({ project: copy }));
          expect(copied).toEqual(original.map((e) => ({ ...e, project: copy })));
          const trends = (project: string) =>
            s.trends({
              project,
              from: "2026-03-02",
              to: "2026-03-23",
              interval: "day",
              series: [{ event: "$any", math: "total" }],
            });
          const [a, b] = await Promise.all([trends(p), trends(copy)]);
          expect(b.lines).toEqual(a.lines);
          expect(b.fromRollups).toBe(a.fromRollups);
          expect(await s.eventNames(copy)).toEqual(await s.eventNames(p));
        });
      });

      test("export honours from / to / personId; import keeps the file's project by default", async (s) => {
        const pq = parquetOf(s);
        if (!pq) return;
        const p = freshProject("pq");
        const ids = await loadReportFixtures(s, p);
        await inTempDir(async (dir) => {
          const week = `${dir}/week.parquet`;
          const range = { from: "2026-03-16T00:00:00Z", to: "2026-03-23T00:00:00Z" };
          expect((await pq.exportParquet({ project: p, ...range, path: week })).rows).toBe(7);
          const person = `${dir}/person.parquet`;
          const r = await pq.exportParquet({ project: p, personId: ids.u2!, path: person });
          expect(r).toEqual({ rows: 7, path: person });
          const before = await collect(s.exportEvents({ project: p, ...range }));
          await s.deleteProject(p);
          expect(await pq.importParquet(week)).toEqual({ inserted: 7, duplicates: 0 });
          expect(await collect(s.exportEvents({ project: p }))).toEqual(before);
          // u2's events (fx010–fx015, fx037) are outside that week
          expect(await pq.importParquet(person)).toEqual({ inserted: 7, duplicates: 0 });
          expect((await collect(s.exportEvents({ project: p }))).length).toBe(14);
          const empty = `${dir}/empty.parquet`;
          expect(
            (await pq.exportParquet({ project: freshProject("none"), path: empty })).rows,
          ).toBe(0);
          expect(await pq.importParquet(empty)).toEqual({ inserted: 0, duplicates: 0 });
        });
      });
    });

    describe("reports (hand-computed fixtures)", () => {
      for (const c of reportFixtures.trends) {
        test(`trends: ${c.name}`, async (s) => {
          if (!s.capabilities.trends) return;
          const p = freshProject("tr");
          await loadReportFixtures(s, p);
          await loadReportFixtures(s, freshProject("noise"));
          const r = await s.trends({ ...c.query, project: p });
          expect(roundTrends(r.lines)).toEqual(roundTrends(c.expected));
        });
      }

      test("trends: the rollup fast path agrees with the slow path", async (s) => {
        const p = freshProject("roll");
        await loadReportFixtures(s, p);
        const base = { project: p, from: "2026-03-02", to: "2026-03-23" };
        const where = [
          { field: "type", filter: { kind: "enum" as const, operator: "isNotNull" as const } },
        ];
        for (const interval of ["day", "week"] as const) {
          const series = ["$any", "Signed Up", "$page", "Nope"].map((event) => ({
            event,
            math: "total" as const,
          }));
          const fast = await s.trends({ ...base, interval, series });
          const slow = await s.trends({
            ...base,
            interval,
            series: series.map((x) => ({ ...x, where })),
          });
          expect(fast.lines).toEqual(slow.lines);
          if (s.capabilities.rollups) expect(fast.fromRollups).toBe(true);
          expect(slow.fromRollups ?? false).toBe(false);
        }
        // a range that is not day-aligned cannot use rollups
        const partial = await s.trends({
          project: p,
          from: "2026-03-02T09:07:00Z",
          to: "2026-03-03T00:00:00Z",
          interval: "day",
          series: [{ event: "$any", math: "total" }],
        });
        expect(partial.lines[0]!.total).toBe(3); // #3 09:10, #4 09:30, #5 10:00 (#1 at 09:00 is before)
      });

      for (const c of reportFixtures.funnels) {
        test(`funnel: ${c.name}`, async (s) => {
          if (!s.capabilities.funnels) return;
          const p = freshProject("fn");
          await loadReportFixtures(s, p);
          await loadReportFixtures(s, freshProject("noise"));
          const r = await s.funnel({ ...c.query, project: p });
          expect(roundFunnel(r.overall)).toEqual(roundFunnel(c.expected.overall));
          expect(r.breakdown?.map(roundFunnel)).toEqual(c.expected.breakdown?.map(roundFunnel));
        });
      }

      for (const c of reportFixtures.retention) {
        test(`retention: ${c.name}`, async (s) => {
          if (!s.capabilities.retention) return;
          const p = freshProject("rt");
          await loadReportFixtures(s, p);
          await loadReportFixtures(s, freshProject("noise"));
          expect(await s.retention({ ...c.query, project: p })).toEqual(c.expected);
        });
      }

      test("breakdown values: strings, numbers and booleans as JSON text, the rest (none)", async (s) => {
        const p = freshProject("bd");
        await s.insertEvents(
          [12.5, 3, true, "x", null, { a: 1 }, [1], -0.25].map((v) =>
            makeEvent(p, { event: "B", timestamp: BASE, properties: { v } }),
          ),
        );
        const t = await s.trends({
          project: p,
          from: BASE,
          to: BASE + 86_400_000,
          interval: "day",
          series: [{ event: "B", math: "total" }],
          breakdown: { field: "properties.v" },
        });
        expect(t.lines.map((l) => [l.breakdown, l.total])).toEqual([
          ["(none)", 3],
          ["-0.25", 1],
          ["12.5", 1],
          ["3", 1],
          ["true", 1],
          ["x", 1],
        ]);
      });

      test("trailing spaces are significant: text filters and breakdowns keep 'pro' and 'pro ' apart", async (s) => {
        const p = freshProject("pad");
        await s.insertEvents(
          ["pro", "pro ", "pro ", "pro  ", " pro"].map((plan) =>
            makeEvent(p, { event: "P", timestamp: BASE, properties: { plan } }),
          ),
        );
        const range = { project: p, from: BASE, to: BASE + 86_400_000, interval: "day" as const };
        const t = await s.trends({
          ...range,
          series: [
            {
              event: "P",
              math: "total",
              where: [
                {
                  field: "properties.plan",
                  filter: { kind: "text", operator: "eq", value: "pro" },
                },
              ],
            },
            {
              event: "P",
              math: "total",
              where: [
                {
                  field: "properties.plan",
                  filter: { kind: "text", operator: "ne", value: "pro " },
                },
              ],
            },
            {
              event: "P",
              math: "total",
              where: [
                {
                  field: "properties.plan",
                  filter: { kind: "text", operator: "inArray", values: ["pro", "pro  "] },
                },
              ],
            },
          ],
        });
        expect(t.lines.map((l) => l.total)).toEqual([1, 3, 2]);
        const b = await s.trends({
          ...range,
          series: [{ event: "P", math: "total" }],
          breakdown: { field: "properties.plan" },
        });
        expect(b.lines.map((l) => [l.breakdown, l.total])).toEqual([
          ["pro ", 2],
          [" pro", 1],
          ["pro", 1],
          ["pro  ", 1],
        ]);
      });

      test("limits are ReportLimitErrors, malformed queries ValidationErrors", async (s) => {
        const p = freshProject("lim");
        const range = { project: p, from: "2026-01-01", to: "2026-01-08" };
        const series = { event: "$any", math: "total" as const };
        expect(
          await errorName(() =>
            s.trends({ ...range, to: "2028-01-01", interval: "day", series: [series] }),
          ),
        ).toBe("ReportLimitError");
        expect(
          await errorName(() =>
            s.trends({ ...range, interval: "day", series: Array(6).fill(series) }),
          ),
        ).toBe("ReportLimitError");
        expect(await errorName(() => s.trends({ ...range, interval: "day", series: [] }))).toBe(
          "ValidationError",
        );
        expect(
          await errorName(() =>
            s.trends({ ...range, interval: "hour" as "day", series: [series] }),
          ),
        ).toBe("ValidationError");
        expect(
          await errorName(() =>
            s.trends({
              ...range,
              from: "2026-01-08",
              to: "2026-01-01",
              interval: "day",
              series: [series],
            }),
          ),
        ).toBe("ValidationError");
        expect(
          await errorName(() =>
            s.trends({
              ...range,
              interval: "day",
              series: [{ event: "A", math: "sum", property: "country" }],
            }),
          ),
        ).toBe("ValidationError");
        if (!s.capabilities.funnels || !s.capabilities.retention) {
          // the store answers UnsupportedError for the reports it lacks
          if (!s.capabilities.funnels) {
            expect(
              await errorName(() =>
                s.funnel({ ...range, steps: [{ event: "A" }, { event: "B" }] }),
              ),
            ).toBe("UnsupportedError");
          }
          if (!s.capabilities.retention) {
            expect(await errorName(() => s.retention({ ...range, interval: "week" }))).toBe(
              "UnsupportedError",
            );
          }
          return;
        }
        const steps = Array.from({ length: s.capabilities.maxFunnelSteps + 1 }, () => ({
          event: "A",
        }));
        expect(await errorName(() => s.funnel({ ...range, steps }))).toBe("ReportLimitError");
        expect(await errorName(() => s.funnel({ ...range, steps: [{ event: "A" }] }))).toBe(
          "ValidationError",
        );
        expect(
          await errorName(() =>
            s.funnel({
              ...range,
              steps: [{ event: "A" }, { event: "B" }],
              windowMs: 91 * 86_400_000,
            }),
          ),
        ).toBe("ReportLimitError");
        expect(
          await errorName(() => s.retention({ ...range, interval: "week", periods: 27 })),
        ).toBe("ReportLimitError");
        expect(
          await errorName(() =>
            s.trends({
              ...range,
              interval: "day",
              series: [series],
              where: [{ field: "properties.x", filter: { kind: "date", operator: "isNull" } }],
            }),
          ),
        ).toBe("ValidationError");
      });

      test("empty project: zero-filled buckets, empty funnel and cohorts", async (s) => {
        const p = freshProject("empty");
        const t = await s.trends({
          project: p,
          from: "2026-01-05",
          to: "2026-01-08",
          interval: "day",
          series: [{ event: "$any", math: "uniques" }],
          breakdown: { field: "country" },
        });
        expect(t.lines).toEqual([]);
        if (s.capabilities.funnels) {
          const f = await s.funnel({
            project: p,
            from: "2026-01-05",
            to: "2026-01-08",
            steps: [{ event: "A" }, { event: "B" }],
          });
          expect(
            f.overall.steps.map((x) => [
              x.count,
              x.conversion,
              x.stepConversion,
              x.avgSecondsFromPrevious,
            ]),
          ).toEqual([
            [0, 0, 1, null],
            [0, 0, 0, null],
          ]);
        }
        if (s.capabilities.retention) {
          const r = await s.retention({
            project: p,
            from: "2026-01-05",
            to: "2026-01-07",
            interval: "day",
            periods: 2,
          });
          expect(r.cohorts).toEqual([
            { at: "2026-01-05T00:00:00.000Z", size: 0, counts: [0, 0] },
            { at: "2026-01-06T00:00:00.000Z", size: 0, counts: [0, 0] },
          ]);
        }
        const plain = await s.trends({
          project: p,
          from: "2026-01-05T12:00:00Z",
          to: "2026-01-06T12:00:00Z",
          interval: "day",
          series: [{ event: "$any", math: "sum", property: "properties.v" }],
        });
        expect(plain.lines).toEqual([
          {
            series: 0,
            label: "$any",
            buckets: [
              { at: "2026-01-05T00:00:00.000Z", value: 0 },
              { at: "2026-01-06T00:00:00.000Z", value: 0 },
            ],
            total: 0,
          },
        ]);
      });
    });

    describe("time zones (capabilities.timeZones, ADR 0014)", () => {
      for (const c of zoneFixtures.trends) {
        test(`trends: ${c.name}`, async (s) => {
          if (!s.capabilities.timeZones) return;
          const p = freshProject("tz");
          await loadZoneFixtures(s, p);
          await loadZoneFixtures(s, freshProject("noise"));
          const r = await s.trends({ ...c.query, project: p });
          expect(r.lines).toEqual(c.expected);
          expect(r.fromRollups ?? false).toBe(false);
        });
      }

      for (const c of zoneFixtures.retention) {
        test(`retention: ${c.name}`, async (s) => {
          if (!s.capabilities.timeZones || !s.capabilities.retention) return;
          const p = freshProject("tzr");
          await loadZoneFixtures(s, p);
          await loadZoneFixtures(s, freshProject("noise"));
          expect(await s.retention({ ...c.query, project: p })).toEqual(c.expected);
        });
      }

      test('UTC is the default; an explicit "UTC" changes nothing (rollups included)', async (s) => {
        const p = freshProject("tzu");
        await loadReportFixtures(s, p);
        const q = {
          project: p,
          from: "2026-03-02",
          to: "2026-03-09",
          interval: "day" as const,
          series: [{ event: "$any", math: "total" as const }],
        };
        const implicit = await s.trends(q);
        const explicit = await s.trends({ ...q, timeZone: "UTC" });
        expect(explicit).toEqual(implicit);
        expect(implicit.lines[0]!.buckets[0]!.at).toBe("2026-03-02T00:00:00.000Z");
      });

      test("an unknown zone is a ValidationError; a zone on a UTC-only store a ReportLimitError", async (s) => {
        const p = freshProject("tzv");
        const base = {
          project: p,
          from: "2026-03-02",
          to: "2026-03-09",
          interval: "day" as const,
          series: [{ event: "$any", math: "total" as const }],
        };
        expect(await errorName(() => s.trends({ ...base, timeZone: "Mars/Olympus" }))).toBe(
          "ValidationError",
        );
        expect(await errorName(() => s.trends({ ...base, timeZone: "+05:30" }))).toBe(
          "ValidationError",
        );
        if (!s.capabilities.retention) return;
        expect(
          await errorName(() => s.retention({ ...base, timeZone: "Europe/Berlin", periods: 2 })),
        ).toBe(s.capabilities.timeZones ? "none" : "ReportLimitError");
      });
    });

    describe("unordered funnels (capabilities.unorderedFunnels, ADR 0016)", () => {
      for (const c of reportFixtures2.unorderedFunnels) {
        test(`funnel: ${c.name}`, async (s) => {
          if (!s.capabilities.funnels) return; // no funnels at all (UnsupportedError)
          const p = freshProject("uf");
          if (!s.capabilities.unorderedFunnels) {
            expect(await errorName(() => s.funnel({ ...c.query, project: p }))).toBe(
              "ReportLimitError",
            );
            return;
          }
          await loadReportFixtures(s, p);
          await loadReportFixtures(s, freshProject("noise"));
          const r = await s.funnel({ ...c.query, project: p });
          expect(roundFunnel(r.overall)).toEqual(roundFunnel(c.expected.overall));
          if (c.expected.breakdown) {
            expect(r.breakdown?.map(roundFunnel)).toEqual(c.expected.breakdown.map(roundFunnel));
          } else expect(r.breakdown).toBe(undefined);
        });
      }

      test("order is validated", async (s) => {
        if (!s.capabilities.funnels) return;
        const q = {
          project: freshProject("ufv"),
          from: "2026-03-02",
          to: "2026-03-09",
          steps: [{ event: "A" }, { event: "B" }],
        };
        expect(await errorName(() => s.funnel({ ...q, order: "sideways" as never }))).toBe(
          "ValidationError",
        );
        expect(await errorName(() => s.funnel({ ...q, order: "ordered" }))).toBe("none");
      });
    });

    describe("paths (capabilities.paths, ADR 0016)", () => {
      for (const c of reportFixtures2.paths) {
        test(`paths: ${c.name}`, async (s) => {
          if (!s.capabilities.paths || !s.paths) return;
          const p = freshProject("pa");
          await loadReportFixtures(s, p);
          await loadReportFixtures(s, freshProject("noise"));
          expect(roundPaths(await s.paths({ ...c.query, project: p }))).toEqual(
            roundPaths(c.expected),
          );
        });
      }

      test("empty project; malformed queries and limits", async (s) => {
        if (!s.capabilities.paths || !s.paths) return;
        const paths = s.paths.bind(s);
        const q = { project: freshProject("pv"), from: "2026-03-02", to: "2026-03-09" };
        expect(await paths(q)).toEqual({ direction: "after", units: 0, nodes: [], links: [] });
        expect(await paths({ ...q, end: "A" })).toEqual({
          direction: "before",
          units: 0,
          nodes: [],
          links: [],
        });
        const err = (x: Record<string, unknown>) => errorName(() => paths({ ...q, ...x }));
        expect(await err({ start: "A", end: "B" })).toBe("ValidationError");
        expect(await err({ start: "A", exclude: ["A"] })).toBe("ValidationError");
        expect(await err({ steps: 1 })).toBe("ValidationError");
        expect(await err({ steps: 7 })).toBe("ReportLimitError");
        expect(await err({ windowMs: 31 * 86_400_000 })).toBe("ReportLimitError");
        expect(await err({ limit: 51 })).toBe("ReportLimitError");
        expect(await err({ exclude: "A" })).toBe("ValidationError");
        expect(
          await err({
            where: [{ field: "nope", filter: { kind: "text", operator: "eq", value: "x" } }],
          }),
        ).toBe("ValidationError");
        expect(await err({ to: "2028-01-01" })).toBe("ReportLimitError");
      });
    });

    describe("cohorts (capabilities.cohorts, ADR 0016)", () => {
      const sorted = (xs: string[]) => [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

      for (const c of reportFixtures2.cohorts) {
        test(`members: ${c.name}`, async (s) => {
          if (!s.capabilities.cohorts || !s.cohortMembers || !s.cohortCount) return;
          const p = freshProject("co");
          const ids = await loadCohortFixtures(s, p);
          await loadCohortFixtures(s, freshProject("noise"));
          const options = { asOf: c.asOf, ...(c.groupId ? { groupId: c.groupId } : {}) };
          const page = await s.cohortMembers(p, c.filter, options);
          const expected = sorted(c.expected.map((d) => ids[d]!));
          expect(page).toEqual({ items: expected, next: null });
          expect(await s.cohortCount(p, c.filter, options)).toBe(expected.length);
        });
      }

      test("members: keyset paging without gaps or duplicates", async (s) => {
        if (!s.capabilities.cohorts || !s.cohortMembers) return;
        const p = freshProject("cop");
        const ids = await loadCohortFixtures(s, p);
        const filter = { type: "did" as const, event: "$any" };
        const seen: string[] = [];
        let cursor: string | undefined;
        for (let i = 0; i < 10; i++) {
          const page = await s.cohortMembers(p, filter, {
            asOf: "2026-03-23",
            limit: 3,
            ...(cursor ? { cursor } : {}),
          });
          seen.push(...page.items);
          if (!page.next) break;
          cursor = page.next;
        }
        expect(seen).toEqual(sorted(Object.values(ids)));
        expect(await errorName(() => s.cohortMembers!(p, filter, { cursor: "nope!" }))).toBe(
          "ValidationError",
        );
        expect(await errorName(() => s.cohortMembers!(p, filter, { limit: 1001 }))).toBe(
          "ValidationError",
        );
      });

      test("malformed filters are ValidationErrors", async (s) => {
        if (!s.capabilities.cohorts || !s.cohortCount) return;
        const p = freshProject("cov");
        const bad: unknown[] = [
          null,
          { type: "nope" },
          { type: "did" },
          { type: "did", event: "A", atLeast: 0 },
          { type: "didNot", event: "A", atLeast: 2 },
          { type: "did", event: "A", within: 0.5 },
          { type: "did", event: "A", within: 367 },
          { type: "and", filters: [] },
          { type: "traits", where: [] },
          {
            type: "traits",
            where: [
              { field: "properties.plan", filter: { kind: "text", operator: "eq", value: "x" } },
            ],
          },
          {
            type: "or",
            filters: [
              {
                type: "or",
                filters: [
                  {
                    type: "or",
                    filters: [
                      {
                        type: "or",
                        filters: [{ type: "or", filters: [{ type: "did", event: "A" }] }],
                      },
                    ],
                  },
                ],
              },
            ],
          },
          { type: "or", filters: Array.from({ length: 21 }, () => ({ type: "did", event: "A" })) },
        ];
        for (const f of bad) {
          expect(await errorName(() => s.cohortCount!(p, f as CohortFilter))).toBe(
            "ValidationError",
          );
        }
      });

      const reportCase = async (
        s: EventStore,
        run: (p: string) => Promise<unknown>,
        expected: unknown,
      ): Promise<void> => {
        const p = freshProject("cor");
        if (!s.capabilities.cohorts) {
          expect(await errorName(() => run(p))).toBe("ReportLimitError");
          return;
        }
        await loadCohortFixtures(s, p);
        await loadCohortFixtures(s, freshProject("noise"));
        expect(await run(p)).toEqual(expected);
      };

      for (const c of reportFixtures2.cohortTrends) {
        test(`trends: ${c.name}`, async (s) => {
          await reportCase(
            s,
            async (p) => {
              const r = await s.trends({ ...c.query, project: p });
              return { lines: roundTrends(r.lines), fromRollups: r.fromRollups ?? false };
            },
            { lines: roundTrends(c.expected), fromRollups: false },
          );
        });
      }
      for (const c of reportFixtures2.cohortFunnels) {
        test(`funnel: ${c.name}`, async (s) => {
          if (!s.capabilities.funnels) return;
          await reportCase(
            s,
            async (p) => roundFunnel((await s.funnel({ ...c.query, project: p })).overall),
            roundFunnel(c.expected.overall),
          );
        });
      }
      for (const c of reportFixtures2.cohortRetention) {
        test(`retention: ${c.name}`, async (s) => {
          if (!s.capabilities.retention) return;
          await reportCase(s, (p) => s.retention({ ...c.query, project: p }), c.expected);
        });
      }
      for (const c of reportFixtures2.cohortPaths) {
        test(`paths: ${c.name}`, async (s) => {
          if (!s.capabilities.paths || !s.paths) return;
          await reportCase(
            s,
            async (p) => roundPaths(await s.paths!({ ...c.query, project: p })),
            roundPaths(c.expected),
          );
        });
      }

      test("a cohort id (unresolved) is a ValidationError for a store", async (s) => {
        if (!s.capabilities.cohorts) return;
        const q = {
          project: freshProject("coi"),
          from: "2026-03-02",
          to: "2026-03-09",
          interval: "day" as const,
          series: [{ event: "$any", math: "total" as const }],
          cohort: "coh_123",
        };
        expect(await errorName(() => s.trends(q))).toBe("ValidationError");
      });
    });
  });
}

/**
 * The companion wrapper against the full conformance suite, without Docker: a backend that keeps
 * events in memory and computes every report with the reference implementation, mapping
 * distinct ids to persons only through `CompanionIdentity` (as Tinybird / Analytics Engine do).
 * Runs with a memory companion and with a Postgres (PGlite) companion, whose project lock the
 * wrapper exposes.
 */
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { describe, expect, test, vi } from "vitest";
import { createMemoryEventStore } from "../src/entry-store-memory.ts";
import { createPostgresEventStore } from "../src/entry-store-postgres.ts";
import {
  companionIdentity,
  createCompanionEventStore,
  type CompanionBackend,
} from "../src/entry-store-tinybird.ts";
import { compareKeyset } from "../src/reports/cursor.ts";
import {
  referenceEvents,
  referenceExport,
  referenceFunnel,
  referencePaths,
  referenceRetention,
  referenceTrends,
} from "../src/reports/reference.ts";
import type { StoredEvent } from "../src/schema.ts";
import type { EventStore } from "../src/store/contract.ts";
import {
  compareEventNames,
  EVENT_NAME_WINDOW_MS,
  PROPERTY_KEY_SAMPLE,
} from "../src/store/shared.ts";
import { runEventStoreConformance } from "../src/testing.ts";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/** An in-memory backend: reports through the reference, identity only through the companion. */
function memoryBackend(): CompanionBackend {
  const byProject = new Map<string, StoredEvent[]>();
  const of = (project: string) => byProject.get(project) ?? [];
  const ids = (events: readonly StoredEvent[]) => [...new Set(events.map((e) => e.distinctId))];
  const onlyIds = (list: readonly string[] | null) => {
    const set = list ? new Set(list) : null;
    return (d: string) => (set === null ? undefined : set.has(d) ? "$person" : undefined);
  };
  return {
    capabilities: { rollups: false, timeZones: true, unorderedFunnels: true, paths: true },
    async migrate() {},
    async insertEvents(events) {
      const out = { inserted: [] as string[], duplicates: [] as string[] };
      for (const e of events) {
        const list = byProject.get(e.project) ?? [];
        if (list.some((x) => x.messageId === e.messageId)) out.duplicates.push(e.messageId);
        else {
          list.push(structuredClone(e));
          byProject.set(e.project, list);
          out.inserted.push(e.messageId);
        }
      }
      return out;
    },
    async events(q, list) {
      const personOf = onlyIds(list);
      return referenceEvents(
        { ...q, personId: list === null ? null : "$person" },
        { events: of(q.project), personOf },
      );
    },
    async *exportEvents(q, list) {
      const personOf = onlyIds(list);
      yield* referenceExport(
        { ...q, personId: list === null ? null : "$person" },
        { events: of(q.project), personOf },
      );
    },
    async trends(q, identity) {
      const events = of(q.project);
      const units = await identity.units(q.project, ids(events));
      return referenceTrends(q, { events, personOf: units.unitOf, persons: [] });
    },
    async funnel(q, identity) {
      const events = of(q.project);
      const units = await identity.units(q.project, ids(events));
      return referenceFunnel(q, { events, personOf: units.unitOf, persons: [] });
    },
    async retention(q, identity) {
      const events = of(q.project);
      const units = await identity.units(q.project, ids(events));
      return referenceRetention(q, {
        events,
        personOf: units.unitOf,
        persons: await units.persons(),
      });
    },
    async paths(q, identity) {
      const events = of(q.project);
      const units = await identity.units(q.project, ids(events));
      return referencePaths(q, { events, personOf: units.unitOf, persons: [] });
    },
    async eventNames(project) {
      const live = of(project).filter((e) => !e.bot);
      if (live.length === 0) return [];
      const since = Math.max(...live.map((e) => e.timestamp)) - EVENT_NAME_WINDOW_MS;
      const stats = new Map<
        string,
        { event: string; type: StoredEvent["type"]; count: number; lastSeen: number }
      >();
      for (const e of live) {
        if (e.timestamp < since) continue;
        const k = `${e.event}\u0000${e.type}`;
        const s = stats.get(k) ?? { event: e.event, type: e.type, count: 0, lastSeen: e.timestamp };
        s.count++;
        s.lastSeen = Math.max(s.lastSeen, e.timestamp);
        stats.set(k, s);
      }
      return [...stats.values()].sort(compareEventNames);
    },
    async propertyKeys(project, event, groupId) {
      const recent = of(project)
        .filter((e) => !e.bot && (event === undefined || e.event === event))
        .filter((e) => groupId === undefined || e.groupId === groupId)
        .sort((a, b) => compareKeyset([b.timestamp, b.id], [a.timestamp, a.id]))
        .slice(0, PROPERTY_KEY_SAMPLE);
      return [...new Set(recent.flatMap((e) => Object.keys(e.properties)))].sort();
    },
    async deleteEvents(project, list) {
      const before = of(project);
      const keep = list === null ? [] : before.filter((e) => !list.includes(e.distinctId));
      byProject.set(project, keep);
      return before.length - keep.length;
    },
  };
}

describe("companion store: memory backend + memory companion", () => {
  const store = createCompanionEventStore(memoryBackend(), { companion: createMemoryEventStore() });
  runEventStoreConformance({ describe, test, expect }, () => store, {
    name: "companion (memory companion)",
  });
});

describe("companion store: memory backend + Postgres (PGlite) companion with project locks", () => {
  let ready: Promise<EventStore> | undefined;
  const make = () =>
    (ready ??= (async () => {
      const companion = createPostgresEventStore({
        db: drizzle(new PGlite()),
        tablePrefix: "cmp_",
      });
      const store = createCompanionEventStore(memoryBackend(), { companion });
      await store.migrate();
      return store;
    })());
  runEventStoreConformance({ describe, test, expect }, make, {
    name: "companion (postgres companion)",
    timeout: 60_000,
  });

  test("the lock comes from the companion; events stay outside its transaction", async () => {
    const store = await make();
    expect(store.capabilities.identityLocks).toBe(true);
    expect(store.capabilities.transactions).toBe(false);
    expect(store.capabilities.identity).toBe("companion");
  });
});

describe("companion identity", () => {
  test("units: a person counts as its smallest id; unknown ids as themselves", async () => {
    const companion = createMemoryEventStore();
    const a = await companion.ensurePerson("p", "b-anon", 10);
    await companion.linkIdentity("p", "a-user", a.personId);
    await companion.linkIdentity("p", "c-other", a.personId);
    await companion.ensurePerson("p", "solo", 20);
    const units = await companionIdentity(companion).units("p", [
      "c-other",
      "b-anon",
      "a-user",
      "solo",
      "ghost",
      "solo",
    ]);
    expect([...units.aliases.entries()].sort()).toEqual([
      ["b-anon", "a-user"],
      ["c-other", "a-user"],
    ]);
    expect(units.unitOf("c-other")).toBe("a-user");
    expect(units.unitOf("ghost")).toBe("ghost");
    expect((await units.persons()).sort((x, y) => x.firstSeen - y.firstSeen)).toEqual([
      { id: "a-user", firstSeen: 10 },
      { id: "solo", firstSeen: 20 },
    ]);
  });

  test("more ids than maxDistinctIds is a ReportLimitError; the bound must be positive", async () => {
    const identity = companionIdentity(createMemoryEventStore(), 2);
    const error = await identity.units("p", ["a", "b", "c"]).catch((e: unknown) => e);
    expect((error as Error).name).toBe("ReportLimitError");
    expect((await identity.units("p", ["a", "a", "b"])).aliases.size).toBe(0);
    expect(() => companionIdentity(createMemoryEventStore(), 0)).toThrow(/maxDistinctIds/);
  });

  test("an append-only backend: deletePerson is UnsupportedError, funnels too", async () => {
    const { deleteEvents: _d, funnel: _f, ...rest } = memoryBackend();
    const store = createCompanionEventStore(
      { ...rest, capabilities: { deletes: false, funnels: false } },
      { companion: createMemoryEventStore() },
    );
    const { personId } = await store.ensurePerson("p", "x", 1);
    expect(await store.deletePerson("p", personId).catch((e: Error) => e.name)).toBe(
      "UnsupportedError",
    );
    expect((await store.getPerson("p", personId))?.id).toBe(personId);
    expect(
      await store
        .funnel({ project: "p", from: 0, to: 1, steps: [{ event: "a" }, { event: "b" }] })
        .catch((e: Error) => e.name),
    ).toBe("UnsupportedError");
    await store.deleteProject("p");
    expect(await store.getPerson("p", personId)).toBeNull();
  });
});

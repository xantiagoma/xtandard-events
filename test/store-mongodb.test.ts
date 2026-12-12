/**
 * The MongoDB event store against a live server (`MONGO_URL`: the kit CI's `mongo:7` service;
 * locally Docker `mongo:7`): the full conformance suite plus Mongo-specific extras. Each run works
 * in its own database, dropped afterwards. The live suites skip when `MONGO_URL` is unset.
 */
import { MongoClient } from "mongodb";
import { afterAll, describe, expect, test, vi } from "vitest";
import { createMongoEventStore, type MongoEventStore } from "../src/entry-store-mongodb.ts";
import { jsonNumberText, likeToRegex } from "../src/store/mongo/expr.ts";
import type { StoredEvent } from "../src/schema.ts";
import { createMemoryEventStore } from "../src/store/memory.ts";
import type { EventStore, Where } from "../src/store/contract.ts";
import { runEventStoreConformance } from "../src/testing.ts";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const MONGO_URL = process.env.MONGO_URL;

/** A plain track event `n` of project `p` on 2026-01-05 (UTC). */
const fixtureEvent = (p: string, n: number): StoredEvent => ({
  id: `ev${String(n).padStart(6, "0")}`,
  project: p,
  messageId: `m${n}`,
  type: "track",
  event: "Clicked",
  distinctId: "d1",
  userId: null,
  anonymousId: "d1",
  groupId: null,
  timestamp: Date.UTC(2026, 0, 5) + n,
  receivedAt: Date.UTC(2026, 0, 5) + n,
  sentAt: null,
  properties: {},
  traits: null,
  context: {},
  ip: null,
  country: null,
  region: null,
  city: null,
  bot: false,
});

test("likeToRegex: anchored, escapes, wildcards over code points", () => {
  expect(likeToRegex("Pro%")).toBe("^Pro.*$");
  expect(likeToRegex("Pro\\_x")).toBe("^Pro_x$");
  expect(likeToRegex("[a]*?")).toBe("^\\[a\\]\\*\\?$");
  expect(likeToRegex("a_b")).toBe("^a.b$");
  expect(likeToRegex("a\\")).toBe("^a\\\\$");
  // runs of % collapse (fewer backtracking points); an escaped % stays literal
  expect(likeToRegex("%%a%%%b%")).toBe("^.*a.*b.*$");
  expect(likeToRegex("\\%%")).toBe("^%.*$");
});

test("needs a db, a client or a url; a bad prefix throws", () => {
  expect(() => createMongoEventStore({})).toThrow(/store\/mongodb.*db.*client.*url/);
  expect(() =>
    createMongoEventStore({ url: "mongodb://localhost:1", collectionPrefix: "bad-prefix" }),
  ).toThrow(/collectionPrefix/);
});

describe.skipIf(!MONGO_URL)("mongodb (live)", () => {
  const dbName = `xe_store_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  let mongo: MongoClient | undefined;
  const conn = () => (mongo ??= new MongoClient(MONGO_URL!));
  let store: Promise<MongoEventStore> | undefined;
  const make = () =>
    (store ??= (async () => {
      const s = createMongoEventStore({ db: conn().db(dbName) });
      await s.migrate();
      await s.migrate(); // idempotent
      return s;
    })());

  runEventStoreConformance({ describe, test, expect }, make, { name: "mongodb" });

  describe("mongodb extras", () => {
    test("number breakdown text matches JSON.stringify", async () => {
      const values = [
        0,
        -0,
        3,
        -7,
        12.5,
        -0.25,
        0.1,
        0.1 + 0.2,
        1e-6,
        -1.234e-5,
        1e-7,
        1.5e-7,
        0.0001,
        1e15,
        1e16,
        -5e17,
        123e15,
        9.999e20,
        1e21,
        1.5e300,
        -2.5e-300,
        2 ** 31,
        2 ** 40,
        2 ** 53,
        1.2345678901234567e19,
        999999999999999.9,
        Number.MAX_VALUE,
        Number.MIN_VALUE,
      ];
      const rows = await conn()
        .db(dbName)
        .aggregate([
          { $documents: values.map((v, i) => ({ i, v })) },
          { $project: { _id: 0, i: 1, s: jsonNumberText("$v") } },
          { $sort: { i: 1 } },
        ])
        .toArray();
      expect(rows.map((r) => r.s)).toEqual(values.map((v) => JSON.stringify(v)));
    });

    test("agrees with the memory store on a seeded random dataset", async () => {
      const s = await make();
      const mem = createMemoryEventStore();
      const p = `rand_${Date.now()}`;
      let seed = 42;
      const rnd = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
      const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
      const D = 86_400_000;
      const T0 = Date.UTC(2026, 0, 1);
      const names = ["A", "B", "C", "D"];
      const events: StoredEvent[] = [];
      for (let i = 0; i < 600; i++) {
        const type = pick(["track", "track", "track", "page", "screen", "identify"] as const);
        const d = `d${Math.floor(rnd() * 25)}`;
        events.push({
          id: `r${String(i).padStart(5, "0")}`,
          project: p,
          messageId: `rm${i}`,
          type,
          event: type === "track" ? pick(names) : `$${type}`,
          distinctId: d,
          userId: null,
          anonymousId: d,
          groupId: pick([null, "g1", "g2", "g3"]),
          // coarse times so equal timestamps happen
          timestamp: T0 + Math.floor(rnd() * 40) * (D / 4) + pick([0, 0, 1, 3_600_000]),
          receivedAt: T0 + i,
          sentAt: null,
          properties: {
            plan: pick(["free", "pro", "Pro", null, 3, true]),
            amount: pick([1, 2.5, "7", -4, 100]),
            nested: pick([{ k: "x" }, { k: 2 }, [1], "flat"]),
          },
          traits: null,
          context: { app: pick(["web", "ios"]) },
          ip: null,
          country: pick(["US", "DE", null]),
          region: null,
          city: null,
          bot: rnd() < 0.05,
        });
      }
      for (const st of [s, mem] as EventStore[]) {
        await st.insertEvents(events);
        for (let k = 0; k < 25; k++) await st.ensurePerson(p, `d${k}`, T0 + k * D);
      }
      // a few merges, same on both (person ids differ between stores: map by distinct id)
      for (const [a, b] of [
        ["d1", "d2"],
        ["d3", "d4"],
        ["d5", "d1"],
      ] as const) {
        for (const st of [s, mem] as EventStore[]) {
          const m = await st.resolve(p, [a, b]);
          await st.mergePersons(p, m.get(a)!, m.get(b)!);
        }
      }
      const wheres: (Where | undefined)[] = [
        undefined,
        [{ field: "properties.plan", filter: { kind: "text", operator: "ilike", value: "pro" } }],
        [
          {
            field: "properties.amount",
            filter: { kind: "number", operator: "notInArray", values: [1, 100] },
          },
        ],
        [{ field: "properties.nested.k", filter: { kind: "text", operator: "ne", value: "x" } }],
        [{ field: "country", filter: { kind: "text", operator: "isNull" } }],
      ];
      const range = { from: T0 + 2 * D, to: T0 + 9 * D };
      for (const where of wheres) {
        for (const interval of ["day", "week"] as const) {
          for (const breakdown of [
            undefined,
            { field: "properties.plan", limit: 2 },
            { field: "country" },
          ]) {
            const q = {
              project: p,
              ...range,
              interval,
              breakdown,
              where,
              series: [
                { event: "$any", math: "uniques" as const },
                { event: "A", math: "uniques" as const, unit: "group" as const },
                { event: "B", math: "sum" as const, property: "properties.amount" },
                { event: "C", math: "total" as const },
              ],
            };
            const [a, b] = await Promise.all([s.trends(q), mem.trends(q)]);
            expect(a.lines).toEqual(b.lines);
          }
        }
        for (const unit of ["person", "group"] as const) {
          for (const windowMs of [D / 2, 3 * D]) {
            const q = {
              project: p,
              ...range,
              unit,
              windowMs,
              where,
              breakdown: { field: "properties.plan", limit: 2 },
              steps: [{ event: "A" }, { event: "B" }, { event: "A" }, { event: "$any" }],
            };
            const [a, b] = await Promise.all([s.funnel(q), mem.funnel(q)]);
            expect(a).toEqual(b);
          }
        }
        for (const startEvent of [undefined, "A"]) {
          const q = {
            project: p,
            ...range,
            interval: "day" as const,
            periods: 5,
            startEvent,
            returnEvent: "B",
            where,
          };
          const [a, b] = await Promise.all([s.retention(q), mem.retention(q)]);
          expect(a).toEqual(b);
        }
      }
      const ids = (page: { items: StoredEvent[] }) => page.items.map((e) => e.id);
      for (const where of wheres) {
        expect(ids(await s.events({ project: p, where, limit: 500 }))).toEqual(
          ids(await mem.events({ project: p, where, limit: 500 })),
        );
      }
      expect(await s.propertyKeys(p)).toEqual(await mem.propertyKeys(p));
      expect(await s.eventNames(p)).toEqual(await mem.eventNames(p));
    });

    test("kv() is a kit KV storage on the same database", async () => {
      const s = await make();
      await s.kv().setItem("evt/projects/Acme", { id: "Acme" });
      await s.kv().setItem("evt/projects/acme", { id: "acme" });
      expect(await s.kv().getItem("evt/projects/Acme")).toEqual({ id: "Acme" });
      expect(await conn().db(dbName).collection(s.collections.kv).countDocuments()).toBe(2);
    });

    test("filters keep SQL three-valued logic over typed JSON values", async () => {
      const s = await make();
      const p = `tvl_${Date.now()}`;
      const values = [1, "1", null, "x", true, { a: 1 }, [1]];
      await s.insertEvents(
        values.map((v, i) => ({
          id: `e${i}`,
          project: p,
          messageId: `m${i}`,
          type: "track" as const,
          event: "E",
          distinctId: "d",
          userId: null,
          anonymousId: "d",
          groupId: null,
          timestamp: 1000 + i,
          receivedAt: 1000 + i,
          sentAt: null,
          properties: { v, ["$odd"]: i },
          traits: null,
          context: {},
          ip: null,
          country: null,
          region: null,
          city: null,
          bot: false,
        })),
      );
      const ids = async (where: Parameters<MongoEventStore["events"]>[0]["where"]) =>
        (await s.events({ project: p, where, limit: 100 })).items.map((e) => e.id).sort();
      // ne never matches a NULL (or a value of another type)
      expect(
        await ids([
          { field: "properties.v", filter: { kind: "text", operator: "ne", value: "x" } },
        ]),
      ).toEqual(["e1"]);
      // NOT (v = 1) as numbers: only numeric v that is not 1 — none
      expect(
        await ids([
          {
            field: "properties.v",
            filter: { kind: "number", operator: "notInArray", values: [1] },
          },
        ]),
      ).toEqual([]);
      // text isNull: everything that isn't a string
      expect(
        await ids([{ field: "properties.v", filter: { kind: "text", operator: "isNull" } }]),
      ).toEqual(["e0", "e2", "e4", "e5", "e6"]);
      // a `$`-prefixed key reads through $getField
      expect(
        await ids([
          { field: "properties.$odd", filter: { kind: "number", operator: "gte", value: 5 } },
        ]),
      ).toEqual(["e5", "e6"]);
      // a value that looks like a field path stays a literal
      expect(
        await ids([
          { field: "properties.v", filter: { kind: "text", operator: "eq", value: "$v" } },
        ]),
      ).toEqual([]);
    });
  });

  describe("mongodb multi-writer (ADR 0015)", () => {
    const project = () => `mw_${Math.random().toString(36).slice(2, 10)}`;

    test("a lapsed lease is taken over; a held one times out", async () => {
      const s = await make();
      const p = project();
      const locks = conn()
        .db(dbName)
        .collection<{ _id: string; owner: string; expiresAt: Date }>(s.collections.locks);
      await locks.insertOne({ _id: p, owner: "crashed", expiresAt: new Date(Date.now() - 1000) });
      expect(await s.withProjectLock!(p, async () => "ran")).toBe("ran");
      expect(await locks.countDocuments({ _id: p })).toBe(0); // released

      await locks.insertOne({ _id: p, owner: "alive", expiresAt: new Date(Date.now() + 60_000) });
      const impatient = createMongoEventStore({ db: conn().db(dbName), lockTimeoutMs: 200 });
      await expect(impatient.withProjectLock!(p, async () => "ran")).rejects.toThrow(/timed out/);
      await locks.deleteOne({ _id: p });
    });

    test("reconcilePersons and rebuildRollups repair a crash's leftovers", async () => {
      const s = await make();
      const p = project();
      const db = conn().db(dbName);
      const { personId } = await s.ensurePerson(p, "d1", 1000);
      await s.insertEvents([
        { ...fixtureEvent(p, 1), distinctId: "d1" },
        { ...fixtureEvent(p, 2), distinctId: "d2" },
      ]);
      // A crash between creating a person and claiming its id; an identity without a person;
      // a rollup increment that never happened.
      await db.collection(s.collections.persons).insertOne({
        project: p,
        id: "prs_orphan",
        traits: {},
        identified: false,
        firstSeen: 1,
        lastSeen: 1,
        createdAt: 1,
      });
      await db
        .collection(s.collections.identities)
        .insertOne({ project: p, distinctId: "d2", personId: "prs_lost", createdAt: 1 });
      await db.collection(s.collections.dailyRollups).deleteMany({ project: p });

      expect(await s.reconcilePersons!(p, { graceMs: 0 })).toEqual({
        emptyPersons: 1,
        danglingIdentities: 1,
        unresolvedEvents: 0,
      });
      expect(await s.getPerson(p, "prs_orphan")).toBeNull();
      expect((await s.getPerson(p, "prs_lost"))?.distinctIds).toEqual(["d2"]);
      expect((await s.getPerson(p, personId))?.distinctIds).toEqual(["d1"]);
      expect(await s.rebuildRollups!(p)).toEqual({ rows: 1, fixed: 1 });
      expect(await s.rebuildRollups!(p)).toEqual({ rows: 1, fixed: 0 });
    });
  });

  afterAll(async () => {
    if (!mongo) return;
    await mongo.db(dbName).dropDatabase();
    await mongo.close();
  });
});

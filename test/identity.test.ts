import { describe, expect, test } from "vitest";
import {
  createIdentity,
  traitPatch,
  type IdentityInput,
  type MergeEvent,
} from "../src/identity.ts";
import { createMemoryEventStore } from "../src/store/memory.ts";
import type { EventStore } from "../src/store/contract.ts";

const P = "p";

function setup(options: { denyMerges?: boolean } = {}) {
  const store = createMemoryEventStore();
  const log: {
    kind: string;
    event: MergeEvent | (Omit<MergeEvent, "reason"> & { reason: string });
  }[] = [];
  const identity = createIdentity(store, {
    beforeMerge(event) {
      log.push({ kind: "before", event });
      if (options.denyMerges) throw new Error("no");
    },
    afterMerge(event) {
      log.push({ kind: "after", event });
    },
    mergeRefused(event) {
      log.push({ kind: "refused", event });
    },
  });
  let t = 1_000;
  const apply = (input: Partial<IdentityInput>) =>
    identity.apply({
      project: P,
      type: "track",
      distinctId: (input.userId ?? input.anonymousId)!,
      userId: null,
      anonymousId: null,
      previousId: null,
      groupId: null,
      contextGroupId: null,
      timestamp: (t += 1000),
      traits: null,
      context: {},
      ...input,
    });
  const resolve = async (...ids: string[]) => {
    const m = await store.resolve(P, ids);
    return ids.map((d) => m.get(d));
  };
  return { store, identity, log, apply, resolve };
}

describe("identity: merge table", () => {
  test("one id: first sight creates a person, then reuses it", async () => {
    const { apply, store } = setup();
    const a = await apply({ anonymousId: "a1" });
    const b = await apply({ anonymousId: "a1" });
    expect(b.personId).toBe(a.personId);
    const person = await store.getPerson(P, a.personId);
    expect(person).toMatchObject({ identified: false, firstSeen: 2000, lastSeen: 3000 });
  });

  test("userId only: identified", async () => {
    const { apply, store } = setup();
    const { personId } = await apply({ userId: "u1" });
    expect((await store.getPerson(P, personId))?.identified).toBe(true);
  });

  test("A + U, neither known: one person for both", async () => {
    const { apply, resolve, store } = setup();
    const { personId } = await apply({ type: "identify", anonymousId: "a1", userId: "u1" });
    expect(await resolve("a1", "u1")).toEqual([personId, personId]);
    expect((await store.getPerson(P, personId))?.identified).toBe(true);
  });

  test("only U known: A links to U's person", async () => {
    const { apply, resolve } = setup();
    const u = await apply({ userId: "u1" });
    const r = await apply({ type: "identify", anonymousId: "a1", userId: "u1" });
    expect(r.personId).toBe(u.personId);
    expect(await resolve("a1")).toEqual([u.personId]);
  });

  test("only A known (anonymous): U links to A's person, now identified", async () => {
    const { apply, resolve, store } = setup();
    const a = await apply({ anonymousId: "a1" });
    const r = await apply({ type: "identify", anonymousId: "a1", userId: "u1" });
    expect(r.personId).toBe(a.personId);
    expect(await resolve("u1")).toEqual([a.personId]);
    const person = await store.getPerson(P, a.personId);
    expect(person?.identified).toBe(true);
    expect(person?.distinctIds).toEqual(["a1", "u1"]);
  });

  test("only A known but already identified (shared device): U gets its own person", async () => {
    const { apply, resolve, log } = setup();
    const first = await apply({ type: "identify", anonymousId: "a1", userId: "u1" });
    const second = await apply({ type: "identify", anonymousId: "a1", userId: "u2" });
    expect(second.personId).not.toBe(first.personId);
    expect(await resolve("a1", "u1", "u2")).toEqual([
      first.personId,
      first.personId,
      second.personId,
    ]);
    expect(log).toEqual([]);
  });

  test("both known, same person: nothing", async () => {
    const { apply, log } = setup();
    const a = await apply({ type: "identify", anonymousId: "a1", userId: "u1" });
    const b = await apply({ anonymousId: "a1", userId: "u1" });
    expect(b.personId).toBe(a.personId);
    expect(log).toEqual([]);
  });

  test("both known, A anonymous: A's person merges into U's", async () => {
    const { apply, resolve, store, log } = setup();
    const u = await apply({ userId: "u1" }); // t=2000
    const a = await apply({ anonymousId: "a1" }); // t=3000
    await store.updatePerson(P, a.personId, { set: { plan: "free", src: "ad" } });
    await store.updatePerson(P, u.personId, { set: { plan: "pro" } });
    const r = await apply({ type: "identify", anonymousId: "a1", userId: "u1" });
    expect(r.personId).toBe(u.personId);
    expect(await resolve("a1", "u1")).toEqual([u.personId, u.personId]);
    expect(await store.getPerson(P, a.personId)).toBeNull();
    const merged = await store.getPerson(P, u.personId);
    expect(merged?.traits).toEqual({ plan: "pro", src: "ad" });
    expect(merged?.firstSeen).toBe(2000);
    expect(log.map((l) => l.kind)).toEqual(["before", "after"]);
    expect(log[1]!.event).toEqual({
      project: P,
      from: a.personId,
      into: u.personId,
      reason: "identify",
      distinctIds: ["a1", "u1"],
    });
  });

  test("both known, both identified: refused, nothing changes", async () => {
    const { apply, resolve, log } = setup();
    const one = await apply({ type: "identify", anonymousId: "a1", userId: "u1" });
    const two = await apply({ userId: "u2" });
    const r = await apply({ type: "identify", anonymousId: "a1", userId: "u2" });
    expect(r.personId).toBe(two.personId);
    expect(await resolve("a1", "u1", "u2")).toEqual([one.personId, one.personId, two.personId]);
    expect(log).toEqual([
      {
        kind: "refused",
        event: {
          project: P,
          from: one.personId,
          into: two.personId,
          reason: "identified",
          distinctIds: ["a1", "u2"],
        },
      },
    ]);
  });

  test("a denied merge is skipped and reported as refused", async () => {
    const { apply, resolve, log } = setup({ denyMerges: true });
    const u = await apply({ userId: "u1" });
    const a = await apply({ anonymousId: "a1" });
    await apply({ type: "identify", anonymousId: "a1", userId: "u1" });
    expect(await resolve("a1", "u1")).toEqual([a.personId, u.personId]);
    expect(log.map((l) => [l.kind, l.event.reason])).toEqual([
      ["before", "identify"],
      ["refused", "denied"],
    ]);
  });

  test("userId equal to anonymousId is one id", async () => {
    const { apply, resolve } = setup();
    const r = await apply({ anonymousId: "x", userId: "x" });
    expect(await resolve("x")).toEqual([r.personId]);
  });
});

describe("identity: alias", () => {
  const alias = (previousId: string, userId: string) => ({
    type: "alias" as const,
    previousId,
    userId,
    distinctId: userId,
  });

  test("neither known: one person", async () => {
    const { apply, resolve } = setup();
    const r = await apply(alias("old", "new"));
    expect(await resolve("old", "new")).toEqual([r.personId, r.personId]);
  });

  test("one side known: the other links to it", async () => {
    const { apply, resolve } = setup();
    const old = await apply({ userId: "old" });
    const r = await apply(alias("old", "new"));
    expect(r.personId).toBe(old.personId);
    expect(await resolve("new")).toEqual([old.personId]);
    const n = await apply({ userId: "n2" });
    const r2 = await apply(alias("o2", "n2"));
    expect(r2.personId).toBe(n.personId);
  });

  test("both known and identified: alias merges anyway (explicit)", async () => {
    const { apply, resolve, log, store } = setup();
    const old = await apply({ userId: "old" });
    const next = await apply({ userId: "new" });
    const r = await apply(alias("old", "new"));
    expect(r.personId).toBe(next.personId);
    expect(await resolve("old", "new")).toEqual([next.personId, next.personId]);
    expect(await store.getPerson(P, old.personId)).toBeNull();
    expect(log.map((l) => [l.kind, l.event.reason])).toEqual([
      ["before", "alias"],
      ["after", "alias"],
    ]);
  });

  test("same person or same id: nothing", async () => {
    const { apply, log } = setup();
    await apply(alias("old", "new"));
    await apply(alias("old", "new"));
    await apply(alias("x", "x"));
    expect(log).toEqual([]);
  });
});

describe("identity: traits, seen, groups", () => {
  test("traitPatch: context.traits, identify traits win, $set and $set_once", () => {
    expect(
      traitPatch({
        type: "identify",
        traits: { name: "Ana", $set: { plan: "pro" }, $set_once: { first: "x" } },
        context: { traits: { name: "ctx", locale: "en", $set_once: { ref: "ad" } } },
      }),
    ).toEqual({
      set: { name: "Ana", locale: "en", plan: "pro" },
      setOnce: { ref: "ad", first: "x" },
    });
    // Track traits are not person traits; context.traits are.
    expect(traitPatch({ type: "track", traits: { a: 1 }, context: {} })).toEqual({});
    expect(
      traitPatch({ type: "group", traits: { name: "Acme" }, context: { traits: { b: 2 } } }),
    ).toEqual({ set: { b: 2 } });
    expect(
      traitPatch({ type: "identify", traits: { $set: 1, $set_once: [] }, context: { traits: [] } }),
    ).toEqual({});
  });

  test("identify sets traits, $set_once fills only absent keys, seen widens", async () => {
    const { apply, store } = setup();
    const { personId } = await apply({
      type: "identify",
      userId: "u1",
      traits: { email: "a@x.io", $set_once: { source: "ad" } },
      timestamp: 50_000,
    });
    await apply({
      type: "identify",
      userId: "u1",
      traits: { email: "b@x.io", $set_once: { source: "seo" } },
      timestamp: 10_000,
    });
    const person = await store.getPerson(P, personId);
    expect(person?.traits).toEqual({ email: "b@x.io", source: "ad" });
    expect([person?.firstSeen, person?.lastSeen]).toEqual([10_000, 50_000]);
  });

  test("group: upsert + membership; event groupId derivation", async () => {
    const { apply, store } = setup();
    const g = await apply({
      type: "group",
      userId: "u1",
      groupId: "acme",
      traits: { name: "Acme" },
      timestamp: 5_000,
    });
    expect(g.groupId).toBe("acme");
    expect(await store.getGroup(P, "acme")).toMatchObject({
      traits: { name: "Acme" },
      memberCount: 1,
    });
    // A later event without context.groupId gets the person's current account.
    expect((await apply({ userId: "u1", timestamp: 9_000 })).groupId).toBe("acme");
    expect((await store.getGroup(P, "acme"))?.lastSeen).toBe(9_000);
    // context.groupId wins.
    expect((await apply({ userId: "u1", contextGroupId: "other" })).groupId).toBe("other");
    expect(await store.getGroup(P, "other")).not.toBeNull();
    // A person without accounts: null.
    expect((await apply({ anonymousId: "z" })).groupId).toBeNull();
    // Joining a second account moves "current" to the most recent one.
    await apply({ type: "group", userId: "u1", groupId: "beta", timestamp: 20_000 });
    expect((await apply({ userId: "u1", timestamp: 21_000 })).groupId).toBe("beta");
  });

  test("serialize runs one task at a time per project, and survives errors", async () => {
    const { identity } = setup();
    const order: string[] = [];
    const slow = (name: string, ms: number) => async () => {
      order.push(`start ${name}`);
      await new Promise((r) => setTimeout(r, ms));
      order.push(`end ${name}`);
      return name;
    };
    const failing = identity.serialize("p", async () => {
      throw new Error("x");
    });
    const results = await Promise.all([
      identity.serialize("p", slow("a", 20)),
      identity.serialize("p", slow("b", 1)),
      identity.serialize("q", slow("c", 1)),
      failing.catch((e: Error) => e.message),
    ]);
    expect(results).toEqual(["a", "b", "c", "x"]);
    expect(order.indexOf("end a")).toBeLessThan(order.indexOf("start b"));
    expect(order.indexOf("start c")).toBeLessThan(order.indexOf("end a"));
  });
});

describe("identity: store project locks (ADR 0015)", () => {
  /** The memory store with a recording `withProjectLock` (the view is a marked wrapper). */
  function lockingStore() {
    const base = createMemoryEventStore();
    const calls: string[] = [];
    const store: EventStore = {
      ...base,
      capabilities: { ...base.capabilities, identityLocks: true },
      async withProjectLock(project, fn) {
        calls.push(`lock ${project}`);
        try {
          return await fn({
            ...base,
            mergePersons: async (...a) => {
              calls.push("view.mergePersons");
              return base.mergePersons(...a);
            },
          });
        } finally {
          calls.push(`unlock ${project}`);
        }
      },
    };
    return { store, calls };
  }
  const input = (over: Partial<IdentityInput>): IdentityInput => ({
    project: P,
    type: "identify",
    distinctId: "u",
    userId: null,
    anonymousId: null,
    previousId: null,
    groupId: null,
    contextGroupId: null,
    timestamp: 1000,
    traits: null,
    context: {},
    ...over,
  });

  test("serialize runs inside the store's lock, on its view; after-hooks wait for the commit", async () => {
    const { store, calls } = lockingStore();
    const identity = createIdentity(store, {
      afterMerge: () => void calls.push("afterMerge"),
    });
    await identity.serialize(P, (scope) =>
      scope.apply(input({ anonymousId: "a", type: "track", distinctId: "a" })),
    );
    await identity.serialize(P, (scope) => scope.apply(input({ userId: "u" })));
    await identity.serialize(P, async (scope) => {
      await scope.apply(input({ userId: "u", anonymousId: "a" }));
      calls.push("inside");
    });
    expect(calls.slice(-5)).toEqual([
      `lock ${P}`,
      "view.mergePersons",
      "inside",
      `unlock ${P}`,
      "afterMerge",
    ]);
  });

  test("a failed (rolled-back) scope drops its after-hooks", async () => {
    const { store, calls } = lockingStore();
    const identity = createIdentity(store, { afterMerge: () => void calls.push("afterMerge") });
    await identity.serialize(P, (s) =>
      s.apply(input({ anonymousId: "a", type: "track", distinctId: "a" })),
    );
    await identity.serialize(P, (s) => s.apply(input({ userId: "u" })));
    await expect(
      identity.serialize(P, async (s) => {
        await s.apply(input({ userId: "u", anonymousId: "a" }));
        throw new Error("insert failed");
      }),
    ).rejects.toThrow("insert failed");
    expect(calls).toContain("view.mergePersons");
    expect(calls).not.toContain("afterMerge");
  });

  test("without identityLocks the lock is never taken", async () => {
    const { store, calls } = lockingStore();
    const identity = createIdentity(
      { ...store, capabilities: { ...store.capabilities, identityLocks: false } },
      {},
    );
    await identity.serialize(P, (s) => s.apply(input({ userId: "u" })));
    expect(calls).toEqual([]);
  });
});

describe("identity: before-merge hooks and the project lock (I5, M9)", () => {
  class Deadlock extends Error {}

  /**
   * A memory store with a project lock. `victims`: how many `mergePersons` calls fail as deadlock
   * victims (before writing, so a retry starts from the same state, as after a rollback); the lock
   * retries the whole function then, like `mysqlExecutor`.
   */
  function lockedStore(victims = 0) {
    const store = createMemoryEventStore();
    let held = false;
    let left = victims;
    const view: EventStore = Object.assign(Object.create(store) as EventStore, {
      async mergePersons(project: string, from: string, into: string) {
        if (left > 0) {
          left--;
          throw new Deadlock("deadlock victim");
        }
        return store.mergePersons(project, from, into);
      },
    });
    const locked: EventStore = Object.assign(Object.create(store) as EventStore, {
      capabilities: { ...store.capabilities, identityLocks: true },
      async withProjectLock<T>(_project: string, fn: (view: EventStore) => Promise<T>) {
        for (;;) {
          held = true;
          try {
            return await fn(view);
          } catch (error) {
            if (!(error instanceof Deadlock)) throw error;
          } finally {
            held = false;
          }
        }
      },
    });
    return { store: locked, isHeld: () => held };
  }

  const input = (over: Partial<IdentityInput>): IdentityInput => ({
    project: P,
    type: "identify",
    distinctId: (over.userId ?? over.anonymousId)!,
    userId: null,
    anonymousId: null,
    previousId: null,
    groupId: null,
    contextGroupId: null,
    timestamp: 1000,
    traits: null,
    context: {},
    ...over,
  });

  async function anonymousThenUser(identity: ReturnType<typeof createIdentity>) {
    await identity.serialize(P, (s) => s.apply(input({ type: "track", anonymousId: "a1" })));
    await identity.serialize(P, (s) => s.apply(input({ userId: "u1" })));
    await identity.serialize(P, (s) => s.apply(input({ userId: "u1", anonymousId: "a1" })));
  }

  test("beforeMerge runs outside the store lock, once, and the merge still happens", async () => {
    const locked = lockedStore();
    const heldDuringHook: boolean[] = [];
    const identity = createIdentity(locked.store, {
      beforeMerge: () => void heldDuringHook.push(locked.isHeld()),
    });
    await anonymousThenUser(identity);
    expect(heldDuringHook).toEqual([false]);
    const ids = await locked.store.resolve(P, ["a1", "u1"]);
    expect(ids.get("a1")).toBe(ids.get("u1"));
  });

  test("a retried transaction (deadlock victim) doesn't run beforeMerge again (M9)", async () => {
    const locked = lockedStore(2);
    const log: string[] = [];
    const identity = createIdentity(locked.store, {
      beforeMerge: () => void log.push("before"),
      afterMerge: () => void log.push("after"),
    });
    await anonymousThenUser(identity);
    expect(log).toEqual(["before", "after"]);
    const ids = await locked.store.resolve(P, ["a1", "u1"]);
    expect(ids.get("a1")).toBe(ids.get("u1"));
  });

  test("a denial skips the merge and is reported once, after the commit", async () => {
    const locked = lockedStore();
    const log: string[] = [];
    const identity = createIdentity(locked.store, {
      beforeMerge: () => {
        log.push(`before held=${locked.isHeld()}`);
        throw new Error("no");
      },
      mergeRefused: (e) => void log.push(`refused ${e.reason} held=${locked.isHeld()}`),
    });
    await anonymousThenUser(identity);
    expect(log).toEqual(["before held=false", "refused denied held=false"]);
    const ids = await locked.store.resolve(P, ["a1", "u1"]);
    expect(ids.get("a1")).not.toBe(ids.get("u1"));
  });
});

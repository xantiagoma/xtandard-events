/**
 * Test helper: a `before("person.merge")` hook that writes through the engine to **another**
 * project (an audit trail). On a store whose project lock is one connection's transaction (SQLite,
 * PGlite, a single MySQL connection) the hook used to wait forever for the lock its own caller
 * held. Shared by the store test files (vitest and bun:test).
 *
 * @module
 */

import { createEvents } from "../src/engine.ts";
import type { BeforeEvent } from "../src/hooks/contract.ts";
import { createMemoryStorage } from "../src/storage/memory.ts";
import type { EventStore } from "../src/store/contract.ts";

/** What {@link mergeHookWritingElsewhere} observed. */
export interface MergeHookOutcome {
  /** Whether the merging `identify` finished before `timeoutMs`. */
  finished: boolean;
  /** How many times the hook ran for a merge. */
  hookCalls: number;
  /** Whether `anon` and `user` resolve to one person afterwards. */
  merged: boolean;
  /** The events in the audit project. */
  audit: string[];
}

/**
 * Track an anonymous visit, identify the user, then identify with both ids (a merge) while a
 * `before("person.merge")` hook tracks into another project. `deny: true` makes the hook throw
 * after writing (the merge is refused). Projects get a `tag` suffix so a shared store stays clean.
 */
export async function mergeHookWritingElsewhere(
  store: EventStore,
  options: { tag: string; deny?: boolean; timeoutMs?: number },
): Promise<MergeHookOutcome> {
  const app = `app_${options.tag}`;
  const audit = `audit_${options.tag}`;
  let hookCalls = 0;
  const events = createEvents({
    store,
    storage: createMemoryStorage(),
    projects: [{ id: app }, { id: audit }],
    hooks: {
      async before(e: BeforeEvent) {
        if (e.type !== "person.merge") return;
        hookCalls++;
        await events.track({ project: audit, userId: "system", event: "Merge Requested" });
        if (options.deny) throw new Error("denied by policy");
      },
    },
  });
  await events.track({ project: app, anonymousId: "anon1", event: "Viewed" });
  await events.identify({ project: app, userId: "u1" });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finished = await Promise.race([
    events.identify({ project: app, userId: "u1", anonymousId: "anon1" }).then(() => true),
    new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), options.timeoutMs ?? 3000);
    }),
  ]);
  clearTimeout(timer);
  if (!finished) return { finished, hookCalls, merged: false, audit: [] };
  const ids = await store.resolve(app, ["anon1", "u1"]);
  const page = await store.events({ project: audit });
  return {
    finished,
    hookCalls,
    merged: ids.get("anon1") !== undefined && ids.get("anon1") === ids.get("u1"),
    audit: page.items.map((e) => e.event),
  };
}

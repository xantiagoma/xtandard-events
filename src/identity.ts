/**
 * Identity rules (ADR 0004) on the store's primitives. The engine owns *who merges into whom*; the
 * store owns the mechanics (`ensurePerson`, `linkIdentity`, `mergePersons`, …).
 *
 * Per event (bots excluded):
 *
 * | ids on the message                 | rule                                                                    |
 * | ---------------------------------- | ----------------------------------------------------------------------- |
 * | one id D                           | `ensurePerson(D)`                                                       |
 * | `anonymousId` A + `userId` U, none known | one person for both (created from U, A linked)                    |
 * | only U known                       | link A → U's person                                                     |
 * | only A known                       | link U → A's person (identified from now on) — unless A's person is already identified (another user on a shared device): then U gets its own person and A stays put |
 * | both known, same person            | nothing                                                                 |
 * | both known, A's person anonymous   | merge A's person into U's (`person.merge`, reason `identify`)            |
 * | both known, both identified        | nothing; `person.merge_refused` (reason `identified`)                    |
 * | `alias(previousId P, userId U)`    | like the rows above, but two known persons always merge (P's into U's)   |
 *
 * Then, on the person: `seenAt` widened to the event time (retention cohorts read `firstSeen`),
 * `identified` set when the message has a `userId`, traits applied — `identify` traits and
 * `context.traits` are `$set` (identify wins), `traits.$set` too, `traits.$set_once` only fills
 * absent keys. `group` upserts the account (traits `$set`) and adds the person as a member.
 *
 * The event's `groupId` is `context.groupId`, else the `group` call's id, else the person's most
 * recent account (denormalized on the row). Activity events widen that account's seen range.
 *
 * Steps are serialized per project with a small async mutex (in-process) and, when the store has
 * `identityLocks`, inside its cross-process project lock (ADR 0015).
 *
 * **`beforeMerge` never runs under the store lock.** On SQLite, PGlite or a single MySQL
 * connection the lock is the connection's one transaction, so a hook that writes anything (even to
 * another project) would wait forever for its own caller. When a locked scope reaches a merge the
 * hook hasn't decided yet, it commits the identity steps done so far (no events: the insert comes
 * last, and identity steps are idempotent), asks the hook outside the lock — with persons that
 * exist — and runs the scope again with the decision cached. A store retrying a transaction (a
 * deadlock victim) reuses the decisions, so the hook runs once per merge. After-the-fact hooks of
 * the committed rounds fire once.
 *
 * @module
 */

import { ACTIVITY_TYPES, type EventType, type JsonObject } from "./schema.ts";
import type { EventStore, PersonPatch } from "./store/contract.ts";
import type { MergeReason } from "./hooks/contract.ts";

/** The identity-relevant fields of one normalized message. */
export interface IdentityInput {
  project: string;
  type: EventType;
  distinctId: string;
  userId: string | null;
  anonymousId: string | null;
  /** `alias` only. */
  previousId: string | null;
  /** `group` only: the call's group id. */
  groupId: string | null;
  /** `context.groupId`. */
  contextGroupId: string | null;
  timestamp: number;
  /** `identify` / `group` traits. */
  traits: JsonObject | null;
  context: JsonObject;
}

/** What identity resolution decided for one event. */
export interface IdentityOutcome {
  /** The person the event's distinct id maps to now. */
  personId: string;
  /** The account the event belongs to (ADR 0004 §4), or `null`. */
  groupId: string | null;
}

/** A merge about to happen / that happened / that was refused. */
export interface MergeEvent {
  project: string;
  from: string;
  into: string;
  reason: MergeReason;
  distinctIds: readonly string[];
}

/** The engine's hook seam for merges. */
export interface IdentityHooks {
  /** Runs before a merge; throwing skips it (reported as refused, reason `"denied"`). */
  beforeMerge?(event: MergeEvent): Promise<void> | void;
  afterMerge?(event: MergeEvent): Promise<void> | void;
  mergeRefused?(
    event: Omit<MergeEvent, "reason"> & { reason: "identified" | "denied" },
  ): Promise<void> | void;
}

/** One exclusive identity scope of a project (see {@link Identity.serialize}). */
export interface IdentityScope {
  /** The store to use inside the scope: bound to the project lock's transaction when held. */
  readonly store: EventStore;
  /** Apply the rules for one event on {@link IdentityScope.store}. */
  apply(input: IdentityInput): Promise<IdentityOutcome>;
}

/** The identity resolver. */
export interface Identity {
  /** Apply the rules for one event on the outer store, unlocked: prefer {@link Identity.serialize}. */
  apply(input: IdentityInput): Promise<IdentityOutcome>;
  /**
   * Run `fn` exclusively for `project`: an in-process mutex (the fast path), then, when the store
   * has `identityLocks`, its cross-process project lock (one transaction, ADR 0015). `fn` gets the
   * scope to work in. In a locked scope, `afterMerge` / `mergeRefused` run after the commit (and
   * not at all when it rolls back), and `beforeMerge` runs outside the lock: `fn` may then run
   * more than once (its identity steps are committed before each decision, its last run commits
   * the rest), so it must be idempotent — write results, don't accumulate them.
   */
  serialize<T>(project: string, fn: (scope: IdentityScope) => Promise<T>): Promise<T>;
}

const isObject = (v: unknown): v is JsonObject =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The person trait patch of a message (`$set` / `$set_once`), or `{}`. */
export function traitPatch(input: Pick<IdentityInput, "type" | "traits" | "context">): {
  set?: JsonObject;
  setOnce?: JsonObject;
} {
  const fromContext = isObject(input.context.traits) ? input.context.traits : {};
  const fromCall = input.type === "identify" && input.traits ? input.traits : {};
  const set: JsonObject = {};
  const setOnce: JsonObject = {};
  for (const source of [fromContext, fromCall]) {
    for (const [key, value] of Object.entries(source)) {
      if (key === "$set_once") {
        if (isObject(value)) Object.assign(setOnce, value);
      } else if (key === "$set") {
        if (isObject(value)) Object.assign(set, value);
      } else {
        set[key] = value;
      }
    }
  }
  const out: { set?: JsonObject; setOnce?: JsonObject } = {};
  if (Object.keys(set).length) out.set = set;
  if (Object.keys(setOnce).length) out.setOnce = setOnce;
  return out;
}

/**
 * Runs an after-the-fact hook now, or queues it until the lock's transaction commits. `key`
 * identifies the notification, so a re-run of a committed round doesn't repeat it.
 */
type Notify = (key: string, fn: () => unknown) => Promise<void> | void;

/** Whether a merge may happen (`beforeMerge` didn't throw). */
type Decide = (event: MergeEvent) => Promise<boolean> | boolean;

/** Thrown inside a locked scope at a merge `beforeMerge` hasn't decided yet. */
class UndecidedMerge extends Error {
  constructor(readonly event: MergeEvent) {
    super("identity: a merge waits for before(person.merge)");
    this.name = "UndecidedMerge";
  }
}

const mergeKey = (e: MergeEvent): string =>
  JSON.stringify([e.project, e.from, e.into, e.reason, e.distinctIds]);

/** Rounds (merge decisions) one locked scope may take before giving up. */
const MAX_DECISION_ROUNDS = 1000;

/** Build the identity resolver over a store. */
export function createIdentity(outer: EventStore, hooks: IdentityHooks = {}): Identity {
  const locks = new Map<string, Promise<unknown>>();
  const inline: Notify = async (_key, fn) => {
    await fn();
  };
  /** Ask `beforeMerge`: a throw denies. */
  const ask: Decide = async (event) => {
    try {
      await hooks.beforeMerge?.(event);
      return true;
    } catch {
      return false;
    }
  };

  /**
   * The rules on `store`; `notify` runs (or defers) the after-the-fact hooks, `decide` answers
   * whether a merge may happen.
   */
  function scope(store: EventStore, notify: Notify, decide: Decide): IdentityScope {
    async function merge(event: MergeEvent): Promise<boolean> {
      if (!(await decide(event))) {
        await notify(`refused:denied:${mergeKey(event)}`, () =>
          hooks.mergeRefused?.({ ...event, reason: "denied" }),
        );
        return false;
      }
      await store.mergePersons(event.project, event.from, event.into);
      await notify(`merged:${mergeKey(event)}`, () => hooks.afterMerge?.(event));
      return true;
    }

    /**
     * Tie `other` (anonymousId / previousId) to `userId`. `explicit` (alias) merges two known
     * persons even when both are identified.
     */
    async function tie(
      project: string,
      other: string,
      userId: string,
      at: number,
      explicit: boolean,
    ): Promise<string> {
      const known = await store.resolve(project, [other, userId]);
      const pOther = known.get(other);
      const pUser = known.get(userId);
      if (!pOther && !pUser) {
        const { personId } = await store.ensurePerson(project, userId, at);
        await store.linkIdentity(project, other, personId);
        return personId;
      }
      if (pUser && !pOther) {
        await store.linkIdentity(project, other, pUser);
        return pUser;
      }
      if (pOther && !pUser) {
        if (!explicit) {
          const person = await store.getPerson(project, pOther);
          if (person?.identified) {
            // A shared device: `other` already belongs to another user. U gets its own person.
            return (await store.ensurePerson(project, userId, at)).personId;
          }
        }
        await store.linkIdentity(project, userId, pOther);
        return pOther;
      }
      if (pOther === pUser) return pUser!;
      const distinctIds = [other, userId];
      if (!explicit) {
        const person = await store.getPerson(project, pOther!);
        if (person?.identified) {
          const refused = {
            project,
            from: pOther!,
            into: pUser!,
            reason: "identified" as const,
            distinctIds,
          };
          await notify(`refused:identified:${JSON.stringify(refused)}`, () =>
            hooks.mergeRefused?.(refused),
          );
          return pUser!;
        }
      }
      await merge({
        project,
        from: pOther!,
        into: pUser!,
        reason: explicit ? "alias" : "identify",
        distinctIds,
      });
      return pUser!;
    }

    return {
      store,
      async apply(input) {
        const { project, timestamp: at } = input;
        let personId: string;
        if (input.type === "alias" && input.previousId && input.userId) {
          personId =
            input.previousId === input.userId
              ? (await store.ensurePerson(project, input.userId, at)).personId
              : await tie(project, input.previousId, input.userId, at, true);
        } else if (input.userId && input.anonymousId && input.userId !== input.anonymousId) {
          personId = await tie(project, input.anonymousId, input.userId, at, false);
        } else {
          personId = (await store.ensurePerson(project, input.distinctId, at)).personId;
        }

        const patch: PersonPatch = { seenAt: at, ...traitPatch(input) };
        if (input.userId) patch.identified = true;
        await store.updatePerson(project, personId, patch);

        if (input.type === "group" && input.groupId) {
          await store.upsertGroup(project, input.groupId, {
            seenAt: at,
            ...(input.traits && Object.keys(input.traits).length ? { set: input.traits } : {}),
          });
          await store.addGroupMember(project, input.groupId, personId, at);
        }

        const groupId =
          input.contextGroupId ??
          (input.type === "group" ? input.groupId : await store.currentGroup(project, personId));
        if (groupId && ACTIVITY_TYPES.includes(input.type)) {
          await store.upsertGroup(project, groupId, { seenAt: at });
        }
        return { personId, groupId };
      },
    };
  }

  /** `fn` alone for `project` in this process (FIFO). */
  async function mutex<T>(project: string, fn: () => Promise<T>): Promise<T> {
    const previous = locks.get(project) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const tail = run.catch(() => undefined);
    locks.set(project, tail);
    try {
      return await run;
    } finally {
      if (locks.get(project) === tail) locks.delete(project);
    }
  }

  const unlocked = scope(outer, inline, hooks.beforeMerge ? ask : () => true);

  /** `fn` in the store's project lock, with `beforeMerge` asked outside it (see the module doc). */
  async function locked<T>(
    lock: NonNullable<EventStore["withProjectLock"]>,
    project: string,
    fn: (scope: IdentityScope) => Promise<T>,
  ): Promise<T> {
    const decisions = new Map<string, boolean>();
    const decide: Decide = (event) => {
      if (!hooks.beforeMerge) return true;
      const decided = decisions.get(mergeKey(event));
      if (decided === undefined) throw new UndecidedMerge(event);
      return decided;
    };
    /** Notifications already fired, per key (a re-run repeats the committed rounds' steps). */
    const fired = new Map<string, number>();
    for (let round = 0; ; round++) {
      let pending: [string, () => unknown][] = [];
      const outcome = await lock(project, async (view) => {
        // A store may retry the transaction (deadlock victim): hooks of a rolled-back try drop.
        pending = [];
        try {
          const value = await fn(scope(view, (key, f) => void pending.push([key, f]), decide));
          return { done: true as const, value };
        } catch (error) {
          // Commit what ran so far (identity steps, no events) and ask outside the lock.
          if (error instanceof UndecidedMerge) return { done: false as const, event: error.event };
          throw error;
        }
      });
      const seen = new Map<string, number>();
      for (const [key, f] of pending) {
        const n = (seen.get(key) ?? 0) + 1;
        seen.set(key, n);
        if (n > (fired.get(key) ?? 0)) {
          fired.set(key, n);
          await f();
        }
      }
      if (outcome.done) return outcome.value;
      if (round >= MAX_DECISION_ROUNDS) {
        throw new Error(
          `identity: more than ${MAX_DECISION_ROUNDS} before(person.merge) decisions in one scope`,
        );
      }
      decisions.set(mergeKey(outcome.event), await ask(outcome.event));
    }
  }

  return {
    apply: (input) => unlocked.apply(input),
    serialize(project, fn) {
      return mutex(project, async () => {
        const lock =
          outer.capabilities.identityLocks && outer.withProjectLock
            ? outer.withProjectLock.bind(outer)
            : null;
        return lock ? locked(lock, project, fn) : fn(unlocked);
      });
    },
  };
}

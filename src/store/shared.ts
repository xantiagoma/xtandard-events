/**
 * Small rules every bundled store shares (so the memory store and the SQL stores agree).
 *
 * @module
 */

import { createIdGenerator } from "@xtandard/kit/util";
import { SPECIAL_EVENTS, type EventType } from "../schema.ts";
import { DAY_MS } from "../reports/time.ts";
import { ANY_EVENT, type NormalizedTrends } from "../reports/validate.ts";

/** The ADR 0016 report flags every bundled store sets. */
export const REPORTS_0_2 = { unorderedFunnels: true, cohorts: true, paths: true } as const;

/** How many recent events `propertyKeys()` samples. */
export const PROPERTY_KEY_SAMPLE = 1000;

/** Event names that never reach the rollups (identify / group / alias bookkeeping). */
export const NON_ACTIVITY_EVENTS: readonly string[] = [
  SPECIAL_EVENTS.identify,
  SPECIAL_EVENTS.group,
  SPECIAL_EVENTS.alias,
];

/**
 * Whether the rollup fast path answers a trends query exactly: every series is a plain `total`
 * (no `where`) of `$any` or an activity event name, there is no breakdown, `from` / `to` fall
 * on UTC midnights and the buckets are UTC days / weeks (rollups are whole UTC days; ADR 0014).
 */
export function canUseRollups(q: NormalizedTrends): boolean {
  return (
    q.grid.utc &&
    q.breakdown === null &&
    q.cohort === null &&
    q.from % DAY_MS === 0 &&
    q.to % DAY_MS === 0 &&
    q.series.every(
      (s) =>
        s.math === "total" &&
        !s.filtered &&
        (s.event === ANY_EVENT || !NON_ACTIVITY_EVENTS.includes(s.event)),
    )
  );
}

const ids = createIdGenerator({ format: "ulid", prefixes: ["prs"] });

/** A new person id: `prs_` + a ULID (the kit's id generator; sorts by creation time). */
export const newPersonId = (): string => ids.newId("prs");

/**
 * How far back `eventNames()` scans the events table: the 90 days up to the project's latest
 * non-bot event (bookkeeping names, and every name when the store keeps no rollups).
 */
export const EVENT_NAME_WINDOW_MS = 90 * DAY_MS;

/** The call type of an activity event name as the rollups store it (`$page`, `$screen`, else track). */
export const activityTypeOf = (event: string): EventType =>
  event === SPECIAL_EVENTS.page ? "page" : event === SPECIAL_EVENTS.screen ? "screen" : "track";

/** One `(day, event)` rollup count. */
export interface RollupCount {
  day: number;
  event: string;
  count: number;
}

/** A rollup row `rebuildRollups()` must change: `count` is the recounted value (0 = remove). */
export interface RollupFix extends RollupCount {
  /** `count` minus the stored value. */
  delta: number;
}

/** The rows where the stored rollups (`current`) differ from a recount of the events (`fresh`). */
export function diffRollups(
  current: readonly RollupCount[],
  fresh: readonly RollupCount[],
): RollupFix[] {
  const key = (r: { day: number; event: string }) => `${r.day}\u0000${r.event}`;
  const stored = new Map<string, RollupCount>();
  for (const r of current) {
    const k = key(r);
    const prev = stored.get(k);
    stored.set(k, { day: r.day, event: r.event, count: (prev?.count ?? 0) + r.count });
  }
  const fixes: RollupFix[] = [];
  for (const r of fresh) {
    const k = key(r);
    const was = stored.get(k)?.count ?? 0;
    stored.delete(k);
    if (was !== r.count) fixes.push({ ...r, delta: r.count - was });
  }
  for (const r of stored.values()) {
    if (r.count !== 0) fixes.push({ day: r.day, event: r.event, count: 0, delta: -r.count });
  }
  return fixes;
}

/** `eventNames()` order: count desc, then event and type by code point. */
export function compareEventNames(
  a: { event: string; type: string; count: number },
  b: { event: string; type: string; count: number },
): number {
  const cmp = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);
  return b.count - a.count || cmp(a.event, b.event) || cmp(a.type, b.type);
}

/**
 * A per-key async mutex: calls with one key run one at a time, in call order (FIFO), in this
 * process. The ClickHouse-dialect stores serialize a project's read-then-write steps with it.
 */
export function keyedMutex(): <T>(key: string, fn: () => Promise<T>) => Promise<T> {
  const tails = new Map<string, Promise<unknown>>();
  return async function lock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = tails.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => undefined);
    tails.set(key, tail);
    try {
      return await run;
    } finally {
      if (tails.get(key) === tail) tails.delete(key);
    }
  };
}

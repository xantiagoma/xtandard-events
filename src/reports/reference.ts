/**
 * The reference reports (ADR 0003, 0005): pure functions over a plain list of events. **This
 * file is the specification**: the memory store calls it, and every SQL store must reproduce its
 * results (the conformance suite checks them against hand-computed fixtures).
 *
 * Common rules:
 *
 * - bot events (`bot: true`) never count;
 * - an event's **person** is `personOf(distinctId)`, or the distinct id itself when no identity
 *   maps it; its **account** is its `groupId` (events without one don't count for `unit: "group"`);
 * - an event **matches** a name when `event === name`; `"$any"` matches `track` / `page` /
 *   `screen` events;
 * - ties between strings sort by code unit (SQL stores use `COLLATE "C"` / `BINARY`).
 *
 * @module
 */

import { ACTIVITY_TYPES, type StoredEvent } from "../schema.ts";
import {
  NONE_VALUE,
  OTHER_VALUE,
  type FunnelLine,
  type FunnelResult,
  type FunnelStepResult,
  type Page,
  type RetentionResult,
  type TrendsLine,
  type TrendsResult,
  type Unit,
} from "../store/contract.ts";
import { compareKeyset, encodeCursor, type Keyset } from "./cursor.ts";
import { breakdownValue, filterPredicate, numericValue, type FieldRef } from "./fields.ts";
import type { NormalizedEventList, NormalizedExport } from "./list.ts";
import {
  ANY_EVENT,
  type NormalizedFunnel,
  type NormalizedRetention,
  type NormalizedSeries,
  type NormalizedTrends,
} from "./validate.ts";

/** What the reference reports read: one project's events and its identity tables. */
export interface ReportData {
  /** The project's events, in any order (bots included; reports skip them). */
  events: readonly StoredEvent[];
  /** The person a distinct id currently maps to (the `identities` table). */
  personOf(distinctId: string): string | undefined;
  /** The project's persons (retention's default cohort reads `firstSeen`). */
  persons: readonly { id: string; firstSeen: number }[];
}

/** Whether an event matches a step / series name (`"$any"`: any activity event). */
export const matchesEvent = (e: StoredEvent, name: string): boolean =>
  name === ANY_EVENT ? ACTIVITY_TYPES.includes(e.type) : e.event === name;

/** The person an event counts for. */
const personKey = (data: ReportData, e: StoredEvent): string =>
  data.personOf(e.distinctId) ?? e.distinctId;

/** The unit an event counts for, or `null` (an event without an account under `unit: "group"`). */
const unitKey = (data: ReportData, e: StoredEvent, unit: Unit): string | null =>
  unit === "group" ? e.groupId : personKey(data, e);

const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

// ─── Trends ─────────────────────────────────────────────────────────────────────────────────

interface Acc {
  count: number;
  sum: number;
  units: Set<string>;
}

const newAcc = (): Acc => ({ count: 0, sum: 0, units: new Set() });

function accumulate(acc: Acc, s: NormalizedSeries, e: StoredEvent, data: ReportData): void {
  if (s.math === "total") acc.count++;
  else if (s.math === "sum") acc.sum += numericValue(e, s.property as FieldRef) ?? 0;
  else {
    const u = unitKey(data, e, s.unit);
    if (u !== null) acc.units.add(u);
  }
}

const accValue = (acc: Acc, s: NormalizedSeries): number =>
  s.math === "total" ? acc.count : s.math === "sum" ? acc.sum : acc.units.size;

function trendsLine(
  q: NormalizedTrends,
  index: number,
  events: readonly StoredEvent[],
  data: ReportData,
  breakdown?: string,
): TrendsLine {
  const s = q.series[index]!;
  const { grid } = q;
  const accs = Array.from({ length: grid.count }, newAcc);
  const total = newAcc();
  for (const e of events) {
    accumulate(accs[grid.indexOf(e.timestamp)]!, s, e, data);
    accumulate(total, s, e, data);
  }
  return {
    series: index,
    label: s.label,
    ...(breakdown === undefined ? {} : { breakdown }),
    buckets: accs.map((acc, i) => ({ at: grid.labels[i]!, value: accValue(acc, s) })),
    total: accValue(total, s),
  };
}

/**
 * Trends: per series (per breakdown value) a contiguous, zero-filled bucket list over
 * `[from, to)` (local days / ISO weeks of `timeZone`; an event belongs to the bucket of the last
 * boundary `<=` its timestamp, see `zone.ts`) plus the range total (`uniques`: distinct over the range). With a breakdown, the
 * values are ranked by their line total (desc, then value asc); the first `limit` get a line
 * each and the rest are computed together as one `"$other"` line. Lines sort by series, then
 * total desc, then breakdown value asc.
 */
export function referenceTrends(q: NormalizedTrends, data: ReportData): TrendsResult {
  const lines: TrendsLine[] = [];
  q.series.forEach((s, index) => {
    const pass = filterPredicate(s.where);
    const events = data.events.filter(
      (e) =>
        !e.bot &&
        e.timestamp >= q.from &&
        e.timestamp < q.to &&
        matchesEvent(e, s.event) &&
        pass(e),
    );
    if (!q.breakdown) {
      lines.push(trendsLine(q, index, events, data));
      return;
    }
    const field = q.breakdown.field;
    const byValue = new Map<string, StoredEvent[]>();
    for (const e of events) {
      const v = breakdownValue(e, field);
      const list = byValue.get(v);
      if (list) list.push(e);
      else byValue.set(v, [e]);
    }
    const ranked = [...byValue.entries()]
      .map(([value, evs]) => trendsLine(q, index, evs, data, value))
      .sort(byTotalThenValue);
    const top = ranked.slice(0, q.breakdown.limit);
    const rest = ranked.slice(q.breakdown.limit);
    if (rest.length > 0) {
      const restValues = new Set(rest.map((l) => l.breakdown));
      const otherEvents = events.filter((e) => restValues.has(breakdownValue(e, field)));
      top.push(trendsLine(q, index, otherEvents, data, OTHER_VALUE));
    }
    lines.push(...top.sort(byTotalThenValue));
  });
  return { lines };
}

const byTotalThenValue = (a: TrendsLine, b: TrendsLine): number =>
  b.total - a.total || cmpStr(a.breakdown ?? "", b.breakdown ?? "");

// ─── Funnels ────────────────────────────────────────────────────────────────────────────────

/** One unit's chosen chain. */
interface Chain {
  /** Step timestamps reached, `times[0]` = the first step. */
  times: number[];
  /** The chosen first-step event. */
  first: StoredEvent;
}

const byTimeThenId = (a: StoredEvent, b: StoredEvent): number =>
  a.timestamp - b.timestamp || cmpStr(a.id, b.id);

/**
 * Each unit's best chain (see {@link referenceFunnel}). Exported for stores that compute chains
 * themselves and want to compare.
 */
export function funnelChains(q: NormalizedFunnel, data: ReportData): Map<string, Chain> {
  const preds = q.steps.map((s) => filterPredicate(s.where));
  const n = q.steps.length;
  // per unit, per step: matching events sorted by (timestamp, id)
  const perUnit = new Map<string, StoredEvent[][]>();
  for (const e of data.events) {
    if (e.bot) continue;
    for (let k = 0; k < n; k++) {
      if (!matchesEvent(e, q.steps[k]!.event) || !preds[k]!(e)) continue;
      const unit = unitKey(data, e, q.unit);
      if (unit === null) break;
      let lists = perUnit.get(unit);
      if (!lists) perUnit.set(unit, (lists = q.steps.map(() => [])));
      lists[k]!.push(e);
    }
  }
  const chains = new Map<string, Chain>();
  for (const [unit, lists] of perUnit) {
    for (const l of lists) l.sort(byTimeThenId);
    let best: Chain | null = null;
    for (const first of lists[0]!) {
      if (first.timestamp < q.from || first.timestamp >= q.to) continue;
      const times = [first.timestamp];
      const deadline = first.timestamp + q.windowMs;
      for (let k = 1; k < n; k++) {
        const prev = times[k - 1]!;
        const next = lists[k]!.find((e) => e.timestamp > prev && e.timestamp <= deadline);
        if (!next) break;
        times.push(next.timestamp);
      }
      // candidates come in (t1, id) order, so a strictly deeper chain is the only upgrade
      if (!best || times.length > best.times.length) best = { times, first };
    }
    if (best) chains.set(unit, best);
  }
  return chains;
}

function funnelLine(q: NormalizedFunnel, chains: readonly Chain[], breakdown?: string): FunnelLine {
  const n = q.steps.length;
  const counts = Array.from({ length: n }, () => 0);
  const sums = Array.from({ length: n }, () => 0);
  for (const c of chains) {
    for (let k = 0; k < c.times.length; k++) {
      counts[k]!++;
      if (k > 0) sums[k]! += c.times[k]! - c.times[k - 1]!;
    }
  }
  return {
    ...(breakdown === undefined ? {} : { breakdown }),
    steps: funnelSteps(q, counts, sums),
  };
}

/**
 * Step results from per-step unit counts and summed ms from the previous step (shared with the
 * SQL stores, so the arithmetic is identical).
 */
export function funnelSteps(
  q: Pick<NormalizedFunnel, "steps">,
  counts: readonly number[],
  sumsMs: readonly number[],
): FunnelStepResult[] {
  const first = counts[0] ?? 0;
  return q.steps.map((s, k) => {
    const count = counts[k] ?? 0;
    const prev = k === 0 ? count : (counts[k - 1] ?? 0);
    return {
      label: s.label,
      event: s.event,
      count,
      conversion: first === 0 ? 0 : count / first,
      stepConversion: k === 0 ? 1 : prev === 0 ? 0 : count / prev,
      avgSecondsFromPrevious: k === 0 || count === 0 ? null : (sumsMs[k] ?? 0) / count / 1000,
    };
  });
}

/**
 * Funnels. For each unit (resolved person, or account with `unit: "group"`) and each of its
 * first-step events with `t1` in `[from, to)`, the chain takes greedily, for every next step,
 * the earliest matching event with `t > t_prev` (strictly later) and `t <= t1 + windowMs`. The
 * unit's chain is the deepest one; ties pick the earliest `t1` (then the smallest event id).
 * Step k counts units whose chain reaches it; `avgSecondsFromPrevious` averages the chosen
 * chains' gaps. A breakdown reads the chosen first-step event; values rank by step-1 count
 * (desc, then value asc), the first `limit` get a line and the rest sum into `"$other"`.
 */
export function referenceFunnel(q: NormalizedFunnel, data: ReportData): FunnelResult {
  const chains = [...funnelChains(q, data).values()];
  const result: FunnelResult = { overall: funnelLine(q, chains) };
  if (!q.breakdown) return result;
  const field = q.breakdown.field;
  const groups = new Map<string, Chain[]>();
  for (const c of chains) {
    const v = breakdownValue(c.first, field);
    const list = groups.get(v);
    if (list) list.push(c);
    else groups.set(v, [c]);
  }
  const ranked = [...groups.entries()].sort(
    (a, b) => b[1].length - a[1].length || cmpStr(a[0], b[0]),
  );
  const lines = ranked.slice(0, q.breakdown.limit).map(([v, cs]) => funnelLine(q, cs, v));
  const rest = ranked.slice(q.breakdown.limit).flatMap(([, cs]) => cs);
  if (rest.length > 0) lines.push(funnelLine(q, rest, OTHER_VALUE));
  result.breakdown = lines.sort(byFirstCountThenValue);
  return result;
}

/** Breakdown line order: step-1 count desc, then value asc. */
export const byFirstCountThenValue = (a: FunnelLine, b: FunnelLine): number =>
  (b.steps[0]?.count ?? 0) - (a.steps[0]?.count ?? 0) ||
  cmpStr(a.breakdown ?? "", b.breakdown ?? "");

// ─── Retention ──────────────────────────────────────────────────────────────────────────────

/**
 * Retention. A person enters at its `firstSeen` (default) or at its first `startEvent`
 * (matching `where`, over all history); the cohort is the persons whose entry falls in
 * `[from, to)`, bucketed by `interval` in `timeZone`. Cell k counts cohort members with at least
 * one return event (`returnEvent`, default `"$any"`, matching `where`) at or after their entry
 * and in the k-th local day / week after the cohort's (k = 0 is the cohort period; in UTC that
 * is `[cohortStart + k·P, cohortStart + (k+1)·P)`, P = one interval).
 * Every cohort bucket of the range is listed, empty ones with size 0.
 */
export function referenceRetention(q: NormalizedRetention, data: ReportData): RetentionResult {
  const pass = filterPredicate(q.where);
  const entry = new Map<string, number>();
  if (q.startEvent === null) {
    for (const p of data.persons) entry.set(p.id, p.firstSeen);
  } else {
    for (const e of data.events) {
      if (e.bot || !matchesEvent(e, q.startEvent) || !pass(e)) continue;
      const u = personKey(data, e);
      const cur = entry.get(u);
      if (cur === undefined || e.timestamp < cur) entry.set(u, e.timestamp);
    }
  }
  for (const [u, t] of entry) if (t < q.from || t >= q.to) entry.delete(u);

  const { grid } = q;
  const sizes = Array.from({ length: grid.count }, () => 0);
  const cells = sizes.map(() => Array.from({ length: q.periods }, () => new Set<string>()));
  for (const t of entry.values()) sizes[grid.indexOf(t)]!++;
  for (const e of data.events) {
    if (e.bot || !matchesEvent(e, q.returnEvent) || !pass(e)) continue;
    const u = personKey(data, e);
    const t = entry.get(u);
    if (t === undefined || e.timestamp < t) continue;
    const j = grid.indexOf(e.timestamp);
    if (j < 0) continue; // after the last period of the last cohort
    const c = grid.indexOf(t);
    const k = j - c;
    if (k < q.periods) cells[c]![k]!.add(u);
  }
  return {
    interval: q.interval,
    periods: q.periods,
    cohorts: sizes.map((size, i) => ({
      at: grid.labels[i]!,
      size,
      counts: cells[i]!.map((s) => s.size),
    })),
  };
}

// ─── Event lists ────────────────────────────────────────────────────────────────────────────

/** Whether an event passes an event-list query's filters (not the cursor). */
export function eventListFilter(
  q: NormalizedEventList,
  data: Pick<ReportData, "personOf">,
): (e: StoredEvent) => boolean {
  const pass = filterPredicate(q.where);
  return (e) =>
    (q.includeBots || !e.bot) &&
    (q.personId === null || data.personOf(e.distinctId) === q.personId) &&
    (q.groupId === null || e.groupId === q.groupId) &&
    (q.distinctId === null || e.distinctId === q.distinctId) &&
    (q.events === null || q.events.includes(e.event)) &&
    (q.types === null || q.types.includes(e.type)) &&
    (q.from === null || e.timestamp >= q.from) &&
    (q.to === null || e.timestamp < q.to) &&
    pass(e);
}

const timeKey = (e: StoredEvent): Keyset => [e.timestamp, e.id];
const receivedKey = (e: StoredEvent): Keyset => [e.receivedAt, e.id];

/**
 * `events()`: newest first by `(timestamp, id)`, `limit` per page, `next` set when more rows
 * exist. Live mode (`after`): rows with `(receivedAt, id)` after the cursor, oldest first; `next`
 * is the newest row returned (or the given cursor when none), never `null`; `after: ""` returns
 * no rows and a cursor at the newest matching row.
 */
export function referenceEvents(
  q: NormalizedEventList,
  data: Pick<ReportData, "events" | "personOf">,
): Page<StoredEvent> {
  const pass = eventListFilter(q, data);
  const rows = data.events.filter(pass);
  if (q.after !== null) {
    rows.sort((a, b) => compareKeyset(receivedKey(a), receivedKey(b)));
    if (q.after === "now") {
      const last = rows.at(-1);
      return { items: [], next: encodeCursor(last ? receivedKey(last) : [0, ""]) };
    }
    const after = q.after;
    const items = rows.filter((e) => compareKeyset(receivedKey(e), after) > 0).slice(0, q.limit);
    const last = items.at(-1);
    return { items, next: encodeCursor(last ? receivedKey(last) : after) };
  }
  rows.sort((a, b) => compareKeyset(timeKey(b), timeKey(a)));
  const cursor = q.cursor;
  const after = cursor ? rows.filter((e) => compareKeyset(timeKey(e), cursor) < 0) : rows;
  const items = after.slice(0, q.limit);
  const last = items.at(-1);
  return {
    items,
    next: after.length > q.limit && last ? encodeCursor(timeKey(last)) : null,
  };
}

/** `exportEvents()`: every event (bots included) in range, oldest first by `(timestamp, id)`. */
export function referenceExport(
  q: NormalizedExport,
  data: Pick<ReportData, "events" | "personOf">,
): StoredEvent[] {
  return data.events
    .filter(
      (e) =>
        (q.from === null || e.timestamp >= q.from) &&
        (q.to === null || e.timestamp < q.to) &&
        (q.personId === null || data.personOf(e.distinctId) === q.personId),
    )
    .sort((a, b) => compareKeyset(timeKey(a), timeKey(b)));
}

export { NONE_VALUE, OTHER_VALUE };

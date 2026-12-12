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

import { ACTIVITY_TYPES, type JsonObject, type StoredEvent } from "../schema.ts";
import {
  NONE_VALUE,
  OTHER_VALUE,
  type FunnelLine,
  type FunnelResult,
  type FunnelStepResult,
  type Page,
  type PathLink,
  type PathNode,
  type PathsResult,
  type RetentionResult,
  type TrendsLine,
  type TrendsResult,
  type Unit,
} from "../store/contract.ts";
import { cohortMemberSet, type CohortScope } from "./cohorts.ts";
import { compareKeyset, encodeCursor, type Keyset } from "./cursor.ts";
import { breakdownValue, filterPredicate, numericValue, type FieldRef } from "./fields.ts";
import type { NormalizedEventList, NormalizedExport } from "./list.ts";
import {
  ANY_EVENT,
  type NormalizedFunnel,
  type NormalizedPaths,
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
  /**
   * The project's persons (retention's default cohort reads `firstSeen`; cohort filters read
   * `traits`).
   */
  persons: readonly { id: string; firstSeen: number; traits?: JsonObject }[];
  /** Whether a person is a member of an account (cohort member lists by `groupId`). */
  inGroup?(personId: string, groupId: string): boolean;
}

/**
 * The data a cohort-restricted report reads (ADR 0016): only events whose person is a member
 * as of `cohort.asOf`, and only member persons. Unchanged without a cohort.
 */
export function withCohort(cohort: CohortScope | null, data: ReportData): ReportData {
  if (cohort === null) return data;
  const members = cohortMemberSet(cohort.filter, cohort.asOf, data);
  return {
    ...data,
    events: data.events.filter((e) => {
      const p = data.personOf(e.distinctId);
      return p !== undefined && members.has(p);
    }),
    persons: data.persons.filter((p) => members.has(p.id)),
  };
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
export function referenceTrends(q: NormalizedTrends, all: ReportData): TrendsResult {
  const data = withCohort(q.cohort, all);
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
export function funnelChains(q: NormalizedFunnel, all: ReportData): Map<string, Chain> {
  const data = withCohort(q.cohort, all);
  if (q.order === "unordered") return unorderedChains(q, data);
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

/**
 * Unordered chains (ADR 0016): every event in `[from, to)` matching any step anchors a window
 * `[ta, ta + windowMs]`; step k is completed by its first matching event in the window (an
 * event may complete several steps). The chain is the completed steps' times sorted (ties by
 * step index); the unit keeps its deepest anchor, ties by earliest `ta`, then smallest id.
 */
function unorderedChains(q: NormalizedFunnel, data: ReportData): Map<string, Chain> {
  const preds = q.steps.map((s) => filterPredicate(s.where));
  const n = q.steps.length;
  const perUnit = new Map<string, { lists: StoredEvent[][]; anchors: Map<string, StoredEvent> }>();
  for (const e of data.events) {
    if (e.bot) continue;
    for (let k = 0; k < n; k++) {
      if (!matchesEvent(e, q.steps[k]!.event) || !preds[k]!(e)) continue;
      const unit = unitKey(data, e, q.unit);
      if (unit === null) break;
      let u = perUnit.get(unit);
      if (!u) perUnit.set(unit, (u = { lists: q.steps.map(() => []), anchors: new Map() }));
      u.lists[k]!.push(e);
      if (e.timestamp >= q.from && e.timestamp < q.to) u.anchors.set(e.id, e);
    }
  }
  const chains = new Map<string, Chain>();
  for (const [unit, { lists, anchors }] of perUnit) {
    for (const l of lists) l.sort(byTimeThenId);
    let best: Chain | null = null;
    for (const first of [...anchors.values()].sort(byTimeThenId)) {
      const ta = first.timestamp;
      const done: { t: number; k: number }[] = [];
      for (let k = 0; k < n; k++) {
        const hit = lists[k]!.find((e) => e.timestamp >= ta && e.timestamp <= ta + q.windowMs);
        if (hit) done.push({ t: hit.timestamp, k });
      }
      done.sort((a, b) => a.t - b.t || a.k - b.k);
      const times = done.map((d) => d.t);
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
export function referenceRetention(q: NormalizedRetention, all: ReportData): RetentionResult {
  const data = withCohort(q.cohort, all);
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

// ─── Paths ──────────────────────────────────────────────────────────────────────────────────

/** One link's raw aggregate (before the top-N relabeling). */
export interface RawPathLink {
  step: number;
  from: string;
  to: string;
  count: number;
  /** Summed `|t(step+1) − t(step)|`, ms. */
  sumMs: number;
}

/**
 * Build a paths result from raw aggregates: the anchors' events with their unit counts (step 0)
 * and the raw links. Nodes at step k ≥ 1 are the sums of their incoming links. Per step, events
 * rank by node count (desc, then name) and those past `limit` become one `"$other"` node (links
 * summed). Shared by every store, so the relabeling is identical.
 */
export function buildPaths(
  q: Pick<NormalizedPaths, "steps" | "limit" | "direction">,
  step0: ReadonlyMap<string, number>,
  rawLinks: readonly RawPathLink[],
): PathsResult {
  const raw: Map<string, number>[] = Array.from({ length: q.steps }, () => new Map());
  for (const [event, count] of step0) raw[0]!.set(event, count);
  for (const l of rawLinks) {
    const m = raw[l.step + 1];
    if (m) m.set(l.to, (m.get(l.to) ?? 0) + l.count);
  }
  const names = raw.map((m) => {
    const ranked = [...m.entries()].sort((a, b) => b[1] - a[1] || cmpStr(a[0], b[0]));
    const keep = new Set(ranked.slice(0, q.limit).map(([e]) => e));
    return (event: string) => (keep.has(event) ? event : OTHER_VALUE);
  });
  const nodes = new Map<string, PathNode>();
  const node = (step: number, event: string): PathNode => {
    const key = `${step}\u0000${event}`;
    let n = nodes.get(key);
    if (!n) nodes.set(key, (n = { step, event, count: 0, dropOff: 0 }));
    return n;
  };
  raw.forEach((m, step) => {
    for (const [event, count] of m) node(step, names[step]!(event)).count += count;
  });
  const links = new Map<
    string,
    { step: number; from: string; to: string; count: number; sumMs: number }
  >();
  for (const l of rawLinks) {
    if (l.step + 1 >= q.steps) continue;
    const from = names[l.step]!(l.from);
    const to = names[l.step + 1]!(l.to);
    const key = `${l.step}\u0000${from}\u0000${to}`;
    const x = links.get(key);
    if (x) {
      x.count += l.count;
      x.sumMs += l.sumMs;
    } else links.set(key, { step: l.step, from, to, count: l.count, sumMs: l.sumMs });
  }
  const out = new Map<string, number>();
  for (const l of links.values()) {
    const key = `${l.step}\u0000${l.from}`;
    out.set(key, (out.get(key) ?? 0) + l.count);
  }
  for (const n of nodes.values()) {
    n.dropOff = n.step === q.steps - 1 ? 0 : n.count - (out.get(`${n.step}\u0000${n.event}`) ?? 0);
  }
  return {
    direction: q.direction,
    units: [...step0.values()].reduce((a, b) => a + b, 0),
    nodes: [...nodes.values()].sort(
      (a, b) => a.step - b.step || b.count - a.count || cmpStr(a.event, b.event),
    ),
    links: [...links.values()]
      .map(
        (l): PathLink => ({
          step: l.step,
          from: l.from,
          to: l.to,
          count: l.count,
          avgSeconds: l.sumMs / l.count / 1000,
        }),
      )
      .sort(
        (a, b) =>
          a.step - b.step || b.count - a.count || cmpStr(a.from, b.from) || cmpStr(a.to, b.to),
      ),
  };
}

/**
 * Paths (ADR 0016). A unit's **path events** are its non-bot activity events matching `where`
 * and not excluded, ordered by `(timestamp, id)`. The anchor is its first path event in
 * `[from, to)` (named `anchor` when set). The sequence is the anchor, then the path events after
 * it within `ta + windowMs` (`direction: "after"`), or before it within `ta − windowMs`, newest
 * first (`"before"`); `collapseRepeats` drops an event equal to the previous one kept; the first
 * `steps` events are kept. See {@link buildPaths} for the aggregation.
 */
export function referencePaths(q: NormalizedPaths, all: ReportData): PathsResult {
  const data = withCohort(q.cohort, all);
  const pass = filterPredicate(q.where);
  const excluded = new Set(q.exclude);
  const perUnit = new Map<string, StoredEvent[]>();
  for (const e of data.events) {
    if (e.bot || !ACTIVITY_TYPES.includes(e.type) || excluded.has(e.event) || !pass(e)) continue;
    const u = unitKey(data, e, q.unit);
    if (u === null) continue;
    const list = perUnit.get(u);
    if (list) list.push(e);
    else perUnit.set(u, [e]);
  }
  const step0 = new Map<string, number>();
  const links = new Map<string, RawPathLink>();
  for (const list of perUnit.values()) {
    list.sort(byTimeThenId);
    const i = list.findIndex(
      (e) =>
        e.timestamp >= q.from &&
        e.timestamp < q.to &&
        (q.anchor === null || matchesEvent(e, q.anchor)),
    );
    if (i < 0) continue;
    const ta = list[i]!.timestamp;
    const window =
      q.direction === "after"
        ? list.slice(i).filter((e) => e.timestamp <= ta + q.windowMs)
        : list
            .slice(0, i + 1)
            .reverse()
            .filter((e) => e.timestamp >= ta - q.windowMs);
    const seq: StoredEvent[] = [];
    for (const e of window) {
      if (q.collapseRepeats && seq.length > 0 && seq.at(-1)!.event === e.event) continue;
      seq.push(e);
      if (seq.length === q.steps) break;
    }
    step0.set(seq[0]!.event, (step0.get(seq[0]!.event) ?? 0) + 1);
    for (let k = 0; k + 1 < seq.length; k++) {
      const a = seq[k]!;
      const b = seq[k + 1]!;
      const key = `${k}\u0000${a.event}\u0000${b.event}`;
      const l = links.get(key) ?? { step: k, from: a.event, to: b.event, count: 0, sumMs: 0 };
      l.count++;
      l.sumMs += Math.abs(b.timestamp - a.timestamp);
      links.set(key, l);
    }
  }
  return buildPaths(q, step0, [...links.values()]);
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

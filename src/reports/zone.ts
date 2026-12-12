/**
 * Time-zone buckets (ADR 0014). A report in a time zone buckets by **local** calendar days or
 * ISO weeks (Monday 00:00 local): a day can last 23 or 25 hours across a DST change.
 *
 * Everything zone-related is computed here, in TypeScript, from `Intl.DateTimeFormat` (no tz
 * database in any store):
 *
 * - the **bucket boundaries** of a query: the instant each local day / week starts (the first
 *   instant whose local wall-clock time reaches its midnight). An event belongs to the bucket of
 *   the last boundary `<=` its timestamp — this is the specification the reference reports use;
 * - the zone's **offset spans** over the query range: `[until, offsetMs]` pairs, so a store can
 *   compute an event's local wall-clock time as `timestamp + offset` with a tiny `CASE` and group
 *   by the UTC day / week arithmetic it already has (the **bucket key**). The spans are adjusted
 *   so the key always agrees with the boundaries (see {@link bucketGrid}).
 *
 * In `"UTC"` the grid is the plain UTC arithmetic of `time.ts` (one span, offset 0).
 *
 * @module
 */

import { ValidationError } from "@xtandard/kit/util";
import type { Interval } from "../store/contract.ts";
import { bucketMs, bucketStart, DAY_MS, iso, MAX_EPOCH_MS } from "./time.ts";

/** The default report time zone. */
export const UTC = "UTC";

const ZONE_NAME = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/;

const formatters = new Map<string, Intl.DateTimeFormat>();

/** A cached wall-clock formatter for `timeZone` (throws a `RangeError` for unknown zones). */
function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      era: "short",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    formatters.set(timeZone, f);
  }
  return f;
}

/**
 * Validate an IANA time-zone name (`"UTC"`, `"America/New_York"`, `"Asia/Kolkata"`) and return
 * it: as given, with its letter case fixed when the runtime knows a canonical spelling of the
 * same name (`"utc"` → `"UTC"`). Aliases are kept as written (runtimes canonicalize them
 * differently). Offset strings (`"+05:30"`) are not zone names: use `"Etc/GMT-5"` style names or
 * a city. `undefined` returns `fallback`. Anything else is a `ValidationError` at `path`.
 */
export function normalizeTimeZone(
  timeZone: unknown,
  path = "timeZone",
  fallback: string = UTC,
): string {
  if (timeZone === undefined) return fallback;
  if (typeof timeZone !== "string" || timeZone.length > 64 || !ZONE_NAME.test(timeZone)) {
    throw new ValidationError([{ path, message: "must be an IANA time zone name" }]);
  }
  if (timeZone.toUpperCase() === UTC) return UTC;
  let resolved: string;
  try {
    resolved = formatter(timeZone).resolvedOptions().timeZone;
  } catch {
    throw new ValidationError([{ path, message: `unknown time zone ${JSON.stringify(timeZone)}` }]);
  }
  return resolved.toLowerCase() === timeZone.toLowerCase() ? resolved : timeZone;
}

/** Whether `timeZone` is a valid IANA time-zone name (see {@link normalizeTimeZone}). */
export function isTimeZone(timeZone: unknown): timeZone is string {
  try {
    normalizeTimeZone(timeZone);
    return timeZone !== undefined;
  } catch {
    return false;
  }
}

/**
 * The time-zone names the runtime knows (`Intl.supportedValuesOf("timeZone")`), with `"UTC"`
 * first. Falls back to `["UTC"]` on runtimes without `Intl.supportedValuesOf`.
 */
export function timeZoneNames(): string[] {
  const supported = (
    Intl as unknown as { supportedValuesOf?: (key: string) => string[] }
  ).supportedValuesOf?.("timeZone");
  return [UTC, ...(supported ?? []).filter((z) => z !== UTC)];
}

/** Floor `ms` to a whole second (offsets and transitions are whole seconds). */
const floorSecond = (ms: number): number => Math.floor(ms / 1000) * 1000;

/**
 * The UTC offset (ms, local − UTC) of `timeZone` at instant `ms`: the local wall-clock time read
 * through `Intl.DateTimeFormat`, as if it were UTC, minus the instant.
 */
export function zoneOffset(timeZone: string, ms: number): number {
  if (timeZone === UTC) return 0;
  const s = floorSecond(ms);
  const parts: Record<string, string> = {};
  for (const p of formatter(timeZone).formatToParts(s)) parts[p.type] = p.value;
  let year = Number(parts.year);
  if (parts.era === "BC" || parts.era === "B") year = 1 - year;
  const wall = new Date(0);
  wall.setUTCFullYear(year, Number(parts.month) - 1, Number(parts.day));
  wall.setUTCHours(Number(parts.hour), Number(parts.minute), Number(parts.second), 0);
  return wall.getTime() - s;
}

/** A run of instants with one offset: applies to instants before `until` (the last: `Infinity`). */
export interface OffsetSpan {
  /** Exclusive end instant (epoch ms); `Infinity` for the last span. */
  until: number;
  /** Local − UTC, ms. */
  offsetMs: number;
}

/** The step between offset samples; zones never change offset twice within it. */
const SAMPLE_MS = DAY_MS;

/**
 * The raw offset spans of `timeZone` over `[from, to]` (the first span also covers everything
 * before `from`, the last everything after `to`). Transitions are found by sampling every day and
 * bisecting to the second, so two transitions less than a day apart are not seen (no zone has
 * them in the tz database's modern data).
 */
export function zoneSpans(timeZone: string, from: number, to: number): OffsetSpan[] {
  if (timeZone === UTC) return [{ until: Infinity, offsetMs: 0 }];
  const lo = Math.max(from, -MAX_EPOCH_MS);
  const hi = Math.min(to, MAX_EPOCH_MS);
  const spans: OffsetSpan[] = [];
  let a = lo;
  let off = zoneOffset(timeZone, a);
  while (a < hi) {
    const b = Math.min(a + SAMPLE_MS, hi);
    const next = zoneOffset(timeZone, b);
    if (next !== off) {
      // bisect on whole seconds: the first second with the new offset
      let l = floorSecond(a);
      let h = floorSecond(b);
      while (h - l > 1000) {
        const m = floorSecond(l + (h - l) / 2);
        if (zoneOffset(timeZone, m) === off) l = m;
        else h = m;
      }
      spans.push({ until: h, offsetMs: off });
      off = zoneOffset(timeZone, h);
      a = h;
      continue;
    }
    a = b;
  }
  spans.push({ until: Infinity, offsetMs: off });
  return spans;
}

/** The offset the spans give instant `ms`. */
export const spanOffset = (spans: readonly OffsetSpan[], ms: number): number =>
  spans.find((s) => ms < s.until)!.offsetMs;

/**
 * The **key spans**: the raw spans with every backward transition that crosses a local midnight
 * delayed until the clock reaches that midnight again. Without it, the repeated time after a
 * fall-back from past midnight to before it (say `00:30 → 23:30`) would read as the previous day,
 * although the day already started at the first midnight. (A fall-back exactly at midnight,
 * `24:00 → 23:00` as in America/Santiago, crosses nothing: the day starts at the second
 * midnight.) With it, `floor(t + offset)` per
 * day / ISO week is always the bucket of the last boundary `<= t`.
 */
export function keySpans(spans: readonly OffsetSpan[]): OffsetSpan[] {
  const out: OffsetSpan[] = [];
  for (let i = 0; i < spans.length; i++) {
    const s = spans[i]!;
    const next = spans[i + 1];
    if (next && next.offsetMs < s.offsetMs) {
      const t = s.until;
      // the last local midnight the clock reached before jumping back (walls before t are < t + offset)
      const midnight = Math.floor((t + s.offsetMs - 1) / DAY_MS) * DAY_MS;
      if (midnight > t + next.offsetMs) {
        // keep the old offset until the new local time reaches that midnight
        out.push({ until: midnight - next.offsetMs, offsetMs: s.offsetMs });
        continue;
      }
    }
    out.push({ ...s });
  }
  return out;
}

/**
 * The first instant whose local wall-clock time (raw spans) is at or after `wall` (local time
 * as if UTC, epoch ms): the start of the local day / week `wall`. Inside a DST gap this is the
 * transition instant; inside a repeated hour the first occurrence.
 */
function wallStart(spans: readonly OffsetSpan[], wall: number): number {
  let start = -Infinity;
  for (const s of spans) {
    if (s.until + s.offsetMs > wall) return Math.max(start, wall - s.offsetMs);
    start = s.until;
  }
  /* c8 ignore next */
  return wall;
}

/** The local wall-clock time of instant `ms` in `timeZone` (local time as if UTC, epoch ms). */
export const localWall = (timeZone: string, ms: number): number => ms + zoneOffset(timeZone, ms);

/**
 * The instant local time `wall` (as if UTC, epoch ms; usually a midnight) starts in `timeZone`:
 * the first instant whose local time is at or after it (DST gaps: the transition).
 */
export function zonedInstant(timeZone: string, wall: number): number {
  if (timeZone === UTC) return wall;
  return wallStart(zoneSpans(timeZone, wall - 2 * DAY_MS, wall + 2 * DAY_MS), wall);
}

/** `±HH:MM` (or `Z` for 0); `null` for an offset with seconds. */
function offsetSuffix(offsetMs: number): string | null {
  if (offsetMs === 0) return "Z";
  if (offsetMs % 60_000 !== 0) return null;
  const m = Math.abs(offsetMs) / 60_000;
  const hh = String(Math.floor(m / 60)).padStart(2, "0");
  const mm = String(m % 60).padStart(2, "0");
  return `${offsetMs < 0 ? "-" : "+"}${hh}:${mm}`;
}

/**
 * An instant as ISO-8601 in local time with its UTC offset: `2026-03-08T00:00:00.000-05:00`
 * (`Z` when the offset is 0, so UTC reads exactly like `toISOString()`). The first ten
 * characters are the local calendar date.
 */
export function isoInZone(ms: number, offsetMs: number): string {
  const suffix = offsetSuffix(offsetMs);
  if (suffix === null) return iso(ms);
  return iso(ms + offsetMs).slice(0, -1) + suffix;
}

/**
 * The buckets of a report in a time zone: every local day / ISO week touching `[from, to)`
 * (`count` of them), then `extra` more after them (retention periods). See the module docs.
 */
export interface BucketGrid {
  readonly timeZone: string;
  readonly interval: Interval;
  /** Buckets touching `[from, to)`: the first `count` entries of `starts`. */
  readonly count: number;
  /** Bucket start instants (epoch ms), ascending: `count + extra` of them. */
  readonly starts: readonly number[];
  /** The end instant of the last bucket. */
  readonly end: number;
  /**
   * Each bucket's key: its local start as if it were UTC, floored to the UTC day / ISO week
   * (`bucketStart(t + offset)` with the key spans), what SQL stores group by.
   */
  readonly keys: readonly number[];
  /** Each bucket's `at` label: the start instant in local time with its offset. */
  readonly labels: readonly string[];
  /** Offset spans for the key arithmetic (see {@link keySpans}). */
  readonly spans: readonly OffsetSpan[];
  /** Every span has offset 0: buckets are plain UTC days / weeks (rollups can answer). */
  readonly utc: boolean;
  /** Index of the bucket containing `ms` (the last start `<= ms`), or −1 outside the grid. */
  indexOf(ms: number): number;
  /** Index of the bucket with key `key`, or −1. */
  indexOfKey(key: number): number;
  /** The key of instant `ms`: `bucketStart(ms + offset, interval)` over the key spans. */
  keyOf(ms: number): number;
}

const GRID_CACHE_SIZE = 64;
const gridCache = new Map<string, BucketGrid>();

/**
 * The {@link BucketGrid} of a report: local days / ISO weeks of `timeZone` touching
 * `[from, to)`, plus `extra` buckets after them. Cached (the engine and the store both validate).
 */
export function bucketGrid(
  timeZone: string,
  interval: Interval,
  from: number,
  to: number,
  extra = 0,
): BucketGrid {
  const cacheKey = `${timeZone}|${interval}|${from}|${to}|${extra}`;
  const hit = gridCache.get(cacheKey);
  if (hit) return hit;
  const grid = buildGrid(timeZone, interval, from, to, extra);
  if (gridCache.size >= GRID_CACHE_SIZE) gridCache.delete(gridCache.keys().next().value!);
  gridCache.set(cacheKey, grid);
  return grid;
}

function buildGrid(
  timeZone: string,
  interval: Interval,
  from: number,
  to: number,
  extra: number,
): BucketGrid {
  const P = bucketMs(interval);
  // offsets are at most ±1 day; a week of margin on both sides covers every boundary we compute
  const margin = P + 2 * DAY_MS;
  const raw = zoneSpans(timeZone, from - margin, Math.max(to, from) + (extra + 1) * P + margin);
  const spans = keySpans(raw);
  const keyOf = (ms: number): number => bucketStart(ms + spanOffset(spans, ms), interval);
  const starts: number[] = [];
  const keys: number[] = [];
  let key = keyOf(from);
  let count = 0;
  for (;;) {
    const start = wallStart(raw, key);
    if (start >= to) break;
    starts.push(start);
    keys.push(key);
    count++;
    key += P;
  }
  for (let i = 0; i < extra; i++, key += P) {
    starts.push(wallStart(raw, key));
    keys.push(key);
  }
  const end = wallStart(raw, key);
  // A zero-length bucket (a skipped calendar day: Samoa, 2011-12-30) starts where the next one
  // does; label it with its own date at that instant (offset `key − start`), or two buckets would
  // share the next day's label.
  const labels = starts.map((s, i) =>
    (starts[i + 1] ?? end) === s ? isoInZone(s, keys[i]! - s) : isoInZone(s, spanOffset(raw, s)),
  );
  const byKey = new Map(keys.map((k, i) => [k, i]));
  return {
    timeZone,
    interval,
    count,
    starts,
    end,
    keys,
    labels,
    spans,
    utc: spans.every((s) => s.offsetMs === 0),
    indexOf(ms) {
      if (starts.length === 0 || ms < starts[0]! || ms >= end) return -1;
      let lo = 0;
      let hi = starts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (starts[mid]! <= ms) lo = mid;
        else hi = mid - 1;
      }
      return lo;
    },
    indexOfKey: (k) => byKey.get(k) ?? -1,
    keyOf,
  };
}

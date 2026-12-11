/**
 * Time helpers shared by every store: `TimeInput` parsing and UTC day / ISO-week bucketing with
 * integer arithmetic (the SQL stores render the same formulas, see `src/store/sql/`).
 *
 * @module
 */

import { ValidationError } from "@xtandard/kit/util";
import type { Interval, TimeInput } from "../store/contract.ts";

/** One UTC day in ms. */
export const DAY_MS = 86_400_000;
/** One week in ms. */
export const WEEK_MS = 7 * DAY_MS;

/** The largest epoch-ms magnitude a `Date` can hold (±100,000,000 days around 1970). */
export const MAX_EPOCH_MS = 8.64e15;

/** Whether `ms` is an integer epoch-ms value within the `Date` range (±{@link MAX_EPOCH_MS}). */
export const isEpochMs = (ms: unknown): ms is number =>
  typeof ms === "number" && Number.isSafeInteger(ms) && Math.abs(ms) <= MAX_EPOCH_MS;

/**
 * Parse a {@link TimeInput} to epoch ms: a finite number is taken as is (truncated to an integer),
 * a string must parse with `Date.parse` (ISO-8601). The result must lie within the `Date` range
 * (±8.64e15 ms). Anything else is a `ValidationError` at `path`.
 */
export function toMs(input: TimeInput, path = "time"): number {
  if (typeof input === "number") {
    if (!Number.isFinite(input)) throw new ValidationError([{ path, message: "must be finite" }]);
    const ms = Math.trunc(input);
    if (!isEpochMs(ms)) {
      throw new ValidationError([{ path, message: "must be within ±8.64e15 ms (the Date range)" }]);
    }
    return ms;
  }
  if (typeof input === "string" && input.trim() !== "") {
    const ms = Date.parse(input);
    if (!Number.isNaN(ms)) return ms;
  }
  throw new ValidationError([{ path, message: "must be epoch ms or an ISO-8601 string" }]);
}

/** Floor division that rounds toward −∞ (correct for negative epochs too). */
const floorDiv = (a: number, b: number): number => Math.floor(a / b);

/** Days since the epoch of the UTC day containing `ms`: `floor(ms / 86400000)`. */
export const dayIndex = (ms: number): number => floorDiv(ms, DAY_MS);

/** Start (epoch ms) of the UTC day containing `ms`. */
export const dayStart = (ms: number): number => dayIndex(ms) * DAY_MS;

/**
 * Start (epoch ms) of the ISO week (Monday 00:00 UTC) containing `ms`. 1970-01-01 was a Thursday,
 * so the Monday of day `d` is `d − ((d + 3) mod 7)`.
 */
export function weekStart(ms: number): number {
  const day = dayIndex(ms);
  return (day - ((((day + 3) % 7) + 7) % 7)) * DAY_MS;
}

/** Start (epoch ms) of the `interval` bucket containing `ms`. */
export const bucketStart = (ms: number, interval: Interval): number =>
  interval === "day" ? dayStart(ms) : weekStart(ms);

/** Length of one `interval` bucket in ms. */
export const bucketMs = (interval: Interval): number => (interval === "day" ? DAY_MS : WEEK_MS);

/**
 * Every bucket start touching the half-open range `[from, to)`, ascending: from the bucket of
 * `from` to the bucket of `to − 1`. Empty when `to <= from`.
 */
export function bucketList(from: number, to: number, interval: Interval): number[] {
  if (to <= from) return [];
  const step = bucketMs(interval);
  const out: number[] = [];
  for (let b = bucketStart(from, interval); b < to; b += step) out.push(b);
  return out;
}

/** Epoch ms → ISO-8601 (`2026-01-05T00:00:00.000Z`). */
export const iso = (ms: number): string => new Date(ms).toISOString();

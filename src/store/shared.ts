/**
 * Small rules every bundled store shares (so the memory store and the SQL stores agree).
 *
 * @module
 */

import { createIdGenerator } from "@xtandard/kit/util";
import { SPECIAL_EVENTS } from "../schema.ts";
import { DAY_MS } from "../reports/time.ts";
import { ANY_EVENT, type NormalizedTrends } from "../reports/validate.ts";

/** How many recent events `propertyKeys()` samples. */
export const PROPERTY_KEY_SAMPLE = 1000;

/** Event names that never reach the rollups (identify / group / alias bookkeeping). */
const NON_ACTIVITY_EVENTS: readonly string[] = [
  SPECIAL_EVENTS.identify,
  SPECIAL_EVENTS.group,
  SPECIAL_EVENTS.alias,
];

/**
 * Whether the rollup fast path answers a trends query exactly: every series is a plain `total`
 * (no `where`) of `$any` or an activity event name, there is no breakdown, and `from` / `to`
 * fall on UTC midnights (rollups are whole days).
 */
export function canUseRollups(q: NormalizedTrends): boolean {
  return (
    q.breakdown === null &&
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

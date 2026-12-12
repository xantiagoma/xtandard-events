/**
 * Time-zone report fixtures (ADR 0014): a small event set around the 2026 DST changes of
 * America/New_York and in Asia/Kolkata (+05:30, no DST), with **hand-computed** expected results
 * written as literals (not produced by the reference implementation).
 *
 * Reference instants (UTC):
 *
 * - New York spring forward, Sun 2026-03-08 02:00 EST → 03:00 EDT at 07:00Z. Local midnights:
 *   Sat 03-07 = 03-07T05:00Z, Sun 03-08 = 03-08T05:00Z, Mon 03-09 = 03-09T04:00Z (so Sun 03-08
 *   lasts 23 h), Tue 03-10 = 03-10T04:00Z, Wed 03-11 = 03-11T04:00Z. ISO weeks: Mon 03-02 =
 *   03-02T05:00Z, Mon 03-09 = 03-09T04:00Z (167 h), Mon 03-16 = 03-16T04:00Z.
 * - New York fall back, Sun 2026-11-01 02:00 EDT → 01:00 EST at 06:00Z. Local midnights: Sat
 *   10-31 = 10-31T04:00Z, Sun 11-01 = 11-01T04:00Z, Mon 11-02 = 11-02T05:00Z (Sun 11-01 lasts
 *   25 h), Tue 11-03 = 11-03T05:00Z. ISO weeks: Mon 10-26 = 10-26T04:00Z, Mon 11-02 =
 *   11-02T05:00Z (169 h), Mon 11-09 = 11-09T05:00Z, Mon 11-16 = 11-16T05:00Z.
 * - Kolkata (UTC+05:30): local midnight of day D is D−1 at 18:30Z.
 *
 * Trends count `Visit` events (persons `v1`…`v5`); retention enters on `Joined` and returns on
 * `Return` (persons `r1`…`r7`), so the two sets never mix.
 *
 * @module
 */

import type { StoredEvent } from "../schema.ts";
import type { EventStore } from "../store/contract.ts";
import type { RetentionFixture, TrendsFixture } from "./fixtures.ts";

// prettier-ignore
const ROWS: [n: number, iso: string, event: string, distinctId: string][] = [
  // ── spring (New York local time / Kolkata local time in the comments) ──
  [1, "2026-03-07T04:59:59.999Z", "Visit", "v1"], // NY Fri 03-06 23:59:59.999 EST
  [2, "2026-03-07T05:00:00.000Z", "Visit", "v1"], // NY Sat 03-07 00:00 EST (first ms of the day)
  [3, "2026-03-08T04:30:00.000Z", "Visit", "v2"], // NY Sat 03-07 23:30 EST · IST 03-08 10:00
  [4, "2026-03-08T06:59:59.000Z", "Visit", "v2"], // NY Sun 03-08 01:59:59 EST · IST 03-08 12:29:59
  [5, "2026-03-08T07:00:00.000Z", "Visit", "v3"], // NY Sun 03-08 03:00 EDT · IST 03-08 12:30
  [6, "2026-03-09T03:59:59.999Z", "Visit", "v3"], // NY Sun 03-08 23:59:59.999 EDT · IST 03-09 09:29:59.999
  [7, "2026-03-09T04:00:00.000Z", "Visit", "v1"], // NY Mon 03-09 00:00 EDT · IST 03-09 09:30
  [8, "2026-03-09T04:30:00.000Z", "Visit", "v4"], // NY Mon 03-09 00:30 EDT · IST 03-09 10:00
  [9, "2026-03-10T03:00:00.000Z", "Visit", "v4"], // NY Mon 03-09 23:00 EDT · IST 03-10 08:30
  [10, "2026-03-08T18:29:59.999Z", "Visit", "v5"], // NY Sun 03-08 14:29:59.999 EDT · IST 03-08 23:59:59.999
  [11, "2026-03-08T18:30:00.000Z", "Visit", "v5"], // NY Sun 03-08 14:30 EDT · IST 03-09 00:00
  // ── fall (New York) ──
  [21, "2026-10-31T03:59:59.999Z", "Visit", "v1"], // Fri 10-30 23:59:59.999 EDT
  [22, "2026-10-31T04:00:00.000Z", "Visit", "v1"], // Sat 10-31 00:00 EDT
  [23, "2026-11-01T04:00:00.000Z", "Visit", "v2"], // Sun 11-01 00:00 EDT
  [24, "2026-11-01T05:30:00.000Z", "Visit", "v2"], // Sun 11-01 01:30 EDT (first 01:30)
  [25, "2026-11-01T06:30:00.000Z", "Visit", "v3"], // Sun 11-01 01:30 EST (second 01:30)
  [26, "2026-11-02T04:30:00.000Z", "Visit", "v3"], // Sun 11-01 23:30 EST
  [27, "2026-11-02T05:00:00.000Z", "Visit", "v4"], // Mon 11-02 00:00 EST
  [28, "2026-11-02T04:59:59.999Z", "Visit", "v4"], // Sun 11-01 23:59:59.999 EST
  // ── retention, spring ──
  [41, "2026-03-07T05:00:00.000Z", "Joined", "r1"], // NY Sat 03-07 00:00 · IST 03-07 10:30
  [42, "2026-03-08T04:59:59.999Z", "Return", "r1"], // NY Sat 03-07 23:59:59.999 EST
  [43, "2026-03-09T03:30:00.000Z", "Return", "r1"], // NY Sun 03-08 23:30 EDT
  [44, "2026-03-08T04:30:00.000Z", "Joined", "r2"], // NY Sat 03-07 23:30 EST · IST 03-08 10:00
  [45, "2026-03-08T18:29:59.999Z", "Return", "r2"], // NY Sun 03-08 14:29:59.999 EDT · IST 03-08 23:59:59.999
  [46, "2026-03-10T03:59:59.999Z", "Return", "r2"], // NY Mon 03-09 23:59:59.999 EDT · IST 03-10 09:29:59.999
  [47, "2026-03-11T03:00:00.000Z", "Return", "r2"], // NY Tue 03-10 23:00 EDT · IST 03-11 08:30
  [48, "2026-03-08T07:00:00.000Z", "Joined", "r3"], // NY Sun 03-08 03:00 EDT · IST 03-08 12:30
  [49, "2026-03-08T06:00:00.000Z", "Return", "r3"], // NY Sun 03-08 01:00 EST (before r3 joined)
  [50, "2026-03-09T04:00:00.000Z", "Return", "r3"], // NY Mon 03-09 00:00 EDT · IST 03-09 09:30
  [51, "2026-03-11T03:59:59.999Z", "Return", "r3"], // NY Tue 03-10 23:59:59.999 EDT
  [52, "2026-03-09T04:00:00.000Z", "Joined", "r4"], // NY Mon 03-09 00:00 EDT · IST 03-09 09:30
  [53, "2026-03-09T05:00:00.000Z", "Return", "r4"], // NY Mon 03-09 01:00 EDT
  // ── retention, fall (New York) ──
  [61, "2026-11-02T04:30:00.000Z", "Joined", "r5"], // Sun 11-01 23:30 EST (UTC: Mon 11-02)
  [62, "2026-11-02T04:45:00.000Z", "Return", "r5"], // Sun 11-01 23:45 EST
  [63, "2026-11-02T05:00:00.000Z", "Return", "r5"], // Mon 11-02 00:00 EST
  [64, "2026-11-02T05:00:00.000Z", "Joined", "r6"], // Mon 11-02 00:00 EST
  [65, "2026-11-09T04:59:59.999Z", "Return", "r6"], // Sun 11-08 23:59:59.999 EST
  [66, "2026-11-16T04:59:59.999Z", "Return", "r6"], // Sun 11-15 23:59:59.999 EST
  [67, "2026-10-26T03:59:59.999Z", "Joined", "r7"], // Sun 10-25 23:59:59.999 EDT
];

/** Build the time-zone fixture events for `project`. */
function buildZoneEvents(project: string): StoredEvent[] {
  return ROWS.map(([n, at, event, distinctId]) => ({
    id: `tz${String(n).padStart(3, "0")}`,
    project,
    messageId: `tz-msg-${n}`,
    type: "track",
    event,
    distinctId,
    userId: distinctId,
    anonymousId: null,
    groupId: null,
    timestamp: Date.parse(at),
    receivedAt: Date.parse("2026-12-01T00:00:00.000Z") + n,
    sentAt: null,
    properties: {},
    traits: null,
    context: { library: { name: "fixtures" } },
    ip: null,
    country: null,
    region: null,
    city: null,
    bot: false,
  }));
}

const NY = "America/New_York";
const KOLKATA = "Asia/Kolkata";

const visits = (values: number[], uniques: number[], at: string[], total: [number, number]) => [
  {
    series: 0,
    label: "Visit",
    buckets: values.map((value, i) => ({ at: at[i]!, value })),
    total: total[0],
  },
  {
    series: 1,
    label: "visitors",
    buckets: uniques.map((value, i) => ({ at: at[i]!, value })),
    total: total[1],
  },
];

const SERIES: TrendsFixture["query"]["series"] = [
  { event: "Visit", math: "total" },
  { event: "Visit", math: "uniques", label: "visitors" },
];

/** The time-zone fixtures: the dataset and its expected reports (ADR 0014). */
export const zoneFixtures = {
  /** The fixture events for a project (fresh objects on every call). */
  events: buildZoneEvents,
  trends: [
    {
      name: "New York days across spring forward (a 23 h day)",
      query: {
        from: "2026-03-07T00:00:00-05:00",
        to: "2026-03-10T00:00:00-04:00",
        interval: "day",
        timeZone: NY,
        series: SERIES,
      },
      // #1 is before `from`. Sat 03-07 [03-07T05:00Z, 03-08T05:00Z): #2 v1, #3 v2.
      // Sun 03-08 [03-08T05:00Z, 03-09T04:00Z): #4 v2, #5 v3, #10 v5, #11 v5, #6 v3 (UTC: 03-09).
      // Mon 03-09 [03-09T04:00Z, 03-10T04:00Z): #7 v1, #8 v4, #9 v4.
      // Range: 10 visits by v1 … v5.
      expected: visits(
        [2, 5, 3],
        [2, 3, 2],
        [
          "2026-03-07T00:00:00.000-05:00",
          "2026-03-08T00:00:00.000-05:00",
          "2026-03-09T00:00:00.000-04:00",
        ],
        [10, 5],
      ),
    },
    {
      name: "New York ISO weeks across spring forward (a 167 h week), from mid-week",
      query: {
        from: "2026-03-04T00:00:00-05:00",
        to: "2026-03-11T00:00:00-04:00",
        interval: "week",
        timeZone: NY,
        series: SERIES,
      },
      // Range [03-04T05:00Z, 03-11T04:00Z). Week of Mon 03-02 (until 03-09T04:00Z): #1 #2 (v1),
      // #3 #4 (v2), #5 #6 (v3; #6 is in UTC week 03-09), #10 #11 (v5) = 8 visits, 4 visitors.
      // Week of Mon 03-09: #7 (v1), #8 #9 (v4) = 3 visits, 2 visitors. Range: 11 visits, 5 visitors.
      expected: visits(
        [8, 3],
        [4, 2],
        ["2026-03-02T00:00:00.000-05:00", "2026-03-09T00:00:00.000-04:00"],
        [11, 5],
      ),
    },
    {
      name: "Kolkata days (+05:30)",
      query: {
        from: "2026-03-08T00:00:00+05:30",
        to: "2026-03-10T00:00:00+05:30",
        interval: "day",
        timeZone: KOLKATA,
        series: SERIES,
      },
      // Range [03-07T18:30Z, 03-09T18:30Z): #1 #2 are before it, #9 after it.
      // IST 03-08 (until 03-08T18:30Z): #3 #4 (v2), #5 (v3), #10 (v5) = 4 visits, 3 visitors.
      // IST 03-09: #11 (v5, its first ms), #6 (v3), #7 (v1), #8 (v4) = 4 visits, 4 visitors.
      // Range: 8 visits by v1 … v5.
      expected: visits(
        [4, 4],
        [3, 4],
        ["2026-03-08T00:00:00.000+05:30", "2026-03-09T00:00:00.000+05:30"],
        [8, 5],
      ),
    },
    {
      name: "New York days across fall back (a 25 h day, the repeated hour counted once)",
      query: {
        from: "2026-10-31T00:00:00-04:00",
        to: "2026-11-03T00:00:00-05:00",
        interval: "day",
        timeZone: NY,
        series: SERIES,
      },
      // #21 is before `from`. Sat 10-31 [10-31T04:00Z, 11-01T04:00Z): #22 v1.
      // Sun 11-01 [11-01T04:00Z, 11-02T05:00Z): #23 #24 (v2), #25 #26 (v3), #28 (v4).
      // Mon 11-02 [11-02T05:00Z, 11-03T05:00Z): #27 (v4). Range: 7 visits by v1 … v4.
      expected: visits(
        [1, 5, 1],
        [1, 3, 1],
        [
          "2026-10-31T00:00:00.000-04:00",
          "2026-11-01T00:00:00.000-04:00",
          "2026-11-02T00:00:00.000-05:00",
        ],
        [7, 4],
      ),
    },
    {
      name: "New York ISO weeks across fall back (a 169 h week)",
      query: {
        from: "2026-10-26T00:00:00-04:00",
        to: "2026-11-09T00:00:00-05:00",
        interval: "week",
        timeZone: NY,
        series: SERIES,
      },
      // Week of Mon 10-26 [10-26T04:00Z, 11-02T05:00Z): #21 #22 (v1), #23 #24 (v2), #25 #26 (v3),
      // #28 (v4) = 7 visits, 4 visitors. Week of Mon 11-02: #27 (v4). Range: 8 visits, 4 visitors.
      expected: visits(
        [7, 1],
        [4, 1],
        ["2026-10-26T00:00:00.000-04:00", "2026-11-02T00:00:00.000-05:00"],
        [8, 4],
      ),
    },
  ] satisfies TrendsFixture[],
  retention: [
    {
      name: "New York daily cohorts across spring forward",
      query: {
        from: "2026-03-07T00:00:00-05:00",
        to: "2026-03-09T00:00:00-04:00",
        interval: "day",
        periods: 3,
        startEvent: "Joined",
        returnEvent: "Return",
        timeZone: NY,
      },
      // Days: 0 = Sat 03-07, 1 = Sun 03-08 (23 h), 2 = Mon 03-09, 3 = Tue 03-10 (end 03-11T04:00Z).
      // Cohort Sat 03-07: r1 (#41, day 0) and r2 (#44 is Sat 23:30 EST; UTC would say 03-08).
      //   r1 returns #42 (day 0 → k0), #43 (Sun 23:30 EDT, day 1 → k1);
      //   r2 returns #45 (day 1 → k1), #46 (Mon 23:59:59.999, day 2 → k2), #47 (day 3 → k3, dropped).
      // Cohort Sun 03-08: r3 (#48). #49 precedes the entry; #50 (day 2 → k1), #51 (day 3 → k2).
      // r4 joins at `to` (excluded).
      expected: {
        interval: "day",
        periods: 3,
        cohorts: [
          { at: "2026-03-07T00:00:00.000-05:00", size: 2, counts: [1, 2, 1] },
          { at: "2026-03-08T00:00:00.000-05:00", size: 1, counts: [0, 1, 1] },
        ],
      },
    },
    {
      name: "New York weekly cohorts across fall back",
      query: {
        from: "2026-10-26T00:00:00-04:00",
        to: "2026-11-09T00:00:00-05:00",
        interval: "week",
        periods: 2,
        startEvent: "Joined",
        returnEvent: "Return",
        timeZone: NY,
      },
      // Weeks: 0 = Mon 10-26, 1 = Mon 11-02 (from 11-02T05:00Z), 2 = Mon 11-09 (end 11-16T05:00Z).
      // r7 joins Sun 10-25 (before `from`). Week 0: r5 (#61, Sun 11-01 23:30 EST; UTC: week of
      // 11-02) returns #62 (week 0 → k0) and #63 (week 1 → k1).
      // Week 1: r6 (#64) returns #65 (Sun 11-08 23:59:59.999 EST, week 1 → k0) and #66 (week 2 → k1).
      expected: {
        interval: "week",
        periods: 2,
        cohorts: [
          { at: "2026-10-26T00:00:00.000-04:00", size: 1, counts: [1, 1] },
          { at: "2026-11-02T00:00:00.000-05:00", size: 1, counts: [1, 1] },
        ],
      },
    },
    {
      name: "Kolkata daily cohort (+05:30)",
      query: {
        from: "2026-03-08T00:00:00+05:30",
        to: "2026-03-09T00:00:00+05:30",
        interval: "day",
        periods: 2,
        startEvent: "Joined",
        returnEvent: "Return",
        timeZone: KOLKATA,
      },
      // Range [03-07T18:30Z, 03-08T18:30Z); days 0 = IST 03-08, 1 = IST 03-09 (end 03-09T18:30Z).
      // r1 (#41, IST 03-07 10:30) is before `from`, r4 (#52) after `to`.
      // r2 (#44, IST 03-08 10:00) returns #45 (IST 03-08 23:59:59.999 → k0); #46 #47 are past the end.
      // r3 (#48, IST 03-08 12:30): #49 precedes the entry, #50 (IST 03-09 09:30 → k1), #51 past the end.
      expected: {
        interval: "day",
        periods: 2,
        cohorts: [{ at: "2026-03-08T00:00:00.000+05:30", size: 2, counts: [1, 1] }],
      },
    },
  ] satisfies RetentionFixture[],
};

/**
 * Load {@link zoneFixtures} into `store` under `project` the way the engine would: insert the
 * events, then `ensurePerson` + `updatePerson({ seenAt })` for every event in time order.
 */
export async function loadZoneFixtures(store: EventStore, project: string): Promise<void> {
  const events = zoneFixtures.events(project);
  await store.insertEvents(events);
  for (const e of [...events].sort((a, b) => a.timestamp - b.timestamp)) {
    const { personId } = await store.ensurePerson(project, e.distinctId, e.timestamp);
    await store.updatePerson(project, personId, { seenAt: e.timestamp });
  }
}

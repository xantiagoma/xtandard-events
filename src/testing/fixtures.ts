/**
 * The report fixtures (ADR 0003): a small hand-written event set and **hand-computed** expected
 * results, written as literals. They are not produced by the reference implementation, so a
 * store (the memory store included) cannot pass by agreeing with a buggy reference.
 *
 * The dataset spans three ISO weeks, Monday 2026-03-02 to Sunday 2026-03-22 (`D0` … `D0 + 21d`),
 * with seven persons (an anonymous → identified merge, an alias, an anonymous-only visitor), two
 * accounts (`acme`, `globex`), a bot event, events on both sides of the range, a funnel step at
 * exactly `t1 + window` and one 1 ms past it, a same-millisecond step (not strictly later) and a
 * person with two first-step events of equal depth.
 *
 * The hand computations are in comments next to each expected value.
 *
 * @module
 */

import type { EventType, JsonObject, StoredEvent } from "../schema.ts";
import type {
  CohortFilter,
  EventStore,
  FunnelLine,
  FunnelQuery,
  PathLink,
  PathNode,
  PathsQuery,
  PathsResult,
  RetentionQuery,
  RetentionResult,
  TrendsLine,
  TrendsQuery,
} from "../store/contract.ts";

/** Monday 2026-03-02T00:00:00.000Z. */
const D0 = Date.UTC(2026, 2, 2);
const DAY = 86_400_000;

/** Epoch ms of day `d` (from `D0`) at `hh:mm[:ss[.mmm]]` UTC. */
function at(d: number, time: string): number {
  const [hms, ms = "0"] = time.split(".");
  const [h = 0, m = 0, s = 0] = hms!.split(":").map(Number);
  return D0 + d * DAY + ((h * 60 + m) * 60 + s) * 1000 + Number(ms.padEnd(3, "0"));
}

interface Row {
  n: number;
  t: number;
  type: EventType;
  event?: string;
  d: string;
  user?: string | null;
  anon?: string | null;
  group?: string | null;
  props?: JsonObject;
  traits?: JsonObject;
  country?: string | null;
  bot?: boolean;
}

const US = "US";
const DE = "DE";
const BR = "BR";

// prettier-ignore
const ROWS: Row[] = [
  // P1: anonymous a1, identified as u1 (merged), account acme, US
  { n: 1, t: at(0, "09:00"), type: "page", d: "a1", anon: "a1", props: { path: "/" }, country: US },
  { n: 2, t: at(0, "09:05"), type: "identify", d: "u1", user: "u1", anon: "a1", traits: { email: "ada@example.com", name: "Ada" }, country: US },
  { n: 3, t: at(0, "09:10"), type: "track", event: "Signed Up", d: "u1", user: "u1", group: "acme", props: { plan: "free", source: "ads" }, country: US },
  { n: 4, t: at(0, "09:30"), type: "page", d: "u1", user: "u1", group: "acme", props: { path: "/pricing" }, country: US },
  { n: 5, t: at(0, "10:00"), type: "track", event: "Created Project", d: "u1", user: "u1", group: "acme", country: US },
  { n: 6, t: at(0, "10:00"), type: "group", d: "u1", user: "u1", group: "acme", traits: { name: "Acme" }, country: US },
  { n: 7, t: at(2, "09:10"), type: "track", event: "Purchased", d: "u1", user: "u1", group: "acme", props: { amount: 100, plan: "pro" }, country: US },
  { n: 8, t: at(7, "12:00"), type: "page", d: "u1", user: "u1", group: "acme", props: { path: "/docs" }, country: US },
  { n: 9, t: at(15, "08:00"), type: "track", event: "Created Project", d: "u1", user: "u1", group: "acme", country: US },
  // P2: u2-old aliased into u2, account globex (not on the first event), DE
  { n: 10, t: at(1, "14:00"), type: "track", event: "Signed Up", d: "u2-old", user: "u2-old", props: { plan: "pro", source: "ads" }, country: DE },
  { n: 11, t: at(1, "15:00"), type: "alias", d: "u2", user: "u2", props: { previousId: "u2-old" }, country: DE },
  { n: 12, t: at(1, "16:00"), type: "track", event: "Created Project", d: "u2", user: "u2", group: "globex", country: DE },
  { n: 13, t: at(3, "16:00"), type: "track", event: "Purchased", d: "u2", user: "u2", group: "globex", props: { amount: 250, plan: "pro" }, country: DE },
  { n: 14, t: at(8, "10:00"), type: "track", event: "Purchased", d: "u2", user: "u2", group: "globex", props: { amount: 50, plan: "pro" }, country: DE },
  { n: 15, t: at(9, "10:00"), type: "page", d: "u2", user: "u2", group: "globex", props: { path: "/docs" }, country: DE },
  // P3: u3, account acme, US; first seen the day before the range
  { n: 16, t: at(-1, "23:59:59.999"), type: "page", d: "u3", user: "u3", group: "acme", props: { path: "/" }, country: US },
  { n: 17, t: at(2, "08:00"), type: "track", event: "Signed Up", d: "u3", user: "u3", group: "acme", props: { plan: "free", source: "organic" }, country: US },
  { n: 18, t: at(2, "08:00"), type: "track", event: "Created Project", d: "u3", user: "u3", group: "acme", country: US },
  { n: 19, t: at(4, "08:00:00.001"), type: "track", event: "Created Project", d: "u3", user: "u3", group: "acme", country: US },
  { n: 20, t: at(4, "09:00"), type: "track", event: "Purchased", d: "u3", user: "u3", group: "acme", props: { amount: 30, plan: "free" }, country: US },
  { n: 21, t: at(8, "09:00"), type: "page", d: "u3", user: "u3", group: "acme", props: { path: "/pricing" }, country: US },
  // P4: anonymous only, no account, no country
  { n: 22, t: at(3, "11:00"), type: "page", d: "a4", anon: "a4", props: { path: "/pricing" } },
  { n: 23, t: at(3, "11:30"), type: "track", event: "Signed Up", d: "a4", anon: "a4", props: { source: "ads" } },
  { n: 24, t: at(10, "11:00"), type: "page", d: "a4", anon: "a4", props: { path: "/" } },
  // P5: u5, account globex, BR; two sign-ups
  { n: 25, t: at(5, "10:00"), type: "track", event: "Signed Up", d: "u5", user: "u5", group: "globex", props: { plan: "free", source: "organic" }, country: BR },
  { n: 26, t: at(6, "10:00"), type: "page", d: "u5", user: "u5", group: "globex", props: { path: "/" }, country: BR },
  { n: 27, t: at(12, "10:00"), type: "track", event: "Signed Up", d: "u5", user: "u5", group: "globex", props: { plan: "pro", source: "referral" }, country: BR },
  { n: 28, t: at(12, "11:00"), type: "track", event: "Created Project", d: "u5", user: "u5", group: "globex", country: BR },
  { n: 29, t: at(13, "11:00"), type: "track", event: "Purchased", d: "u5", user: "u5", group: "globex", props: { amount: 100, plan: "pro" }, country: BR },
  // P6: u6, account acme, US; purchase exactly at the range end
  { n: 30, t: at(14, "09:00"), type: "track", event: "Signed Up", d: "u6", user: "u6", group: "acme", props: { plan: "pro", source: "ads" }, country: US },
  { n: 31, t: at(14, "09:30"), type: "page", d: "u6", user: "u6", group: "acme", props: { path: "/pricing" }, country: US },
  { n: 32, t: at(20, "23:59"), type: "track", event: "Created Project", d: "u6", user: "u6", group: "acme", country: US },
  { n: 33, t: at(21, "00:00"), type: "track", event: "Purchased", d: "u6", user: "u6", group: "acme", props: { amount: 999, plan: "pro" }, country: US },
  // P7: u7, no account, no country; one kept bot event
  { n: 34, t: at(16, "10:00"), type: "track", event: "Signed Up", d: "u7", user: "u7", props: { plan: "free", source: "organic" } },
  { n: 35, t: at(16, "10:05"), type: "page", d: "u7", user: "u7", props: { path: "/" }, bot: true },
  { n: 36, t: at(17, "10:00"), type: "page", d: "u7", user: "u7", props: { path: "/docs" } },
  // extras: a non-numeric amount (sum ignores it, filters don't coerce it), a screen view
  { n: 37, t: at(9, "12:00"), type: "track", event: "Purchased", d: "u2", user: "u2", group: "globex", props: { amount: "12", plan: "pro" }, country: DE },
  { n: 38, t: at(10, "12:00"), type: "screen", d: "u5", user: "u5", group: "globex", props: { name: "Home" }, country: BR },
];

const SPECIAL: Record<EventType, string | null> = {
  track: null,
  page: "$page",
  screen: "$screen",
  identify: "$identify",
  group: "$group",
  alias: "$alias",
};

/** Build the fixture events for `project`. */
function buildEvents(project: string): StoredEvent[] {
  return ROWS.map((r) => ({
    id: `fx${String(r.n).padStart(3, "0")}`,
    project,
    messageId: `msg-${r.n}`,
    type: r.type,
    event: r.event ?? SPECIAL[r.type]!,
    distinctId: r.d,
    userId: r.user ?? null,
    anonymousId: r.anon ?? null,
    groupId: r.group ?? null,
    timestamp: r.t,
    receivedAt: D0 + r.n,
    sentAt: null,
    properties: r.props ?? {},
    traits: r.traits ?? null,
    context: { library: { name: "fixtures" } },
    ip: null,
    country: r.country ?? null,
    region: null,
    city: null,
    bot: r.bot ?? false,
  }));
}

/** ISO week starts of the range. */
const W = ["2026-03-02T00:00:00.000Z", "2026-03-09T00:00:00.000Z", "2026-03-16T00:00:00.000Z"];
/** The first seven days. */
const DAYS = [
  "2026-03-02T00:00:00.000Z",
  "2026-03-03T00:00:00.000Z",
  "2026-03-04T00:00:00.000Z",
  "2026-03-05T00:00:00.000Z",
  "2026-03-06T00:00:00.000Z",
  "2026-03-07T00:00:00.000Z",
  "2026-03-08T00:00:00.000Z",
];

const line = (
  series: number,
  label: string,
  starts: readonly string[],
  values: number[],
  total: number,
  breakdown?: string,
): TrendsLine => ({
  series,
  label,
  ...(breakdown === undefined ? {} : { breakdown }),
  buckets: values.map((value, i) => ({ at: starts[i]!, value })),
  total,
});

type StepNumbers = [count: number, conversion: number, stepConversion: number, avg: number | null];

const STEP_EVENTS = ["Signed Up", "Created Project", "Purchased"];

const funnel = (steps: StepNumbers[], breakdown?: string, events = STEP_EVENTS): FunnelLine => ({
  ...(breakdown === undefined ? {} : { breakdown }),
  steps: steps.map(([count, conversion, stepConversion, avg], k) => ({
    label: events[k]!,
    event: events[k]!,
    count,
    conversion,
    stepConversion,
    avgSecondsFromPrevious: avg,
  })),
});

/** A trends fixture case. */
export interface TrendsFixture {
  name: string;
  query: Omit<TrendsQuery, "project">;
  expected: TrendsLine[];
}

/** A funnel fixture case. */
export interface FunnelFixture {
  name: string;
  query: Omit<FunnelQuery, "project">;
  expected: { overall: FunnelLine; breakdown?: FunnelLine[] };
}

/** A retention fixture case. */
export interface RetentionFixture {
  name: string;
  query: Omit<RetentionQuery, "project">;
  expected: RetentionResult;
}

/** A paths fixture case (ADR 0016). */
export interface PathsFixture {
  name: string;
  query: Omit<PathsQuery, "project">;
  expected: PathsResult;
}

/**
 * A cohort membership fixture case (ADR 0016). `expected` names members by their final distinct
 * id (`"u1"` … `"u7"`, `"a4"`); {@link loadCohortFixtures} returns the person id of each.
 */
export interface CohortFixture {
  name: string;
  filter: CohortFilter;
  asOf: string;
  groupId?: string;
  expected: string[];
}

const FROM = "2026-03-02T00:00:00.000Z";
const TO = "2026-03-23T00:00:00.000Z";
const SIGNUP_FUNNEL = [
  { event: "Signed Up" },
  { event: "Created Project" },
  { event: "Purchased" },
];

/**
 * Persons after loading (by their final distinct id): P1 = a1+u1 (first seen d0 09:00), P2 =
 * u2-old+u2 (d1 14:00), P3 = u3 (d−1 23:59:59.999), P4 = a4 (d3 11:00), P5 = u5 (d5 10:00),
 * P6 = u6 (d14 09:00), P7 = u7 (d16 10:00). Weeks: W0 = d0–d6, W1 = d7–d13, W2 = d14–d20.
 */
export const reportFixtures = {
  /** The fixture events for a project (fresh objects on every call). */
  events: buildEvents,
  /** Identity merges applied after insert: the person of `[0]` merges into the person of `[1]`. */
  merges: [
    ["a1", "u1"],
    ["u2-old", "u2"],
  ] as const,
  trends: [
    {
      name: "weekly total / uniques / sum / uniques by account",
      query: {
        from: FROM,
        to: TO,
        interval: "week",
        series: [
          { event: "Signed Up", math: "total" },
          { event: "$any", math: "uniques" },
          { event: "Purchased", math: "sum", property: "properties.amount" },
          { event: "$any", math: "uniques", unit: "group", label: "accounts" },
        ],
      },
      expected: [
        // W0: #3 #10 #17 #23 #25; W1: #27; W2: #30 #34
        line(0, "Signed Up", W, [5, 1, 2], 8),
        // W0: P1 P2 P3 P4 P5; W1: P1 P2 P3 P4 P5; W2: P1 P6 P7 (bot #35 ignored); range: all 7
        line(1, "$any", W, [5, 5, 3], 7),
        // W0: 100 + 250 + 30; W1: 50 + 100 ("12" ignored); W2: #33 is at `to` (excluded)
        line(2, "Purchased", W, [380, 150, 0], 530),
        // W0: acme globex; W1: acme globex; W2: acme
        line(3, "accounts", W, [2, 2, 1], 2),
      ],
    },
    {
      name: "daily $any total (rollup fast path)",
      query: {
        from: FROM,
        to: "2026-03-09T00:00:00.000Z",
        interval: "day",
        series: [{ event: "$any", math: "total" }],
      },
      // d0 #1 #3 #4 #5; d1 #10 #12; d2 #7 #17 #18; d3 #13 #22 #23; d4 #19 #20; d5 #25; d6 #26
      expected: [line(0, "$any", DAYS, [4, 2, 3, 3, 2, 1, 1], 16)],
    },
    {
      name: "breakdown by properties.plan",
      query: {
        from: FROM,
        to: TO,
        interval: "week",
        series: [{ event: "Signed Up", math: "total" }],
        breakdown: { field: "properties.plan" },
      },
      expected: [
        line(0, "Signed Up", W, [3, 0, 1], 4, "free"), // #3 #17 #25 | #34
        line(0, "Signed Up", W, [1, 1, 1], 3, "pro"), // #10 | #27 | #30
        line(0, "Signed Up", W, [1, 0, 0], 1, "(none)"), // #23
      ],
    },
    {
      name: "breakdown limit 1 → $other (ties sort by value)",
      query: {
        from: FROM,
        to: TO,
        interval: "week",
        series: [{ event: "Signed Up", math: "total" }],
        breakdown: { field: "properties.plan", limit: 1 },
      },
      expected: [
        line(0, "Signed Up", W, [2, 1, 1], 4, "$other"), // pro + (none); "$other" < "free"
        line(0, "Signed Up", W, [3, 0, 1], 4, "free"),
      ],
    },
    {
      name: "uniques broken down by country",
      query: {
        from: FROM,
        to: TO,
        interval: "week",
        series: [{ event: "Purchased", math: "uniques" }],
        breakdown: { field: "country" },
      },
      expected: [
        line(0, "Purchased", W, [2, 0, 0], 2, "US"), // P1 P3
        line(0, "Purchased", W, [0, 1, 0], 1, "BR"), // P5
        line(0, "Purchased", W, [1, 1, 0], 1, "DE"), // P2 in both weeks, once over the range
      ],
    },
    {
      name: "where: text eq, number gte (no coercion), column inArray",
      query: {
        from: FROM,
        to: TO,
        interval: "week",
        series: [
          {
            event: "Signed Up",
            math: "total",
            where: [
              {
                field: "properties.source",
                filter: { kind: "text", operator: "eq", value: "ads" },
              },
            ],
          },
          {
            event: "Purchased",
            math: "total",
            where: [
              {
                field: "properties.amount",
                filter: { kind: "number", operator: "gte", value: 100 },
              },
            ],
          },
          {
            event: "$any",
            math: "total",
            where: [
              {
                field: "country",
                filter: { kind: "enum", operator: "inArray", values: ["DE", "BR"] },
              },
            ],
          },
        ],
      },
      expected: [
        line(0, "Signed Up", W, [3, 0, 1], 4), // #3 #10 #23 | #30
        line(1, "Purchased", W, [2, 1, 0], 3), // #7 #13 | #29 ("12" is not a number)
        // DE #10 #12 #13 + BR #25 #26 | DE #14 #15 #37 + BR #27 #28 #29 #38
        line(2, "$any", W, [5, 7, 0], 12),
      ],
    },
  ] satisfies TrendsFixture[],
  funnels: [
    {
      name: "3 steps, default 14-day window",
      query: { from: FROM, to: TO, steps: SIGNUP_FUNNEL },
      // P1 #3→#5→#7 (3000 s, 169800 s); P2 #10→#12→#13 (7200, 172800); P3 #17→#19→#20 (#18 is the
      // same ms; 172800.001, 3599.999); P4 1 step; P5 #25→#28→#29 (equal depth: earliest t1;
      // 608400, 86400); P6 #30→#32→#33 (later steps may pass `to`; 572340, 60); P7 1 step.
      expected: {
        overall: funnel([
          [7, 1, 1, null],
          [5, 5 / 7, 5 / 7, 1363740.001 / 5],
          [5, 5 / 7, 1, 432659.999 / 5],
        ]),
      },
    },
    {
      name: "2-day window: t1 + window included, +1 ms excluded, deepest chain wins",
      query: { from: FROM, to: TO, steps: SIGNUP_FUNNEL, windowMs: 2 * DAY },
      // P1: #7 is exactly t1 + 2d (in); P2: #13 is 2 h late (2 steps); P3: #19 is t1 + 2d + 1 ms
      // (1 step); P5: the #25 chain stops at 1, the #27 chain reaches 3 (3600 s, 86400 s).
      expected: {
        overall: funnel([
          [7, 1, 1, null],
          [3, 3 / 7, 3 / 7, (3000 + 7200 + 3600) / 3],
          [2, 2 / 7, 2 / 3, (169800 + 86400) / 2],
        ]),
      },
    },
    {
      name: "breakdown on the chosen first step",
      query: { from: FROM, to: TO, steps: SIGNUP_FUNNEL, breakdown: { field: "properties.plan" } },
      expected: {
        overall: funnel([
          [7, 1, 1, null],
          [5, 5 / 7, 5 / 7, 1363740.001 / 5],
          [5, 5 / 7, 1, 432659.999 / 5],
        ]),
        breakdown: [
          // P1 P3 P5 (#25 is the chosen first step) P7
          funnel(
            [
              [4, 1, 1, null],
              [3, 3 / 4, 3 / 4, (3000 + 172800.001 + 608400) / 3],
              [3, 3 / 4, 1, (169800 + 3599.999 + 86400) / 3],
            ],
            "free",
          ),
          // P2 P6
          funnel(
            [
              [2, 1, 1, null],
              [2, 1, 1, (7200 + 572340) / 2],
              [2, 1, 1, (172800 + 60) / 2],
            ],
            "pro",
          ),
          // P4
          funnel(
            [
              [1, 1, 1, null],
              [0, 0, 0, null],
              [0, 0, 0, null],
            ],
            "(none)",
          ),
        ],
      },
    },
    {
      name: "2-day window, breakdown limit 1 → $other",
      query: {
        from: FROM,
        to: TO,
        steps: SIGNUP_FUNNEL,
        windowMs: 2 * DAY,
        breakdown: { field: "properties.plan", limit: 1 },
      },
      // free: P1 (3) P3 (1) P7 (1); pro: P2 (2) P5 (#27, 3) P6 (1); (none): P4 (1).
      // free and pro tie at 3 → "free" first; the rest (pro + none) is $other (4).
      expected: {
        overall: funnel([
          [7, 1, 1, null],
          [3, 3 / 7, 3 / 7, 13800 / 3],
          [2, 2 / 7, 2 / 3, 256200 / 2],
        ]),
        breakdown: [
          funnel(
            [
              [4, 1, 1, null],
              [2, 2 / 4, 2 / 4, (7200 + 3600) / 2],
              [1, 1 / 4, 1 / 2, 86400],
            ],
            "$other",
          ),
          funnel(
            [
              [3, 1, 1, null],
              [1, 1 / 3, 1 / 3, 3000],
              [1, 1 / 3, 1, 169800],
            ],
            "free",
          ),
        ],
      },
    },
    {
      name: "unit: group (accounts)",
      query: { from: FROM, to: TO, steps: SIGNUP_FUNNEL, unit: "group" },
      // acme: #3→#5→#7 (3000, 169800); globex: #10 has no account, so #25→#28→#29 (608400, 86400)
      expected: {
        overall: funnel([
          [2, 1, 1, null],
          [2, 1, 1, (3000 + 608400) / 2],
          [2, 1, 1, (169800 + 86400) / 2],
        ]),
      },
    },
    {
      name: "step where",
      query: {
        from: FROM,
        to: TO,
        steps: [
          {
            event: "Signed Up",
            where: [
              {
                field: "properties.source",
                filter: { kind: "text", operator: "eq", value: "ads" },
              },
            ],
          },
          { event: "Purchased" },
        ],
      },
      // ads sign-ups: P1 #3→#7 (172800), P2 #10→#13 (180000), P4 (none), P6 #30→#33 (572400)
      expected: {
        overall: funnel(
          [
            [4, 1, 1, null],
            [3, 3 / 4, 3 / 4, (172800 + 180000 + 572400) / 3],
          ],
          undefined,
          ["Signed Up", "Purchased"],
        ),
      },
    },
  ] satisfies FunnelFixture[],
  retention: [
    {
      name: "weekly first-seen cohorts, any return event",
      query: { from: FROM, to: TO, interval: "week", periods: 3 },
      // W0: P1 P2 P4 P5 (P3 was first seen before the range); W2: P6 P7.
      // P1 returns W0 W1 W2; P2 W0 W1; P4 W0 W1; P5 W0 W1. P6 d14 and #33 (d21, past `to`); P7 d16.
      expected: {
        interval: "week",
        periods: 3,
        cohorts: [
          { at: W[0]!, size: 4, counts: [4, 4, 1] },
          { at: W[1]!, size: 0, counts: [0, 0, 0] },
          { at: W[2]!, size: 2, counts: [2, 1, 0] },
        ],
      },
    },
    {
      name: "daily startEvent / returnEvent cohorts",
      query: {
        from: FROM,
        to: "2026-03-05T00:00:00.000Z",
        interval: "day",
        periods: 3,
        startEvent: "Signed Up",
        returnEvent: "Purchased",
      },
      // entries: P1 d0 (#7 on d2), P2 d1 (#13 on d3), P3 d2 (#20 on d4)
      expected: {
        interval: "day",
        periods: 3,
        cohorts: [
          { at: DAYS[0]!, size: 1, counts: [0, 0, 1] },
          { at: DAYS[1]!, size: 1, counts: [0, 0, 1] },
          { at: DAYS[2]!, size: 1, counts: [0, 0, 1] },
        ],
      },
    },
    {
      name: "weekly startEvent cohorts, return at the entry millisecond counts",
      query: {
        from: FROM,
        to: TO,
        interval: "week",
        periods: 3,
        startEvent: "Signed Up",
        returnEvent: "Created Project",
      },
      // W0 entries P1 P2 P3 P4 P5: P1 #5 (k0) #9 (k2); P2 #12 (k0); P3 #18 (same ms, k0); P5 #28 (k1).
      // W2 entries P6 P7: P6 #32 (k0).
      expected: {
        interval: "week",
        periods: 3,
        cohorts: [
          { at: W[0]!, size: 5, counts: [3, 1, 1] },
          { at: W[1]!, size: 0, counts: [0, 0, 0] },
          { at: W[2]!, size: 2, counts: [1, 0, 0] },
        ],
      },
    },
    {
      name: "returns before the entry don't count",
      query: {
        from: FROM,
        to: TO,
        interval: "week",
        periods: 3,
        startEvent: "Purchased",
        returnEvent: "$page",
      },
      // entries: P1 #7 (d2), P2 #13 (d3), P3 #20 (d4) in W0; P5 #29 (d13) in W1; #33 is at `to`.
      // P1's W0 pages (#1 #4, d0) precede its entry; W1 pages: P1 #8, P2 #15, P3 #21.
      // P5's only page (#26, d6) precedes its entry (#38 is a screen).
      expected: {
        interval: "week",
        periods: 3,
        cohorts: [
          { at: W[0]!, size: 3, counts: [0, 3, 0] },
          { at: W[1]!, size: 1, counts: [0, 0, 0] },
          { at: W[2]!, size: 0, counts: [0, 0, 0] },
        ],
      },
    },
  ] satisfies RetentionFixture[],
};

const node = (step: number, event: string, count: number, dropOff: number): PathNode => ({
  step,
  event,
  count,
  dropOff,
});

const link = (step: number, from: string, to: string, count: number, avg: number): PathLink => ({
  step,
  from,
  to,
  count,
  avgSeconds: avg,
});

const SU = "Signed Up";
const CP = "Created Project";
const PU = "Purchased";
const PAGE = "$page";

/**
 * Person traits {@link loadCohortFixtures} sets (by final distinct id), and the accounts it adds
 * persons to: acme = P1 P3 P6, globex = P2 P5.
 */
const PERSON_TRAITS: Record<string, JsonObject> = {
  u1: { plan: "pro", seats: 5, email: "ada@example.com" },
  u2: { plan: "pro", seats: 12 },
  u3: { plan: "free", seats: "3" },
  u5: { plan: "free", beta: true },
  u6: { plan: "pro", beta: false },
  u7: { plan: "enterprise" },
};
const MEMBERSHIPS: Record<string, string[]> = { acme: ["u1", "u3", "u6"], globex: ["u2", "u5"] };

/**
 * The ADR 0016 fixtures over the same events (hand-computed; persons and weeks as in
 * {@link reportFixtures}). Load them with {@link loadCohortFixtures} (it adds person traits and
 * account memberships, which cohorts read).
 */
export const reportFixtures2 = {
  unorderedFunnels: [
    {
      name: "unordered, 14-day window: same-millisecond steps count, chains sorted by time",
      query: { from: FROM, to: TO, steps: SIGNUP_FUNNEL, order: "unordered" },
      // P1 #3 (SU) → #5 CP, #7 PU (3000, 169800); P2 #10 → #12, #13 (7200, 172800);
      // P3 #17 → #18 at the same ms (0), #20 (d4 09:00 − d2 08:00 = 176400); P4 1; P5 #25 →
      // #28, #29 (608400, 86400); P6 #30 → #32, #33 (572340, 60); P7 1.
      expected: {
        overall: funnel([
          [7, 1, 1, null],
          [5, 5 / 7, 5 / 7, (3000 + 7200 + 0 + 608400 + 572340) / 5],
          [5, 5 / 7, 1, (169800 + 172800 + 176400 + 86400 + 60) / 5],
        ]),
      },
    },
    {
      name: "unordered, 2-day window: any step anchors, the deepest anchor wins; breakdown on it",
      query: {
        from: FROM,
        to: TO,
        steps: SIGNUP_FUNNEL,
        order: "unordered",
        windowMs: 2 * DAY,
        breakdown: { field: "properties.plan" },
      },
      // P1 #3 (free): #5, #7 at exactly ta + 2d → 3 (3000, 169800). P2 #10 (pro): #12 only
      // (#13 is 2 h late) → 2 (7200). P3 #17 (free): #18 same ms → 2 (0). P4 #23 (none) → 1.
      // P5 #25 → 1, but #27 (pro): #28, #29 → 3 (3600, 86400). P6 #30 → 1, but #32 (CP, none):
      // #33 at d21 (past `to`, still in the window) → 2 (60). P7 #34 (free) → 1.
      expected: {
        overall: funnel([
          [7, 1, 1, null],
          [5, 5 / 7, 5 / 7, (3000 + 7200 + 0 + 3600 + 60) / 5],
          [2, 2 / 7, 2 / 5, (169800 + 86400) / 2],
        ]),
        breakdown: [
          // P1 P3 P7
          funnel(
            [
              [3, 1, 1, null],
              [2, 2 / 3, 2 / 3, (3000 + 0) / 2],
              [1, 1 / 3, 1 / 2, 169800],
            ],
            "free",
          ),
          // P4 P6 ("(none)" sorts before "pro" on the tie)
          funnel(
            [
              [2, 1, 1, null],
              [1, 1 / 2, 1 / 2, 60],
              [0, 0, 0, null],
            ],
            "(none)",
          ),
          // P2 P5
          funnel(
            [
              [2, 1, 1, null],
              [2, 1, 1, (7200 + 3600) / 2],
              [1, 1 / 2, 1 / 2, 86400],
            ],
            "pro",
          ),
        ],
      },
    },
    {
      name: "unordered by account: a later step may anchor",
      query: { from: FROM, to: TO, steps: SIGNUP_FUNNEL, order: "unordered", unit: "group" },
      // acme: #3 → #5, #7 (3000, 169800). globex (#10 has no account): the first anchor is CP
      // #12 (d1 16:00) → PU #13 (d3 16:00, 172800) → SU #25 (d5 10:00, 151200).
      expected: {
        overall: funnel([
          [2, 1, 1, null],
          [2, 1, 1, (3000 + 172800) / 2],
          [2, 1, 1, (169800 + 151200) / 2],
        ]),
      },
    },
  ] satisfies FunnelFixture[],
  paths: [
    {
      name: "after Signed Up, 3 steps, 1-day window",
      query: { from: FROM, to: TO, start: SU, steps: 3 },
      // P1 SU #3 → $page #4 (1200) → CP #5 (1800); P2 #10 → CP #12 (7200); P3 #17 → CP #18 (same
      // ms, larger id: 0); P4 #23 alone; P5 #25 → $page #26 (exactly +1 d: 86400); P6 #30 →
      // $page #31 (1800); P7 #34 → (bot #35) $page #36 (86400).
      expected: {
        direction: "after",
        units: 7,
        nodes: [node(0, SU, 7, 1), node(1, PAGE, 4, 3), node(1, CP, 2, 2), node(2, CP, 1, 0)],
        links: [
          link(0, SU, PAGE, 4, (1200 + 86400 + 1800 + 86400) / 4),
          link(0, SU, CP, 2, (7200 + 0) / 2),
          link(1, PAGE, CP, 1, 1800),
        ],
      },
    },
    {
      name: "before Purchased, 3 steps, 2-day window (the window bound is inclusive)",
      query: { from: FROM, to: TO, end: PU, steps: 3, windowMs: 2 * DAY },
      // P1 PU #7 (d2 09:10) ← CP #5 (169800) ← $page #4 (1800); P2 #13 ← CP #12 (exactly −2 d:
      // 172800); P3 #20 ← CP #19 (3599.999; #18 is out of the window); P5 #29 ← CP #28 (86400)
      // ← SU #27 (3600). P6's #33 is at `to` (not an anchor).
      expected: {
        direction: "before",
        units: 4,
        nodes: [node(0, PU, 4, 0), node(1, CP, 4, 2), node(2, PAGE, 1, 0), node(2, SU, 1, 0)],
        links: [
          link(0, PU, CP, 4, (169800 + 172800 + 3599.999 + 86400) / 4),
          link(1, CP, PAGE, 1, 1800),
          link(1, CP, SU, 1, 3600),
        ],
      },
    },
    {
      name: "collapseRepeats after Purchased, 7-day window",
      query: { from: FROM, to: TO, start: PU, steps: 3, windowMs: 7 * DAY, collapseRepeats: true },
      // P1 #7 → $page #8 (d7 12:00: 442200); P2 #13 → (#14 PU collapsed) $page #15 (496800) →
      // PU #37 (7200); P3 #20 → $page #21 (345600); P5 #29 alone; P6's #33 is at `to`.
      expected: {
        direction: "after",
        units: 4,
        nodes: [node(0, PU, 4, 1), node(1, PAGE, 3, 2), node(2, PU, 1, 0)],
        links: [link(0, PU, PAGE, 3, (442200 + 496800 + 345600) / 3), link(1, PAGE, PU, 1, 7200)],
      },
    },
    {
      name: "first event in range, limit 1 → $other (links summed)",
      query: { from: FROM, to: TO, steps: 2, limit: 1 },
      // P1 $page #1 → SU #3 (600); P2 SU #10 → CP #12 (7200); P3 SU #17 → CP #18 (0; #16 is
      // before `from`); P4 $page #22 → SU #23 (1800); P5 SU → $page (86400); P6 SU → $page (1800);
      // P7 SU → $page (86400). Step 0 keeps SU (5) over $page (2); step 1 keeps $page (3) over
      // CP (2) and SU (2).
      expected: {
        direction: "after",
        units: 7,
        nodes: [
          node(0, SU, 5, 0),
          node(0, "$other", 2, 0),
          node(1, "$other", 4, 0),
          node(1, PAGE, 3, 0),
        ],
        links: [
          link(0, SU, PAGE, 3, (86400 + 1800 + 86400) / 3),
          link(0, "$other", "$other", 2, (600 + 1800) / 2),
          link(0, SU, "$other", 2, (7200 + 0) / 2),
        ],
      },
    },
    {
      name: "by account",
      query: { from: FROM, to: TO, start: SU, steps: 2, unit: "group" },
      // acme: SU #3 → $page #4 (1200); globex: SU #25 (#10 has no account) → $page #26 (86400)
      expected: {
        direction: "after",
        units: 2,
        nodes: [node(0, SU, 2, 0), node(1, PAGE, 2, 0)],
        links: [link(0, SU, PAGE, 2, (1200 + 86400) / 2)],
      },
    },
    {
      name: "exclude and where",
      query: {
        from: FROM,
        to: TO,
        start: SU,
        steps: 2,
        exclude: [PAGE],
        where: [
          { field: "country", filter: { kind: "enum", operator: "inArray", values: ["US", "DE"] } },
        ],
      },
      // US / DE path events without pages: P1 SU #3 → CP #5 (3000); P2 SU #10 → CP #12 (7200);
      // P3 SU #17 → CP #18 (0); P6 SU #30 alone (#32 is 6 days later). P4, P5, P7: no country
      // or BR.
      expected: {
        direction: "after",
        units: 4,
        nodes: [node(0, SU, 4, 1), node(1, CP, 3, 0)],
        links: [link(0, SU, CP, 3, (3000 + 7200 + 0) / 3)],
      },
    },
  ] satisfies PathsFixture[],
  cohorts: [
    {
      name: "did Purchased (all history before asOf; asOf itself is excluded)",
      filter: { type: "did", event: PU },
      asOf: TO,
      // #7 P1, #13 #14 #37 P2, #20 P3, #29 P5; #33 (P6) is at asOf
      expected: ["u1", "u2", "u3", "u5"],
    },
    {
      name: "did Purchased at least twice",
      filter: { type: "did", event: PU, atLeast: 2 },
      asOf: TO,
      expected: ["u2"], // #13 #14 #37
    },
    {
      name: "did any activity within 7 days (bots ignored)",
      filter: { type: "did", event: "$any", within: 7 },
      asOf: TO,
      // [d14, d21): #9 P1, #30 #31 #32 P6, #34 #36 P7 (#35 is a bot)
      expected: ["u1", "u6", "u7"],
    },
    {
      name: "didNot any activity within 7 days",
      filter: { type: "didNot", event: "$any", within: 7 },
      asOf: TO,
      expected: ["a4", "u2", "u3", "u5"],
    },
    {
      name: "did within a window ending at an earlier asOf",
      filter: { type: "did", event: SU, within: 2 },
      asOf: "2026-03-04T12:00:00.000Z",
      // [d0 12:00, d2 12:00): #10 P2 (through u2-old), #17 P3; #3 is d0 09:10
      expected: ["u2", "u3"],
    },
    {
      name: "person traits: text eq",
      filter: {
        type: "traits",
        where: [{ field: "traits.plan", filter: { kind: "text", operator: "eq", value: "pro" } }],
      },
      asOf: TO,
      expected: ["u1", "u2", "u6"],
    },
    {
      name: "person traits: number gte does not coerce strings",
      filter: {
        type: "traits",
        where: [{ field: "traits.seats", filter: { kind: "number", operator: "gte", value: 5 } }],
      },
      asOf: TO,
      expected: ["u1", "u2"], // P3's seats is "3" (a string)
    },
    {
      name: "and(did with where, didNot)",
      filter: {
        type: "and",
        filters: [
          {
            type: "did",
            event: SU,
            where: [
              {
                field: "properties.source",
                filter: { kind: "text", operator: "eq", value: "ads" },
              },
            ],
          },
          { type: "didNot", event: PU },
        ],
      },
      asOf: TO,
      // ads sign-ups: P1 P2 P4 P6; purchasers: P1 P2 P3 P5
      expected: ["a4", "u6"],
    },
    {
      name: "or(traits boolean, did at least twice)",
      filter: {
        type: "or",
        filters: [
          {
            type: "traits",
            where: [
              { field: "traits.beta", filter: { kind: "boolean", operator: "eq", value: true } },
            ],
          },
          { type: "did", event: CP, atLeast: 2 },
        ],
      },
      asOf: TO,
      // beta: P5; Created Project twice: P1 (#5 #9), P3 (#18 #19)
      expected: ["u1", "u3", "u5"],
    },
    {
      name: "groupId keeps the account's members",
      filter: { type: "did", event: SU },
      asOf: TO,
      groupId: "globex",
      expected: ["u2", "u5"],
    },
  ] satisfies CohortFixture[],
  /** Reports restricted to a cohort (membership as of the query's `to`). */
  cohortTrends: [
    {
      name: "trends of purchasers",
      query: {
        from: FROM,
        to: TO,
        interval: "week",
        cohort: { type: "did", event: PU },
        series: [
          { event: "$any", math: "total" },
          { event: "$any", math: "uniques" },
        ],
      },
      // members P1 P2 P3 P5. P1: #1 #3 #4 #5 #7 | #8 | #9; P2: #10 #12 #13 | #14 #15 #37;
      // P3: #17 #18 #19 #20 | #21 (#16 is before `from`); P5: #25 #26 | #27 #28 #29 #38
      expected: [line(0, "$any", W, [14, 9, 1], 24), line(1, "$any", W, [4, 4, 1], 4)],
    },
  ] satisfies TrendsFixture[],
  cohortFunnels: [
    {
      name: "funnel of pro persons",
      query: {
        from: FROM,
        to: TO,
        steps: SIGNUP_FUNNEL,
        cohort: {
          type: "traits",
          where: [{ field: "traits.plan", filter: { kind: "text", operator: "eq", value: "pro" } }],
        },
      },
      // P1 (3000, 169800), P2 (7200, 172800), P6 (572340, 60)
      expected: {
        overall: funnel([
          [3, 1, 1, null],
          [3, 1, 1, (3000 + 7200 + 572340) / 3],
          [3, 1, 1, (169800 + 172800 + 60) / 3],
        ]),
      },
    },
  ] satisfies FunnelFixture[],
  cohortRetention: [
    {
      name: "retention of persons active in the 7 days before `to`",
      query: {
        from: FROM,
        to: TO,
        interval: "week",
        periods: 3,
        cohort: { type: "did", event: "$any", within: 7 },
      },
      // members P1 P6 P7: W0 keeps P1 (W0 W1 W2); W2 is P6 (W2, W3 via #33) and P7 (W2)
      expected: {
        interval: "week",
        periods: 3,
        cohorts: [
          { at: W[0]!, size: 1, counts: [1, 1, 1] },
          { at: W[1]!, size: 0, counts: [0, 0, 0] },
          { at: W[2]!, size: 2, counts: [2, 1, 0] },
        ],
      },
    },
  ] satisfies RetentionFixture[],
  cohortPaths: [
    {
      name: "paths of purchasers",
      query: { from: FROM, to: TO, start: SU, steps: 3, cohort: { type: "did", event: PU } },
      // the first paths case for P1 P2 P3 P5 only
      expected: {
        direction: "after",
        units: 4,
        nodes: [node(0, SU, 4, 0), node(1, PAGE, 2, 1), node(1, CP, 2, 2), node(2, CP, 1, 0)],
        links: [
          link(0, SU, PAGE, 2, (1200 + 86400) / 2),
          link(0, SU, CP, 2, (7200 + 0) / 2),
          link(1, PAGE, CP, 1, 1800),
        ],
      },
    },
  ] satisfies PathsFixture[],
};

/**
 * {@link loadReportFixtures}, then the person traits and account memberships the cohort
 * fixtures read (see {@link reportFixtures2}). Returns the person id of each final distinct id.
 */
export async function loadCohortFixtures(
  store: EventStore,
  project: string,
): Promise<Record<string, string>> {
  const ids = await loadReportFixtures(store, project);
  for (const [d, traits] of Object.entries(PERSON_TRAITS)) {
    await store.updatePerson(project, ids[d]!, { set: traits });
  }
  for (const [group, members] of Object.entries(MEMBERSHIPS)) {
    await store.upsertGroup(project, group, { seenAt: D0 });
    for (const d of members) await store.addGroupMember(project, group, ids[d]!, D0);
  }
  return ids;
}

/**
 * Load the fixtures into `store` under `project` the way the engine would: insert the events,
 * then for every event in time order `ensurePerson` + `updatePerson({ seenAt })`, then apply
 * {@link reportFixtures}`.merges`. Returns the person id of each final distinct id.
 */
export async function loadReportFixtures(
  store: EventStore,
  project: string,
): Promise<Record<string, string>> {
  const events = reportFixtures.events(project);
  await store.insertEvents(events);
  for (const e of [...events].sort((a, b) => a.timestamp - b.timestamp)) {
    const { personId } = await store.ensurePerson(project, e.distinctId, e.timestamp);
    await store.updatePerson(project, personId, { seenAt: e.timestamp });
  }
  for (const [from, into] of reportFixtures.merges) {
    const ids = await store.resolve(project, [from, into]);
    await store.mergePersons(project, ids.get(from)!, ids.get(into)!);
  }
  const all = await store.resolve(project, ["u1", "u2", "u3", "a4", "u5", "u6", "u7"]);
  return Object.fromEntries(all);
}

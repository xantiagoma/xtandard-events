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
  EventStore,
  FunnelLine,
  FunnelQuery,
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

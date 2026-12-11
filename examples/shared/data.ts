/**
 * The dataset every example sends: a small product's first week, as Segment messages — anonymous
 * page views, sign-ups that identify the visitor, accounts (Segment groups), purchases and a
 * return visit. Timestamps are relative to `START` (a Monday, UTC), so the reports have fixed
 * answers whatever day the demo runs.
 */

/** Monday 2026-03-02, 00:00 UTC. */
export const START = Date.UTC(2026, 2, 2);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const at = (day: number, hour: number) => new Date(START + day * DAY + hour * HOUR).toISOString();

/** The project and write key the examples use. */
export const PROJECT = "default";
export const WRITE_KEY = "wk_example_write_key_000000000000";

/** A report range covering the dataset: two weeks from `START`. */
export const RANGE = {
  from: new Date(START).toISOString(),
  to: new Date(START + 14 * DAY).toISOString(),
};

/**
 * Three visitors: Ana (anonymous first, signs up, joins Acme, buys twice, comes back next week),
 * Ben (signs up into Acme, never buys) and Cleo (signs up into Globex, buys). One bot page view.
 *
 * Expected: 3 sign-ups; funnel Signed Up → Order Completed = [3, 2]; 2 accounts; Ana's timeline
 * includes her anonymous page view.
 */
export const MESSAGES: Record<string, unknown>[] = [
  { type: "page", messageId: "m01", anonymousId: "anon-ana", name: "Pricing", timestamp: at(0, 9) },
  {
    type: "identify",
    messageId: "m02",
    anonymousId: "anon-ana",
    userId: "ana",
    traits: { email: "ana@example.com", name: "Ana" },
    timestamp: at(0, 10),
  },
  {
    type: "group",
    messageId: "m03",
    userId: "ana",
    groupId: "acme",
    traits: { name: "Acme Inc.", plan: "pro" },
    timestamp: at(0, 10),
  },
  {
    type: "track",
    messageId: "m04",
    userId: "ana",
    event: "Signed Up",
    properties: { plan: "pro" },
    timestamp: at(0, 10),
  },
  {
    type: "track",
    messageId: "m05",
    userId: "ana",
    event: "Order Completed",
    properties: { total: 30, currency: "USD" },
    timestamp: at(1, 12),
  },
  {
    type: "group",
    messageId: "m06",
    userId: "ben",
    groupId: "acme",
    traits: { name: "Acme Inc." },
    timestamp: at(0, 14),
  },
  {
    type: "track",
    messageId: "m07",
    userId: "ben",
    event: "Signed Up",
    properties: { plan: "free" },
    timestamp: at(0, 14),
  },
  {
    type: "group",
    messageId: "m08",
    userId: "cleo",
    groupId: "globex",
    traits: { name: "Globex", plan: "free" },
    timestamp: at(2, 8),
  },
  {
    type: "track",
    messageId: "m09",
    userId: "cleo",
    event: "Signed Up",
    properties: { plan: "free" },
    timestamp: at(2, 8),
  },
  {
    type: "track",
    messageId: "m10",
    userId: "cleo",
    event: "Order Completed",
    properties: { total: 50, currency: "USD" },
    timestamp: at(3, 9),
  },
  {
    type: "track",
    messageId: "m11",
    userId: "ana",
    event: "Order Completed",
    properties: { total: 20, currency: "USD" },
    timestamp: at(8, 11),
  },
  { type: "page", messageId: "m12", userId: "ben", name: "Dashboard", timestamp: at(9, 15) },
];

/** What the reports over {@link MESSAGES} must say. */
export const EXPECTED = {
  signUps: 3,
  funnel: [3, 2],
  revenue: 100,
  accounts: ["acme", "globex"],
  /** Weekly retention of the week-1 cohort: all 3 in week 0, Ana and Ben back in week 1. */
  retention: [3, 2],
};

// REPORTS: every example, and README "Reports" / "Identity".
import { cohort } from "@xtandard/events";
import { events } from "./store.ts";

// Trends
const result = await events.query.trends({
  project: "default",
  from: "2026-03-02",
  to: "2026-03-05",
  interval: "day",
  series: [
    { event: "Signed Up", math: "total" },
    { event: "Purchased", math: "sum", property: "properties.amount" },
  ],
});
result.lines.map((line) => [line.label, line.total, line.buckets.map((b) => b.value)]);

await events.query.trends({
  project: "default",
  from: "2026-03-02",
  to: "2026-03-23",
  interval: "week",
  series: [{ event: "$any", math: "uniques" }],
});

await events.query.trends({
  project: "default",
  from: "2026-03-02",
  to: "2026-03-09",
  interval: "week",
  series: [{ event: "Signed Up", math: "total" }],
  breakdown: { field: "properties.plan" },
});

// Funnels
const funnel = await events.query.funnel({
  project: "default",
  from: "2026-03-01",
  to: "2026-04-01",
  steps: [{ event: "Signed Up" }, { event: "Purchased" }],
  // windowMs: 14 * 86_400_000 (default)
});
funnel.overall.steps.map((s) => [s.label, s.count, s.conversion, s.avgSecondsFromPrevious]);

// Retention
await events.query.retention({
  project: "default",
  from: "2026-03-02",
  to: "2026-03-16",
  interval: "week",
  periods: 3,
});

// Funnels in any order (ADR 0016)
await events.query.funnel({
  project: "default",
  from: "2026-03-01",
  to: "2026-04-01",
  steps: [{ event: "Purchased" }, { event: "Signed Up" }],
  order: "unordered",
});

// Saved cohorts (ADR 0016)
const buyers = await events.cohorts.create("default", {
  name: "Repeat buyers",
  filter: cohort.did("Purchased", { atLeast: 2 }),
});
await events.cohorts.count("default", buyers.id);
await events.cohorts.members("default", buyers.id);
await events.query.trends({
  project: "default",
  from: "2026-03-01",
  to: "2026-04-01",
  interval: "week",
  series: [{ event: "Purchased", math: "total" }],
  cohort: buyers.id,
});
await events.cohorts.create("default", {
  name: "Pro, quiet this month",
  filter: cohort.and(
    cohort.traits([
      { field: "traits.plan", filter: { kind: "text", operator: "eq", value: "pro" } },
    ]),
    cohort.didNot("$any", { within: 30 }),
  ),
});

// Paths (ADR 0016)
const flow = await events.query.paths({
  project: "default",
  from: "2026-03-01",
  to: "2026-04-01",
  end: "Purchased",
  steps: 3,
  windowMs: 30 * 86_400_000,
});
flow.links.map((l) => [l.step, l.from, l.to, l.count, l.avgSeconds]);

// Timelines
const ana = await events.persons.byDistinctId("default", "ana");
const page = await events.persons.timeline({ project: "default", personId: ana!.id, limit: 50 });
await events.persons.timeline({ project: "default", personId: ana!.id, cursor: page.next! });
await events.groups.timeline({ project: "default", groupId: "acme" });

// Live stream: poll with `next`
let cursor = "";
const live = await events.query.events({ project: "default", after: cursor });
cursor = live.next ?? cursor;

// Pickers
await events.query.eventNames("default");
await events.query.propertyKeys("default", "Signed Up");

// README "Reports"
await events.query.trends({
  project: "default",
  from: "2026-12-01",
  to: "2026-12-15",
  interval: "day",
  series: [{ event: "$any", math: "uniques" }],
  breakdown: { field: "properties.plan" },
});
await events.query.retention({
  project: "default",
  from: "2026-12-01",
  to: "2027-01-01",
  interval: "week",
  startEvent: "Signed Up",
});

// Time zones (ADR 0014)
await events.projects.update("default", { timezone: "America/New_York" });
await events.query.trends({
  project: "default",
  from: "2026-03-07T00:00:00-05:00",
  to: "2026-03-10T00:00:00-04:00",
  interval: "day",
  timeZone: "America/New_York",
  series: [{ event: "$any", math: "total" }],
});

// README "Identity"
await events.page({ anonymousId: "a1", name: "Pricing" }); // an anonymous visitor
await events.identify({ anonymousId: "a1", userId: "u1", traits: { email: "ana@example.com" } });
await events.group({ userId: "u1", groupId: "acme", traits: { name: "Acme Inc." } });

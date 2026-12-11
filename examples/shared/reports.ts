/**
 * The engine-level scenario: ingest {@link MESSAGES}, then check every report against
 * {@link EXPECTED}. The postgres, ecosystem and segment examples run it.
 */
import type { Events } from "@xtandard/events";
import { equal, info, step } from "./demo-kit.ts";
import { EXPECTED, MESSAGES, PROJECT, RANGE } from "./data.ts";

/** Ingest the dataset in-process (the HTTP examples send it over the wire instead). */
export async function ingestDataset(events: Events): Promise<void> {
  step("Ingest a week of Segment messages");
  const result = await events.ingest(MESSAGES, { project: PROJECT });
  equal(result.accepted, MESSAGES.length, "every message accepted");
}

/** Check trends, funnels, retention, accounts and a timeline against the expected numbers. */
export async function checkReports(events: Events): Promise<void> {
  step("Trends: sign-ups and revenue");
  const trends = await events.query.trends({
    project: PROJECT,
    ...RANGE,
    interval: "week",
    series: [
      { event: "Signed Up", math: "total" },
      { event: "Order Completed", math: "sum", property: "properties.total" },
    ],
  });
  equal(trends.lines[0]!.total, EXPECTED.signUps, "sign-ups");
  equal(trends.lines[1]!.total, EXPECTED.revenue, "revenue");

  step("Funnel: Signed Up → Order Completed");
  const funnel = await events.query.funnel({
    project: PROJECT,
    ...RANGE,
    steps: [{ event: "Signed Up" }, { event: "Order Completed" }],
  });
  equal(
    funnel.overall.steps.map((s) => s.count),
    EXPECTED.funnel,
    "persons per step",
  );
  info("conversion", funnel.overall.steps[1]!.conversion);

  step("Retention: weekly, by first seen");
  const retention = await events.query.retention({
    project: PROJECT,
    from: RANGE.from,
    to: RANGE.to,
    interval: "week",
    periods: 2,
  });
  equal(retention.cohorts[0]!.counts, EXPECTED.retention, "week-1 cohort");

  step("Accounts and a person's timeline");
  const accounts = await events.groups.list({ project: PROJECT });
  equal(accounts.items.map((g) => g.id).sort(), EXPECTED.accounts, "accounts");
  const ana = await events.persons.byDistinctId(PROJECT, "ana");
  const timeline = await events.persons.timeline({ project: PROJECT, personId: ana!.id });
  equal(
    timeline.items.at(-1)?.distinctId,
    "anon-ana",
    "Ana's timeline starts with her anonymous page view",
  );
}

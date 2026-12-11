/**
 * The official Segment Node SDK, `@segment/analytics-node`, pointed at your own server: only
 * `host` and `path` change. Starts a Bun.serve with the panel on a free port, sends a sign-up
 * story through the SDK, flushes, and reads it back.
 *
 *   bun run demo     # or, from the repo root: bun run examples:segment-node --demo
 */
import { Analytics } from "@segment/analytics-node";
import { eventsPanel } from "@xtandard/events/bun";
import { createExampleEvents, panelOptions } from "../../shared/app.ts";
import { PROJECT, WRITE_KEY } from "../../shared/data.ts";
import { equal, info, runDemo, step } from "../../shared/demo-kit.ts";

runDemo("@segment/analytics-node × @xtandard/events", async () => {
  const events = createExampleEvents();
  const panel = eventsPanel(panelOptions(events));
  const server = Bun.serve({ port: 0, routes: { "/events/*": panel.fetch } });

  step("Point the SDK at your server");
  const analytics = new Analytics({
    writeKey: WRITE_KEY,
    host: server.url.origin,
    path: "/events/v1/batch", // the SDK resolves `path` against `host`: the mount goes here
    flushInterval: 100,
  });
  info("host", `${server.url.origin}/events/v1/batch`);

  step("A sign-up story, as your backend would send it");
  const anonymousId = "anon-dan";
  analytics.page({ anonymousId, name: "Pricing" });
  analytics.identify({ anonymousId, userId: "dan", traits: { email: "dan@example.com" } });
  analytics.group({ userId: "dan", groupId: "initech", traits: { name: "Initech" } });
  analytics.track({
    userId: "dan",
    event: "Signed Up",
    properties: { plan: "pro" },
    context: { groupId: "initech" },
  });
  analytics.track({
    userId: "dan",
    event: "Order Completed",
    properties: { revenue: 49 },
    context: { groupId: "initech" },
  });
  await analytics.closeAndFlush();
  await events.flush();

  step("Stored, identity resolved");
  const dan = await events.persons.byDistinctId(PROJECT, "anon-dan");
  equal(dan?.distinctIds.toSorted(), ["anon-dan", "dan"], "the anonymous visitor is Dan");
  const timeline = await events.persons.timeline({ project: PROJECT, personId: dan!.id });
  equal(
    timeline.items.map((e) => e.event).toReversed(),
    ["$page", "$identify", "$group", "Signed Up", "Order Completed"],
    "Dan's timeline, page view first",
  );
  const account = await events.groups.get(PROJECT, "initech");
  equal(account?.traits.name, "Initech", "the account and its traits");

  await server.stop(true);
  await events.close();
});

/**
 * Non-interactive demo: serves the page, then replays what analytics.js does in the browser —
 * fetch its settings from `cdnURL`, then POST a page view and a track to the `apiHost` they name,
 * `text/plain` with the write key in the body (no preflight), as the browser does. The real
 * analytics.js in Chromium is covered by the repo's Playwright suite (e2e/segment-browser.spec.ts).
 *
 *   bun run demo     # or, from the repo root: bun run examples:browser --demo
 */
import { equal, ok, runDemo, step } from "../../shared/demo-kit.ts";
import { PROJECT, WRITE_KEY } from "../../shared/data.ts";
import { createApp } from "./app.ts";

runDemo("analytics.js × @xtandard/events", async () => {
  const { routes, events } = createApp();
  const server = Bun.serve({ port: 0, routes, development: false });
  try {
    step("The page bundles analytics.js");
    const html = await (await fetch(server.url)).text();
    const script = /<script[^>]+src="([^"]+)"/.exec(html)?.[1];
    ok(script, "the page links its bundle");
    equal((await fetch(new URL(script, server.url))).status, 200, "the bundle is served");

    step("Settings from cdnURL");
    const cdnURL = new URL("/events", server.url).href;
    const settings = (await (
      await fetch(`${cdnURL}/v1/projects/${WRITE_KEY}/settings`)
    ).json()) as { integrations: Record<string, { apiHost: string; protocol?: string }> };
    const { apiHost } = settings.integrations["Segment.io"]!;
    equal(apiHost, `${server.url.host}/events/v1`, "apiHost = this server's mount");

    step("Events, as the browser sends them");
    const send = (path: string, body: object) =>
      fetch(`${server.url.protocol}//${apiHost}/${path}`, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: JSON.stringify({ writeKey: WRITE_KEY, anonymousId: "anon-web", ...body }),
      });
    equal((await send("p", { type: "page", name: "Pricing" })).status, 200, "POST …/v1/p");
    equal(
      (await send("t", { type: "track", event: "Signed Up", properties: { plan: "free" } })).status,
      200,
      "POST …/v1/t",
    );
    await events.flush();
    const visitor = await events.persons.byDistinctId(PROJECT, "anon-web");
    const timeline = await events.persons.timeline({ project: PROJECT, personId: visitor!.id });
    equal(
      timeline.items.map((e) => e.event).toReversed(),
      ["$page", "Signed Up"],
      "stored for the anonymous visitor",
    );
  } finally {
    await server.stop(true);
    await events.close();
  }
});

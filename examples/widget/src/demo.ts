/**
 * Non-interactive demo: the host page is served and bundled, the host's token route mints a token
 * scoped to Acme, and that token reads Acme's numbers only — what the widget does in the browser.
 *
 *   bun run demo     # or, from the repo root: bun run examples:widget --demo
 */
import { call, equal, info, ok, runDemo, step } from "../../shared/demo-kit.ts";
import { EXPECTED, PROJECT, RANGE } from "../../shared/data.ts";
import { ingestDataset } from "../../shared/reports.ts";
import { createApp, EMBED_BUILT } from "./app.ts";

runDemo("The per-tenant widget × @xtandard/events", async () => {
  const { routes, events } = createApp();
  await ingestDataset(events);
  const server = Bun.serve({ port: 0, routes, development: false });
  const fetchIt = (req: Request) => {
    const url = new URL(req.url);
    return fetch(new Request(new URL(url.pathname + url.search, server.url), req));
  };
  try {
    step("The host page and its bundle");
    if (EMBED_BUILT) {
      const html = await (await fetch(server.url)).text();
      const script = /<script[^>]+src="([^"]+)"/.exec(html)?.[1];
      ok(script, "the page links its bundled script");
      const bundle = await fetch(new URL(script, server.url));
      equal(bundle.status, 200, "the bundle (app + EventsWidget) is served");
    } else {
      info("skipped", "no dist/ — `bun run build` at the repo root to bundle the page");
    }

    step("The host mints a token for the signed-in user's account");
    const { body } = await call<{ token: string }>(fetchIt, "GET", "/api/analytics-token");
    ok(body.token.startsWith("evt_"), "an evt_ viewer token");
    const bearer = { authorization: `Bearer ${body.token}` };

    step("What the widget reads with it");
    const trends = await call<{ lines: { total: number }[] }>(
      fetchIt,
      "POST",
      `/events/api/projects/${PROJECT}/trends`,
      {
        body: { ...RANGE, interval: "week", series: [{ event: "Signed Up", math: "total" }] },
        headers: bearer,
      },
    );
    equal(trends.status, 200, "POST …/trends with the token");
    equal(trends.body.lines[0]!.total, 2, `Acme's sign-ups (of ${EXPECTED.signUps} in all)`);
    const persons = await call(fetchIt, "DELETE", `/events/api/projects/${PROJECT}/persons/x`, {
      headers: bearer,
    });
    equal(persons.status, 403, "read-only: no erasing");
  } finally {
    await server.stop(true);
    await events.close();
  }
});

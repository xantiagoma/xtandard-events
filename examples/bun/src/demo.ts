/**
 * Non-interactive demo: the shared HTTP scenario against a real Bun.serve on a free port.
 *
 *   bun run demo     # or, from the repo root: bun run examples:bun --demo
 */
import { runDemo } from "../../shared/demo-kit.ts";
import { runAdapterScenario } from "../../shared/scenario.ts";
import { createApp } from "./app.ts";

runDemo("Bun.serve × @xtandard/events", async () => {
  const { routes, events } = createApp();
  const server = Bun.serve({ port: 0, routes });
  try {
    await runAdapterScenario((req) => {
      const url = new URL(req.url);
      return fetch(new Request(new URL(url.pathname + url.search, server.url), req));
    });
  } finally {
    await server.stop(true);
    await events.close();
  }
});

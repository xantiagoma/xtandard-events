/**
 * Non-interactive demo: the shared HTTP scenario against a real Express server on a free port.
 *
 *   bun run demo     # or, from the repo root: bun run examples:express --demo
 */
import type { AddressInfo } from "node:net";
import { runDemo } from "../../shared/demo-kit.ts";
import { runAdapterScenario } from "../../shared/scenario.ts";
import { createApp } from "./app.ts";

runDemo("Express × @xtandard/events", async () => {
  const { app, events } = createApp();
  const server = app.listen(0);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  try {
    await runAdapterScenario((req) => {
      const url = new URL(req.url);
      return fetch(new Request(new URL(url.pathname + url.search, base), req));
    });
  } finally {
    server.close();
    await events.close();
  }
});

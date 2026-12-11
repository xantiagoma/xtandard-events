/**
 * Non-interactive demo: the shared HTTP scenario against `app.fetch` in-process.
 *
 *   bun run demo     # or, from the repo root: bun run examples:hono --demo
 */
import { runDemo } from "../../shared/demo-kit.ts";
import { runAdapterScenario } from "../../shared/scenario.ts";
import { createApp } from "./app.ts";

runDemo("Hono × @xtandard/events", async () => {
  const { app, events } = createApp();
  await runAdapterScenario((req) => app.fetch(req));
  await events.close();
});

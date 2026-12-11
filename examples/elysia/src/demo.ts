/**
 * Non-interactive demo: the shared HTTP scenario against `app.handle` in-process.
 *
 *   bun run demo     # or, from the repo root: bun run examples:elysia --demo
 */
import { equal, runDemo, step } from "../../shared/demo-kit.ts";
import { runAdapterScenario } from "../../shared/scenario.ts";
import { createApp } from "./app.ts";

runDemo("Elysia × @xtandard/events", async () => {
  const { app, events } = createApp();
  await runAdapterScenario((req) => app.handle(req));

  step("Your own route tracks through the decorated engine");
  const res = await app.handle(new Request("http://localhost/signup", { method: "POST" }));
  equal(res.status, 200, "POST /signup");
  const person = await events.persons.byDistinctId("default", "u-new");
  equal(person?.distinctIds, ["u-new"], "u-new tracked");
  await events.close();
});

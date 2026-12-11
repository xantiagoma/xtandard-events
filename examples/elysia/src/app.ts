/** Elysia × @xtandard/events: the `eventsElysia` plugin (the engine is decorated as `events`). */
import { Elysia } from "elysia";
import { eventsElysia } from "@xtandard/events/elysia";
import { createExampleEvents, panelOptions } from "../../shared/app.ts";

export function createApp(events = createExampleEvents()) {
  const app = new Elysia()
    .use(eventsElysia({ prefix: "/events", ...panelOptions(events) }))
    .get("/", () => "Your app. Analytics at /events (admin / admin).")
    // Your own route, tracking through the decorated engine:
    .post("/signup", async ({ events: engine }) => {
      await engine.track({ userId: "u-new", event: "Signed Up" });
      return { ok: true };
    });
  return { app, events };
}

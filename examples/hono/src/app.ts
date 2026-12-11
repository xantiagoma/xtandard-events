/** Hono × @xtandard/events: `app.route("/events", eventsPanel(…))`. */
import { Hono } from "hono";
import { eventsPanel } from "@xtandard/events/hono";
import { createExampleEvents, panelOptions } from "../../shared/app.ts";

export function createApp(events = createExampleEvents()) {
  const app = new Hono();
  app.get("/", (c) => c.text("Your app. Analytics at /events (admin / admin)."));
  app.route("/events", eventsPanel(panelOptions(events)));
  return { app, events };
}

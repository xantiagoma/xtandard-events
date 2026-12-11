/** Express × @xtandard/events: `app.use("/events", eventsPanel(…))`, before any body parser. */
import express from "express";
import { eventsPanel } from "@xtandard/events/express";
import { createExampleEvents, panelOptions } from "../../shared/app.ts";

export function createApp(events = createExampleEvents()) {
  const app = express();
  app.use("/events", eventsPanel(panelOptions(events)));
  app.use(express.json()); // your own routes' parser, after the panel
  app.get("/", (_req, res) => {
    res.send("Your app. Analytics at /events (admin / admin).");
  });
  return { app, events };
}

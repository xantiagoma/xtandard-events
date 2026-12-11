/** Bun.serve × @xtandard/events: the panel next to your own routes. */
import { eventsPanel } from "@xtandard/events/bun";
import { createExampleEvents, panelOptions } from "../../shared/app.ts";

export function createApp(events = createExampleEvents()) {
  const panel = eventsPanel(panelOptions(events));
  return {
    events,
    panel,
    routes: {
      "/": () => new Response("Your app. Analytics at /events (admin / admin)."),
      "/events": panel.fetch,
      "/events/*": panel.fetch,
    },
  };
}

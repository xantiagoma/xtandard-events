/** The page (an HTML import: Bun bundles analytics.js into it) and the panel at /events. */
import { eventsPanel } from "@xtandard/events/bun";
import { createExampleEvents, panelOptions } from "../../shared/app.ts";
import page from "./index.html";

export function createApp(events = createExampleEvents()) {
  const panel = eventsPanel(panelOptions(events));
  return {
    events,
    routes: { "/": page, "/events": panel.fetch, "/events/*": panel.fetch },
  };
}

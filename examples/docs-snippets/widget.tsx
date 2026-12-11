// GETTING_STARTED "7. Give each customer their own analytics", WIDGET.
import { createViewerToken } from "@xtandard/events";
import { EventsWidget } from "@xtandard/events/react/embed";
import "@xtandard/events/react/styles.css";

const token = await createViewerToken(process.env.EVENTS_VIEWER_SECRET!, {
  project: "default",
  group: "acme", // the signed-in customer's account: only its events
  expiresIn: "1h",
});

export const widget = <EventsWidget apiBaseUrl="/events" token={token} />;

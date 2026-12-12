/**
 * `@xtandard/events/react/embed` next to root types: its declarations must resolve (no `any`) and
 * share the package's types instead of shipping copies.
 *
 * @module
 */

import { createViewerToken } from "@xtandard/events";
import {
  EventsDashboard,
  EventsWidget,
  setApiBase,
  type EventsWidgetProps,
  type FetchLike,
} from "@xtandard/events/react/embed";
import type { IsAny } from "./engine.ts";

const fetchLike: FetchLike = (input, init) => fetch(input, init);
setApiBase("/events");

export async function widget(): Promise<React.ReactElement> {
  const token = await createViewerToken("a-long-enough-viewer-secret", { project: "default" });
  const props: EventsWidgetProps = { apiBaseUrl: "/events", token, fetch: fetchLike };
  return <EventsWidget {...props} theme="inherit" />;
}

export const dashboard = <EventsDashboard apiBaseUrl="/events" routing="hash" />;

const notAny: IsAny<EventsWidgetProps> = false;
export { notAny };
// @ts-expect-error — the widget needs a token.
export const missing = <EventsWidget apiBaseUrl="/events" />;

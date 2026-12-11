/**
 * One engine and one panel per process. Next.js re-evaluates modules on every hot reload in dev,
 * so the instance is kept on `globalThis` — never build the engine per request.
 */
import { eventsPanel } from "@xtandard/events/next";
import { createExampleEvents, panelOptions } from "../../shared/app.ts";

function createInstance() {
  // Memory store keeps the example self-contained; use the Drizzle Postgres store in production.
  const events = createExampleEvents();
  const panel = eventsPanel({
    ...panelOptions(events), // basePath "/events" = the catch-all route's mount
    trustProxy: true, // route handlers have no socket: take the client IP from your proxy
  });
  return { events, panel };
}

const store = globalThis as unknown as { __events?: ReturnType<typeof createInstance> };
const instance = (store.__events ??= createInstance());

export const events = instance.events;
export const panel = instance.panel;

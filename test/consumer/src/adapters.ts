/**
 * Root-created engines passed into `eventsPanel({ events })` from every adapter entry. Fails with
 * "Two different types with this name exist" when an entry ships its own copy of the engine types.
 *
 * @module
 */

import type { Events } from "@xtandard/events";
import { eventsPanel as bunPanel } from "@xtandard/events/bun";
import { eventsElysia, eventsPanel as elysiaPanel } from "@xtandard/events/elysia";
import { eventsPanel as expressPanel } from "@xtandard/events/express";
import { eventsPanel as honoPanel } from "@xtandard/events/hono";
import { eventsPanel as nextPanel, toNextHandler } from "@xtandard/events/next";
import { events, typed, type IsAny } from "./engine.ts";

// The engine comes back out as the root's type, not a copy.
export const engines: Events[] = [
  bunPanel({ events }).events,
  elysiaPanel({ events }).events,
  expressPanel({ events }).events,
  honoPanel({ events }).events,
  nextPanel({ events }).events,
];
export const typedEngines: Array<typeof typed> = [
  bunPanel({ events: typed }).events,
  elysiaPanel({ events: typed }).events,
  expressPanel({ events: typed }).events,
  honoPanel({ events: typed }).events,
  nextPanel({ events: typed }).events,
];
export const plugin = eventsElysia({ events: typed, prefix: "/events" });
export const routes = toNextHandler(nextPanel({ events, basePath: "/api/events" }));

// The options are really typed (an unresolved declaration would make them `any`).
const notAny: IsAny<Parameters<typeof honoPanel>[0]> = false;
export { notAny };
// @ts-expect-error — `events` must be an engine.
bunPanel({ events: 42 });

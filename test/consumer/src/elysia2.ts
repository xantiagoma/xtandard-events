/**
 * Root-created engines passed into `@xtandard/events/elysia2` (checked with `elysia` = Elysia 2).
 *
 * @module
 */

import type { Events } from "@xtandard/events";
import { eventsElysia, eventsPanel } from "@xtandard/events/elysia2";
import { Elysia } from "elysia";
import { events, typed, type IsAny } from "./engine.ts";

const panel = eventsPanel({ events, basePath: "/events" });
export const engine: Events = panel.events;
export const typedEngine: typeof typed = eventsPanel({ events: typed }).events;
export const app = new Elysia()
  .mount("/events", panel)
  .use(eventsElysia({ events: typed, prefix: "/typed" }));

const notAny: IsAny<Parameters<typeof eventsPanel>[0]> = false;
export { notAny };
// @ts-expect-error — `events` must be an engine.
eventsPanel({ events: 42 });

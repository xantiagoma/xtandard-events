/**
 * Elysia **1.x** adapter. Two pieces:
 *
 * 1. {@link eventsPanel}: a web-standard handler for `Elysia.mount(path, handler)`.
 *
 *    ```ts
 *    new Elysia().mount("/events", eventsPanel({ events, basePath: "/events" }));
 *    ```
 *
 * 2. {@link eventsElysia}: a plugin serving ingest, the API and the panel under `prefix`, with the
 *    socket IP from Elysia's `server` and the raw body (`parse: "none"`); the engine is decorated
 *    as `events`.
 *
 *    ```ts
 *    new Elysia().use(eventsElysia({ prefix: "/events", events })).listen(3000);
 *    ```
 *
 * Elysia 1.x only; for Elysia 2.x import from `@xtandard/events/elysia2`.
 *
 * @module
 */

import { Elysia } from "elysia";
import type { Catalog } from "../catalog.ts";
import {
  createElysiaPass,
  eventsPanel,
  type ElysiaEventsHandler,
  type ElysiaPassContext,
  type EventsElysiaOptions,
} from "./elysia-shared.ts";

export { eventsPanel };
export type { ElysiaEventsHandler, ElysiaPassContext, EventsElysiaOptions };

/** The plugin {@link eventsElysia} returns. */
export type EventsElysiaPlugin = ReturnType<typeof eventsElysiaRoutes>;

/** An Elysia plugin serving `@xtandard/events` (ingest, API, panel) under `prefix`. */
export function eventsElysia<C extends Catalog | undefined = Catalog | undefined>(
  options: EventsElysiaOptions<C>,
): EventsElysiaPlugin {
  return eventsElysiaRoutes(options as EventsElysiaOptions);
}

/** @internal */
function eventsElysiaRoutes(options: EventsElysiaOptions) {
  const { prefix, handler, pass } = createElysiaPass(options);
  const hook = { parse: "none" as const };
  return new Elysia({ prefix, name: "xtandard-events", seed: prefix })
    .decorate("events", handler.events)
    .all("/", (ctx) => pass(ctx as unknown as ElysiaPassContext), hook)
    .all("/*", (ctx) => pass(ctx as unknown as ElysiaPassContext), hook);
}

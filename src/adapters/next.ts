/**
 * Next.js (App Router) adapter. No `next` import: route handlers are web `Request` → `Response`.
 * Route handlers have no socket address, so set `trustProxy: true` behind Vercel or your proxy
 * (they set `X-Forwarded-For` / `X-Real-IP`); otherwise events carry no IP.
 *
 * ```ts
 * // lib/events.ts
 * export const panel = eventsPanel({ events, basePath: "/events", trustProxy: true });
 *
 * // app/events/[[...path]]/route.ts
 * export const { GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS } = toNextHandler(panel);
 * ```
 *
 * @module
 */

import type { Catalog } from "../catalog.ts";
import {
  createFetchHandler,
  type CreateFetchHandlerResult,
  type EventsPanelOptions,
} from "../server/create-fetch-handler.ts";

/** `toNextHandler(panel)` turns a panel into App Router method exports (`GET`, `POST`, …). */
export {
  toNextHandler,
  type NextRouteHandler,
  type NextRouteHandlers,
} from "@xtandard/kit/adapters/next";

/** Create the panel (a `createFetchHandler` result): pass it to `toNextHandler`. */
export function eventsPanel<C extends Catalog | undefined = Catalog | undefined>(
  options: EventsPanelOptions<C>,
): CreateFetchHandlerResult<C> {
  return createFetchHandler(options);
}

export type { CreateFetchHandlerResult, EventsPanelOptions };

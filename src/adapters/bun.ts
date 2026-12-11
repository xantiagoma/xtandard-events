/**
 * Bun adapter. The handler is already web-standard: `Bun.serve` passes its server as the second
 * argument of `fetch`, which the handler uses for the socket IP (`server.requestIP(request)`).
 *
 * ```ts
 * import { eventsPanel } from "@xtandard/events/bun";
 *
 * const panel = eventsPanel({ events, basePath: "/events", viewer: { secret } });
 *
 * Bun.serve({ fetch: panel.fetch });
 * // or next to your own routes:
 * Bun.serve({ routes: { "/events/*": panel.fetch, "/events": panel.fetch } });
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

/** Create a Bun-ready handler (`fetch(request, server)` + `events` + `openapi`). */
export function eventsPanel<C extends Catalog | undefined = Catalog | undefined>(
  options: EventsPanelOptions<C>,
): CreateFetchHandlerResult<C> {
  return createFetchHandler(options);
}

export type { CreateFetchHandlerResult, EventsPanelOptions };

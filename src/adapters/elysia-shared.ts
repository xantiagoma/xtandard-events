/**
 * Elysia-version-agnostic pieces shared by the 1.x (`./elysia.ts`) and 2.x (`./elysia2.ts`)
 * adapters. Must not import `elysia`: each adapter's types are built against a different major.
 *
 * @module
 */

import { setRequestContext } from "@xtandard/kit/adapters/node";
import type { Catalog } from "../catalog.ts";
import {
  createFetchHandler,
  type CreateFetchHandlerResult,
  type EventsPanelOptions,
} from "../server/create-fetch-handler.ts";
import type { ConnectionInfo } from "../server/ingest.ts";

/** A web-standard fetch handler with `events` + `openapi()` attached. */
export interface ElysiaEventsHandler<C extends Catalog | undefined = Catalog | undefined> {
  /** Handle a request (what `Elysia.mount(path, handler)` calls). */
  (request: Request): Promise<Response>;
  /** The engine (given or constructed). */
  events: CreateFetchHandlerResult<C>["events"];
  /** The HTTP API as an OpenAPI 3.1 document. */
  openapi(): Record<string, unknown>;
  /** Stop the panel's background work. */
  close(): void;
}

/**
 * Create a handler for `Elysia.mount(path, handler)` (simplest; `mount` hands over no socket, so
 * use `trustProxy` behind a proxy, or the `eventsElysia` plugin for the socket IP).
 */
export function eventsPanel<C extends Catalog | undefined = Catalog | undefined>(
  options: EventsPanelOptions<C>,
): ElysiaEventsHandler<C> {
  const handler = createFetchHandler(options);
  const fn = ((request: Request) => handler.fetch(request)) as ElysiaEventsHandler<C>;
  fn.events = handler.events;
  fn.openapi = handler.openapi;
  fn.close = handler.close;
  return fn;
}

/** Options for `eventsElysia`. */
export interface EventsElysiaOptions<
  C extends Catalog | undefined = Catalog | undefined,
> extends EventsPanelOptions<C> {
  /** Mount prefix; also the panel basePath. Default `"/events"`. */
  prefix?: string;
}

/** The Elysia context the plugin's catch-all reads (both majors). */
export interface ElysiaPassContext {
  request: Request;
  server?: { requestIP(request: Request): { address: string } | null } | null;
}

/**
 * The plugin's pieces: the handler and the catch-all, which passes the **untouched** request
 * (`parse: "none"`, so ingest reads the raw body) and the socket IP from Elysia's `server`, with
 * Elysia's handler context (what `derive` / `resolve` added) as the request's framework context.
 */
export function createElysiaPass<C extends Catalog | undefined>(
  options: EventsElysiaOptions<C>,
): {
  prefix: string;
  handler: CreateFetchHandlerResult<C>;
  pass: (ctx: ElysiaPassContext) => Promise<Response>;
} {
  const prefix = options.prefix ?? "/events";
  const { prefix: _prefix, ...rest } = options;
  const handler = createFetchHandler({ ...rest, basePath: options.basePath ?? prefix });
  const pass = (ctx: ElysiaPassContext): Promise<Response> => {
    const info: ConnectionInfo = ctx.server ?? undefined;
    return handler.fetch(setRequestContext(ctx.request, { adapter: "elysia", ctx }), info);
  };
  return { prefix, handler, pass };
}

/**
 * Hono adapter. {@link eventsPanel} returns a `Hono` sub-app whose catch-all delegates to the
 * fetch handler (`app.route(path, panel)`), passing the socket IP: on Bun `c.env` is the server
 * (`requestIP`), on `@hono/node-server` `c.env.incoming` is the Node request, on Deno `c.env.remoteAddr`
 * (the kit's `honoConnectionInfo`). On Workers there is
 * no socket: use `trustProxy` (Cloudflare sets `CF-Connecting-IP`). The request carries `c` as its
 * framework context, so a `delegatedAuth` provider reads what a middleware set (`c.get("user")`).
 *
 * ```ts
 * import { eventsPanel } from "@xtandard/events/hono";
 *
 * app.route("/events", eventsPanel({ events, basePath: "/events" }));
 * ```
 *
 * @module
 */

import { honoConnectionInfo } from "@xtandard/kit/adapters/hono";
import { setRequestContext } from "@xtandard/kit/adapters/node";
import { Hono, type Context } from "hono";
import type { Catalog } from "../catalog.ts";
import {
  createFetchHandler,
  type CreateFetchHandlerResult,
  type EventsPanelOptions,
} from "../server/create-fetch-handler.ts";
import type { ConnectionInfo } from "../server/ingest.ts";

/** The Hono sub-app {@link eventsPanel} returns, with the engine attached. */
export type HonoEventsPanel<C extends Catalog | undefined = Catalog | undefined> = Hono & {
  events: CreateFetchHandlerResult<C>["events"];
  openapi: CreateFetchHandlerResult<C>["openapi"];
  close: CreateFetchHandlerResult<C>["close"];
};

/**
 * The socket IP of a Hono request (Bun or `@hono/node-server`), when the runtime has one.
 *
 * @deprecated Use `honoConnectionInfo(c)` from `@xtandard/kit/adapters/hono` (also reads Deno's
 * `remoteAddr`); {@link eventsPanel} does.
 */
export function honoConnection(c: Pick<Context, "env">): ConnectionInfo {
  const env = c.env as
    | {
        requestIP?: (request: Request) => { address: string } | null;
        incoming?: { socket?: { remoteAddress?: string } };
      }
    | undefined;
  if (env && typeof env.requestIP === "function") {
    return env as { requestIP(request: Request): { address: string } | null };
  }
  const ip = env?.incoming?.socket?.remoteAddress;
  return ip ? { ip } : undefined;
}

/** Create a Hono sub-app serving ingest, the API and the panel. */
export function eventsPanel<C extends Catalog | undefined = Catalog | undefined>(
  options: EventsPanelOptions<C>,
): HonoEventsPanel<C> {
  const handler = createFetchHandler(options);
  const app = new Hono();
  app.all("*", (c) =>
    handler.fetch(setRequestContext(c.req.raw, { adapter: "hono", ctx: c }), honoConnectionInfo(c)),
  );
  return Object.assign(app, {
    events: handler.events,
    openapi: handler.openapi,
    close: handler.close,
  });
}

export type { EventsPanelOptions };

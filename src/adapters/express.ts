/**
 * Express adapter. {@link eventsPanel} bridges Node's `req` / `res` to the web-standard handler
 * (the kit's Node bridge) and passes `req.ip` (which honours Express's `trust proxy` setting) as
 * the client IP. The request carries `req` as its framework context, so a `delegatedAuth`
 * provider reads what your middleware resolved (`req.user`). No `express` import at runtime, only
 * its types.
 *
 * Mount it before body-parser middleware (or let the bridge re-serialise parsed bodies):
 *
 * ```ts
 * import { eventsPanel } from "@xtandard/events/express";
 *
 * app.use("/events", eventsPanel({ events, basePath: "/events" }));
 * ```
 *
 * @module
 */

import { expressConnectionInfo } from "@xtandard/kit/adapters/express";
import {
  setRequestContext,
  toWebRequest,
  writeWebResponse,
  type NodeRequest,
} from "@xtandard/kit/adapters/node";
import type { NextFunction, Request as ExRequest, Response as ExResponse } from "express";
import type { Catalog } from "../catalog.ts";
import {
  createFetchHandler,
  type CreateFetchHandlerResult,
  type EventsPanelOptions,
} from "../server/create-fetch-handler.ts";

/** An Express handler with the panel's `events` + `openapi` attached. */
export type ExpressEventsHandler<C extends Catalog | undefined = Catalog | undefined> = ((
  req: ExRequest,
  res: ExResponse,
  next: NextFunction,
) => void) & {
  events: CreateFetchHandlerResult<C>["events"];
  openapi: CreateFetchHandlerResult<C>["openapi"];
  close: CreateFetchHandlerResult<C>["close"];
};

/** Create an Express handler serving ingest, the API and the panel. Use with `app.use(path, handler)`. */
export function eventsPanel<C extends Catalog | undefined = Catalog | undefined>(
  options: EventsPanelOptions<C>,
): ExpressEventsHandler<C> {
  const handler = createFetchHandler(options);
  const middleware = (req: ExRequest, res: ExResponse, next: NextFunction): void => {
    void (async () => {
      const request = setRequestContext(await toWebRequest(req as unknown as NodeRequest), {
        adapter: "express",
        ctx: req,
      });
      const response = await handler.fetch(request, expressConnectionInfo(req));
      await writeWebResponse(res, response, request);
    })().catch(next);
  };
  return Object.assign(middleware, {
    events: handler.events,
    openapi: handler.openapi,
    close: handler.close,
  });
}

export type { EventsPanelOptions };

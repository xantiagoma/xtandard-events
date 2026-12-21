# Adapters

Each adapter mounts the same handler ([HTTP_API.md](./HTTP_API.md#the-handler)) — ingest (`/v1/*`),
the API (`/api/*`) and the panel — under a path of your app, and hands it the **client IP** from the
framework's socket. The options are `createFetchHandler`'s; set `basePath` to the mount path.

| Framework     | Import                     | Mount                                                        | Client IP                    |
| ------------- | -------------------------- | ------------------------------------------------------------ | ---------------------------- |
| Bun           | `@xtandard/events/bun`     | `Bun.serve({ fetch: panel.fetch })`                          | Bun's server (`requestIP`)   |
| Hono          | `@xtandard/events/hono`    | `app.route("/events", eventsPanel(…))`                       | `c.env` (Bun or Node server) |
| Express       | `@xtandard/events/express` | `app.use("/events", eventsPanel(…))`                         | `req.ip` / the socket        |
| Next.js (App) | `@xtandard/events/next`    | `app/events/[[...path]]/route.ts` + `toNextHandler(panel)`   | `trustProxy` headers only    |
| Elysia 1.x    | `@xtandard/events/elysia`  | `app.use(eventsElysia({ prefix: "/events", … }))` or `mount` | Elysia's `server`            |
| Elysia 2.x    | `@xtandard/events/elysia2` | the same                                                     | Elysia's `server`            |
| Anything else | `@xtandard/events`         | `createFetchHandler(…).fetch(request, { ip })`               | what you pass                |

The Hono, Express and Elysia adapters also attach the framework context (`c`, `req`, Elysia's
handler context) to the request, for a `delegatedAuth` that reuses the user your app resolved
([AUTHORIZATION.md](./AUTHORIZATION.md#reuse-the-principal-your-framework-resolved)).

Behind a load balancer or CDN the socket is the proxy: set `trustProxy: true` so the first
`X-Forwarded-For` hop (or `CF-Connecting-IP`, `X-Real-IP`…) is used, and only then — anyone can send
those headers to a server that is reachable directly.

## Bun

```ts
import { eventsPanel } from "@xtandard/events/bun";

const panel = eventsPanel({ events, basePath: "/events" });
Bun.serve({
  port: 3000,
  fetch: (req, server) => {
    if (new URL(req.url).pathname.startsWith("/events")) return panel.fetch(req, server);
    return app(req);
  },
});
```

## Hono

```ts
import { Hono } from "hono";
import { eventsPanel } from "@xtandard/events/hono";

const app = new Hono();
app.route("/events", eventsPanel({ events, basePath: "/events" }));
export default app; // Bun, or @hono/node-server: the IP comes from either
```

The returned sub-app also carries `events`, `openapi()` and `close()`.

## Express

```ts
import express from "express";
import { eventsPanel } from "@xtandard/events/express";

const app = express();
app.set("trust proxy", true); // if behind a proxy; then also pass trustProxy: true
app.use("/events", eventsPanel({ events, basePath: "/events" }));
app.listen(3000);
```

Mount it **before** any body parser for that path (or exclude it): ingest reads the raw body, and
analytics.js beacons arrive as `text/plain`.

## Next.js (App Router)

```ts
// lib/events.ts
import { eventsPanel } from "@xtandard/events/next";
export const panel = eventsPanel({ events, basePath: "/events", trustProxy: true });

// app/events/[[...path]]/route.ts
import { toNextHandler } from "@xtandard/events/next";
import { panel } from "@/lib/events";
export const { GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS } = toNextHandler(panel);
```

Route handlers have no socket address: on Vercel or behind your proxy, `trustProxy: true` reads the
`X-Forwarded-For` they set; otherwise events carry no IP.

## Elysia

```ts
import { Elysia } from "elysia";
import { eventsElysia } from "@xtandard/events/elysia"; // Elysia 2: "@xtandard/events/elysia2"

new Elysia().use(eventsElysia({ prefix: "/events", events })).listen(3000);
```

The plugin serves everything under `prefix` (which is also the `basePath`), skips Elysia's body
parsing for its routes (`parse: "none"`, so ingest gets the raw body), passes Elysia's `server` for
the IP and decorates the context with `events`. Or mount the bare handler:
`new Elysia().mount("/events", eventsPanel({ events, basePath: "/events" }))`.

The plugin is a catch-all; it has no typed Eden routes (call the API with `fetch` or the
`@xtandard/events/react` client).

## Ingest on its own

`createIngestHandler({ events, basePath, trustProxy })` serves only `/v1/*` (for a public ingest
endpoint in front of an internal panel). Its `fetch(request, info)` takes the same second argument;
`handle(request, path, info)` returns `null` for other paths, to compose with a router.

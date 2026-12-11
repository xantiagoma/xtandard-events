/**
 * Hono adapter: `eventsPanel()` returns a Hono sub-app serving ingest, the API and the panel
 * (compose with `app.route(path, panel)`), passing the socket IP.
 *
 * Import from `@xtandard/events/hono`.
 *
 * @module hono
 */

export * from "./adapters/hono.ts";

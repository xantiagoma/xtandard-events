/**
 * analytics.js in a page, sending to your own server.
 *
 *   bun run start        # honors PORT; defaults to 3000 — open /, click "Sign up", then /events
 */
import { createApp } from "./app.ts";

const { routes } = createApp();
const server = Bun.serve({ port: Number(process.env.PORT) || 3000, routes, development: true });
console.log(`analytics.js page on ${server.url} (the panel at /events: admin / admin)`);

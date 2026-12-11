/**
 * Hono × @xtandard/events (on Bun).
 *
 *   bun run start        # honors PORT; defaults to 3000
 */
import { createApp } from "./app.ts";

const { app } = createApp();
const server = Bun.serve({ port: Number(process.env.PORT) || 3000, fetch: app.fetch });
console.log(`Hono listening on ${server.url} (panel at /events)`);

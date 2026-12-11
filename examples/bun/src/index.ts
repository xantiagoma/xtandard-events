/**
 * Bun.serve × @xtandard/events — ingest (/events/v1/*), the API (/events/api/*) and the panel
 * (/events, sign in as admin / admin) next to your own routes.
 *
 *   bun run start        # honors PORT; defaults to 3000
 */
import { createApp } from "./app.ts";

const { routes } = createApp();
const server = Bun.serve({ port: Number(process.env.PORT) || 3000, routes });
console.log(
  `Bun.serve listening on ${server.url} (panel at /events, write key in ../shared/data.ts)`,
);

/**
 * Elysia × @xtandard/events.
 *
 *   bun run start        # honors PORT; defaults to 3000
 */
import { createApp } from "./app.ts";

const { app } = createApp();
app.listen(Number(process.env.PORT) || 3000);
console.log(`Elysia listening on http://localhost:${app.server?.port} (panel at /events)`);

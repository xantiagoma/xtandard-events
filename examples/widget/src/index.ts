/**
 * The per-tenant widget in a host page. Needs the built embed: `bun run build` at the repo root.
 *
 *   bun run start        # honors PORT; defaults to 3000 — open / for the widget
 */
import { ingestDataset } from "../../shared/reports.ts";
import { createApp } from "./app.ts";

const { routes, events } = createApp();
await ingestDataset(events); // sample data, so the widget has something to show
const server = Bun.serve({ port: Number(process.env.PORT) || 3000, routes, development: true });
console.log(`Widget host on ${server.url} (the panel at /events: admin / admin)`);

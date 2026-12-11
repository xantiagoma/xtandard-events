/**
 * The Playwright e2e server (also behind `bun run dev:ui`'s API proxy and the screenshots): the
 * **real** handler (`createFetchHandler`: ingest + API + the built SPA from `dist/ui`) over an
 * in-memory engine seeded with the deterministic demo (`scripts/seed-demo.ts`, through `ingest`).
 * Run under Bun:
 *
 *   bun e2e/server.ts            # PORT=3412 by default
 *
 * Panels (one engine):
 *   /            the admin panel (every action; viewer tokens on)
 *   /readonly/   the same panel with `readonly: true` (writes hidden, 423 on write)
 *   /analyst/    a principal allowed the read actions only (no persons:write, keys:write…)
 *
 * Live traffic: every live poll of project `default` (`GET …/events?after=<cursor>`) first ingests
 * two events (an Acme member's and another identified person's), so the live views stream.
 *
 * Test-only routes (outside the panels):
 *   GET /e2e/segment[?batching=1]  → a page loading `@segment/analytics-next` against this server
 *   GET /healthcheck              → 200 (the main panel's own)
 *   GET /e2e/token?project=&group= → { token } a viewer token for the widget specs
 *   GET /e2e/embed?view=&theme=&host=&token=
 *                                 → a host page mounting the built React embed (`view=dashboard`),
 *                                   the widget (`view=widget`, needs `token`) or the hooks (`view=hooks`)
 */

import { createEvents } from "../src/engine.ts";
import { ALL_ACTIONS } from "../src/authorization/contract.ts";
import { createFetchHandler, type EventsPanelOptions } from "../src/server/create-fetch-handler.ts";
import { createMemoryStorage } from "../src/storage/memory.ts";
import { createMemoryEventStore } from "../src/store/memory.ts";
import { createViewerToken } from "../src/viewer.ts";
import { demoGeo, liveMessage, pinnedPersonIds, seedDemo } from "../scripts/seed-demo.ts";

const PORT = Number(process.env.PORT ?? 3412);
const ROOT = new URL("..", import.meta.url);
const uiDir = new URL("dist/ui", ROOT).pathname;
const title = process.env.TITLE ?? "Acme Analytics";
const VIEWER_SECRET = "e2e-viewer-secret";

const ids = pinnedPersonIds();
const events = createEvents({
  store: createMemoryEventStore({ generateId: ids.generateId }),
  storage: createMemoryStorage(),
  geo: demoGeo,
});
const demo = await seedDemo(events, { pin: ids.pin });

const panel = (basePath: string, extra: Partial<EventsPanelOptions> = {}) =>
  createFetchHandler({
    events,
    basePath,
    title,
    uiDir,
    cors: { origin: "*" },
    viewer: { secret: VIEWER_SECRET, allow: ["events:read", "persons:read"] },
    ...extra,
  });

const main = panel("");
const readonlyPanel = panel("/readonly", { readonly: true });
const READS = new Set<string>(ALL_ACTIONS.filter((a) => a.endsWith(":read")));
const analyst = panel("/analyst", {
  authorization: { authorize: async ({ action }) => READS.has(action) },
});

// Live traffic: identified people except "Ada Hopper" (the people spec deletes her).
const live = demo.people.filter((p) => p.userId && p.name !== "Ada Hopper");
const acmeLive = live.filter((p) => p.group === "acme");
let tick = 0;
const LIVE_POLL = /^(?:\/readonly|\/analyst)?\/api\/projects\/default\/events$/;
async function maybeLive(url: URL): Promise<void> {
  const after = url.searchParams.get("after");
  if (!after || !LIVE_POLL.test(url.pathname)) return;
  const n = tick++;
  await events.ingest(
    [liveMessage(acmeLive[n % acmeLive.length]!, n), liveMessage(live[n % live.length]!, n + 1)],
    { project: "default" },
  );
}

const html = (body: string, status = 200): Response =>
  new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } });

// Host styles mimic a themed app (its own text/background per theme) so a panel that leaks or
// inherits the host's colors shows up.
const EMBED_HOST_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>embed host</title>
    <link rel="stylesheet" href="/e2e/react.css" />
    <style>
      body { margin: 0; font-family: ui-sans-serif, system-ui, sans-serif; background: #ffffff; color: #111111; }
      html.dark body, html[data-theme="dark"] body { background: #0b0c0e; color: #f4f4f5; }
      .host-bar { display: flex; align-items: center; gap: 12px; padding: 14px 24px; border-bottom: 1px solid rgb(127 127 127 / 0.2); font-weight: 600; }
      .hooks { max-width: 960px; margin: 0 auto; padding: 32px 24px; display: grid; gap: 20px; }
      .hooks h2 { margin: 0 0 4px; font-size: 18px; }
      .hooks .muted { opacity: 0.65; font-size: 14px; margin: 0; }
      .hooks .row { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 16px; }
      .hooks .card { border: 1px solid rgb(127 127 127 / 0.25); border-radius: 12px; padding: 16px; display: grid; gap: 6px; }
      .hooks .big { font-size: 28px; font-weight: 700; font-variant-numeric: tabular-nums; }
      .hooks ol { margin: 0; padding-left: 18px; font-size: 14px; }
    </style>
  </head>
  <body>
    <div class="host-bar">Your app</div>
    <div id="host-root"></div>
    <script type="module" src="/e2e/embed.js"></script>
  </body>
</html>`;

const SEGMENT_HOST_HTML = (writeKey: string) => `<!doctype html>
<html lang="en" data-write-key="${writeKey}">
  <head><meta charset="utf-8" /><title>analytics.js host</title></head>
  <body>
    <h1>analytics.js host</h1>
    <script type="module" src="/e2e/segment.js"></script>
  </body>
</html>`;

let segmentBundle: Promise<string> | undefined;
const buildSegmentHost = async (): Promise<string> => {
  const result = await Bun.build({
    entrypoints: [new URL("./segment-host.ts", import.meta.url).pathname],
    target: "browser",
    define: { "process.env.NODE_ENV": '"production"' },
  });
  if (!result.success) throw new AggregateError(result.logs, "segment host bundle failed");
  return result.outputs[0]!.text();
};

let embedBundle: Promise<string> | undefined;
const buildEmbedHost = async (): Promise<string> => {
  const result = await Bun.build({
    entrypoints: [new URL("./embed-host.tsx", import.meta.url).pathname],
    target: "browser",
    define: { "process.env.NODE_ENV": '"production"' },
  });
  if (!result.success) throw new AggregateError(result.logs, "embed host bundle failed");
  return result.outputs[0]!.text();
};

const distFile = (name: string, type: string) =>
  new Response(Bun.file(new URL(`dist/${name}`, ROOT)), { headers: { "content-type": type } });

const under = (path: string, base: string) => path === base || path.startsWith(`${base}/`);

Bun.serve({
  port: PORT,
  idleTimeout: 60,
  async fetch(request, server) {
    const url = new URL(request.url);
    switch (url.pathname) {
      case "/e2e/token": {
        const project = url.searchParams.get("project") ?? "default";
        const group = url.searchParams.get("group") ?? undefined;
        const token = await createViewerToken(VIEWER_SECRET, {
          project,
          ...(group ? { group } : {}),
          allow: ["events:read", "persons:read"],
        });
        return Response.json({ token });
      }
      case "/e2e/embed": {
        const host = url.searchParams.get("host");
        const markup =
          host === "attr"
            ? EMBED_HOST_HTML.replace('<html lang="en">', '<html lang="en" data-theme="dark">')
            : host === "class"
              ? EMBED_HOST_HTML.replace('<html lang="en">', '<html lang="en" class="dark">')
              : EMBED_HOST_HTML;
        return html(markup);
      }
      case "/e2e/segment":
        return html(SEGMENT_HOST_HTML(demo.keys.default![0]!));
      case "/e2e/segment.js":
        segmentBundle ??= buildSegmentHost();
        return new Response(await segmentBundle, {
          headers: { "content-type": "text/javascript; charset=utf-8" },
        });
      case "/e2e/embed.js":
        embedBundle ??= buildEmbedHost();
        return new Response(await embedBundle, {
          headers: { "content-type": "text/javascript; charset=utf-8" },
        });
      case "/e2e/react.css":
        return distFile("react.css", "text/css; charset=utf-8");
    }
    await maybeLive(url);
    if (under(url.pathname, "/readonly")) return readonlyPanel.fetch(request, server);
    if (under(url.pathname, "/analyst")) return analyst.fetch(request, server);
    return main.fetch(request, server);
  },
});

console.log(
  `e2e server listening on http://localhost:${PORT} (${demo.accepted} demo events, keys ${JSON.stringify(demo.keys)})`,
);

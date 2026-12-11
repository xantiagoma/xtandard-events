# Next.js (App Router) × @xtandard/events

The panel as a catch-all route, server-side tracking from your own route handler, and a server
component reading the engine — no `next` import from the library
([`lib/events.ts`](./lib/events.ts)).

## What's here

- **[`lib/events.ts`](./lib/events.ts)** — one engine and one `eventsPanel(…)` per process, kept
  on `globalThis` so dev hot reloads don't build a second one. `trustProxy: true`: route handlers
  have no socket, so the client IP comes from your proxy's headers.
- **[`app/events/[[...path]]/route.ts`](./app/events/[[...path]]/route.ts)** —
  `export const { GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS } = toNextHandler(panel)`: ingest,
  the API and the admin panel under `/events`.
- **[`app/api/checkout/route.ts`](./app/api/checkout/route.ts)** — `events.track(…)` from your own
  route: the engine is in-process, no HTTP hop.
- **[`app/page.tsx`](./app/page.tsx)** — a server component calling `events.query.trends(…)`
  directly (revenue over 30 days).

The engine, the panel options (two operators, `admin` / `admin` and `viewer` / `viewer`, with the default roles; a viewer-token secret), the sample dataset and the HTTP scenario are shared by every example ([`../shared/app.ts`](../shared/app.ts), [`../shared/data.ts`](../shared/data.ts), [`../shared/scenario.ts`](../shared/scenario.ts)).

## Run it

```bash
bun run examples:next          # from the repo root: installs next on first use, then next dev
bun run examples:next --demo   # calls the route handlers and renders the page under Bun; exits 0
```

In this repo, [`tsconfig.json`](./tsconfig.json) `paths` point the package at its source and
[`next.config.mjs`](./next.config.mjs) widens Turbopack's root to the repository, so `next dev`
needs no build of the library (only `bun run build` for the admin UI bundle). Copied out: delete
those `paths` and `turbopack.root`, copy `../shared` along, `bun install`, `bun run dev`.

## The demo

App Router route handlers are plain `(Request, context) => Response` functions, so
[`src/demo.ts`](./src/demo.ts) imports them, routes requests like Next would, and runs the shared scenario ([`../shared/scenario.ts`](../shared/scenario.ts)): a Segment batch with the write key (`401` for an unknown key), the analytics.js settings pointing back at the mount, a funnel as the admin (`401` without a login, `403` when the viewer tries to erase someone), then a viewer token for the Acme account that reads Acme's sign-ups only and no other project. Then
it posts to `/api/checkout` and renders the page with `react-dom/server`.

# Bun.serve × @xtandard/events

The panel next to your own routes in `Bun.serve` ([`src/app.ts`](./src/app.ts)).

## What's here

- **`/events/*`** — `eventsPanel(options)` from `@xtandard/events/bun`, mounted as two `routes`
  entries (`"/events"` and `"/events/*"` → `panel.fetch`). One handler serves Segment ingest
  (`/events/v1/*`), the query and admin API (`/events/api/*`, OpenAPI at
  `/events/api/openapi.json`) and the admin panel (`/events`).
- **`/`** — your app.

The engine, the panel options (two operators, `admin` / `admin` and `viewer` / `viewer`, with the default roles; a viewer-token secret), the sample dataset and the HTTP scenario are shared by every example ([`../shared/app.ts`](../shared/app.ts), [`../shared/data.ts`](../shared/data.ts), [`../shared/scenario.ts`](../shared/scenario.ts)).

## Run it

From the repo root (runs from source, picks a free port):

```bash
bun run examples:bun          # → http://localhost:3000 (panel at /events)
bun run examples:bun --demo   # the end-to-end demo; exits 0
```

The admin UI is served from the built bundle: run `bun run build` once at the root to see it (the API and ingest work without it). Copied out of the repo: `bun install`, then `bun run start` / `bun run demo` (and copy `../shared` along).

## The demo

[`src/demo.ts`](./src/demo.ts) against a real `Bun.serve` on a free port and runs the shared scenario ([`../shared/scenario.ts`](../shared/scenario.ts)): a Segment batch with the write key (`401` for an unknown key), the analytics.js settings pointing back at the mount, a funnel as the admin (`401` without a login, `403` when the viewer tries to erase someone), then a viewer token for the Acme account that reads Acme's sign-ups only and no other project.

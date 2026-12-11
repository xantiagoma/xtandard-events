# Express × @xtandard/events

The panel as Express middleware ([`src/app.ts`](./src/app.ts)).

## What's here

- **`/events`** — `app.use("/events", eventsPanel(options))` from `@xtandard/events/express`,
  mounted **before** `express.json()` so ingest reads the raw body (gzip and `text/plain`
  included). The client IP is `req.ip`, so Express's `trust proxy` setting applies.
- **`/`** — your app, with its own body parser after the panel.

The engine, the panel options (two operators, `admin` / `admin` and `viewer` / `viewer`, with the default roles; a viewer-token secret), the sample dataset and the HTTP scenario are shared by every example ([`../shared/app.ts`](../shared/app.ts), [`../shared/data.ts`](../shared/data.ts), [`../shared/scenario.ts`](../shared/scenario.ts)).

## Run it

From the repo root (runs from source, picks a free port):

```bash
bun run examples:express          # → http://localhost:3000 (panel at /events)
bun run examples:express --demo   # the end-to-end demo; exits 0
```

The admin UI is served from the built bundle: run `bun run build` once at the root to see it (the API and ingest work without it). Copied out of the repo: `bun install`, then `bun run start` / `bun run demo` (and copy `../shared` along).

## The demo

[`src/demo.ts`](./src/demo.ts) against a real Express server on a free port and runs the shared scenario ([`../shared/scenario.ts`](../shared/scenario.ts)): a Segment batch with the write key (`401` for an unknown key), the analytics.js settings pointing back at the mount, a funnel as the admin (`401` without a login, `403` when the viewer tries to erase someone), then a viewer token for the Acme account that reads Acme's sign-ups only and no other project.

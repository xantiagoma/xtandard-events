# The per-tenant widget × @xtandard/events

Your customers' own analytics inside your app: the host mints a viewer token scoped to the signed-in
user's account and renders `<EventsWidget>` with it ([`src/app.ts`](./src/app.ts),
[`src/app.tsx`](./src/app.tsx)).

## What's here

- **`GET /api/analytics-token`** — the host's route: it checks the session (a stand-in here: the
  user belongs to Acme) and returns
  `createViewerToken(secret, { project, group: "acme", expiresIn: "1h" })`. The token is read-only
  and only ever sees that account's events and people.
- **`/`** — a React page (an HTML import) rendering
  `<EventsWidget apiBaseUrl={`${location.origin}/events`} token={token} />` from
  `@xtandard/events/react/embed`, with `@xtandard/events/react/styles.css` (scoped under
  `.xtandard-events`).
- **`/events/*`** — the panel, started with `viewer: { secret }` so it accepts the tokens.

## Run it

```bash
bun run build                    # once, at the repo root: the page bundles the built embed
bun run examples:widget          # → http://localhost:3000 (sample data loaded)
bun run examples:widget --demo   # exits 0
```

In this repo, [`tsconfig.json`](./tsconfig.json) maps the embed and its stylesheet to `dist/` (the
compiled Tailwind) and everything else to the source. Copied out: delete it and `bun install`.

## The demo

[`src/demo.ts`](./src/demo.ts) loads the sample data, checks the page and its bundle are served
(skipped without a build), mints a token through the host route and reads with it what the widget
reads: Acme's two sign-ups out of three, and `403` on anything that writes.

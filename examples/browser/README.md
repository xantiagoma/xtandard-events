# analytics.js × @xtandard/events

The official browser SDK, `@segment/analytics-next`, unchanged, loading its settings from your
server ([`src/page.ts`](./src/page.ts)):

```ts
const analytics = AnalyticsBrowser.load({
  writeKey: WRITE_KEY, // public, like Segment's
  cdnURL: `${location.origin}/events`,
});
```

## What's here

- **`/`** — a page (an HTML import: Bun bundles analytics.js into it) that sends a page view, and
  `identify` + `track("Signed Up")` on a click.
- **`/events/*`** — the panel. `GET /events/v1/projects/:writeKey/settings` answers analytics.js
  with `Segment.io.apiHost` = this mount, so events come back here (`/events/v1/t`, `/p`, `/i`,
  …; `/v1/b` with the batching strategy). Sign in at `/events` (admin / admin) to see them.

## Run it

```bash
bun run examples:browser          # → http://localhost:3000, click "Sign up", then /events
bun run examples:browser --demo   # exits 0
```

## The demo

No browser: [`src/demo.ts`](./src/demo.ts) checks the page and its bundle are served, fetches the
settings from `cdnURL` and posts what analytics.js posts — `text/plain`, the write key in the body,
so no CORS preflight — then finds the events on the anonymous visitor. The real analytics.js in
Chromium is the repo's Playwright spec, [`e2e/segment-browser.spec.ts`](../../e2e/segment-browser.spec.ts).

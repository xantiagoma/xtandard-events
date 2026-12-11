# ADR 0009 — Admin panel, embed and React hooks

**Status:** Accepted (mirrors the siblings' SPA on the kit shell)

## Decision

- The bundled SPA (`src/ui`, React + TanStack Query + the kit UI shell / Base UI, built by
  `vite.ui.config.ts` into `dist/ui`) has: **Insights** (trends builder: series, math, interval,
  breakdown, filters; line / bar), **Funnels**, **Retention** (cohort grid), **People** (search,
  person detail with traits, identities, accounts and timeline, GDPR export / delete), **Accounts**
  (groups, members, account timeline), **Live** (event stream, polling the keyset cursor every 2 s),
  **Projects & write keys** (create, rotate, revoke; copy-paste snippets for analytics.js and
  analytics-node).
- Charts are small hand-written SVG components (line, bar, funnel bars, cohort heatmap) — no charting
  dependency in the embed bundle; theme tokens from the kit.
- `@xtandard/events/react/embed`: `<EventsDashboard>` (the full panel) and `<EventsWidget token>`
  (the per-tenant view), CSS scoped under `.xtandard-events`.
- `@xtandard/events/react`: `<EventsProvider apiBaseUrl token?>`, `useTrends`, `useFunnel`,
  `useRetention`, `useTimeline`, `usePerson`, `useEventNames` (TanStack-Query-free, tiny, SSR-safe)
  for hosts that render their own.

## Consequences

- Playwright e2e covers the panel and the embeds against a seeded in-memory engine.

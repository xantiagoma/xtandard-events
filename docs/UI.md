# UI

Three ways to put analytics on screen, from smallest to largest:

| What                                                           | Import                         | For                                                                      |
| -------------------------------------------------------------- | ------------------------------ | ------------------------------------------------------------------------ |
| **Hooks** (`useTrends`, `useFunnel`, … under `EventsProvider`) | `@xtandard/events/react`       | your own charts and numbers, drawn by your product                       |
| **Embed** (`<EventsDashboard>`, `<EventsWidget>`)              | `@xtandard/events/react/embed` | the admin panel, or a scoped read-only widget, inside your own React app |
| **The bundled SPA**                                            | served by every adapter        | the admin panel at the panel's mount point, no React in the host         |

The hooks are plain React (a peer) and nothing else — see [REACT.md](./REACT.md). The embed and
the SPA use the `@xtandard/kit/ui` shell shared by the family (Tailwind v4 tokens, Base UI
primitives, lucide icons, light / dark / system themes, toasts). Charts are hand-written SVG
(`src/ui/charts/`: line, bar, funnel, heatmap, sparkline) — no chart dependency — with tooltips,
keyboard navigation (focus a chart, then ← / →), an `aria-label` summary on every chart and a
real table under each one.

![Insights](./assets/screenshots/ui-insights-light.png)

## The bundled SPA

Served under the panel's `basePath`. It talks to the HTTP API (`/config`, `/api/projects/…`).
Report state (series, steps, filters, range, breakdown) lives in the URL (`?q=`), so every report
is a link you can share; the project is `?project=`.

| View        | What it shows / does                                                                                                                                                                                                                                                                                     |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Insights    | up to five series (an event from the project's event names, or **Any event**, × total / unique people / unique accounts / sum of a property), day or week, one breakdown field, property filters, a date range, a time zone; line or bar chart + table                                                   |
| Funnels     | steps **in order** or **in any order**, a conversion window, people or accounts, breakdown, filters, a saved cohort; bars with conversion % and the median-free average time between steps, and a step table                                                                                             |
| Retention   | a start event (or first seen) and a return event, day or week, number of periods, a time zone, a saved cohort; the cohort heatmap with an average row                                                                                                                                                    |
| Paths       | after or before an event (or from each person's first event), 2–6 steps, a window, events per step, keep or collapse repeats, excluded events, filters, people or accounts, a saved cohort; a hand-drawn SVG Sankey (hover a node for its drop-off, a band for the average time) and a transitions table |
| Cohorts     | saved cohorts; a builder of "all of" / "any of" conditions — did an event at least N times in the last D days, did not, has person traits — with a live size; save, edit, delete (`cohorts:write`); a saved cohort's members, linked to their person pages (`persons:read`)                              |
| Experiments | the flags seen in `Experiment Viewed` exposures; for a flag, a conversion event and a window: each variant's rate with its 95 % interval (bars + table), lift against the control, p-value, significance and the sample size needed ([Ecosystem](./ECOSYSTEM.md#flags--bridgesflags))                    |
| People      | search by trait or distinct id; a person: traits, distinct ids, accounts, the timeline (infinite scroll), **Export data** (GDPR, JSON) and **Delete** (confirmed by typing the person id)                                                                                                                |
| Accounts    | search; an account: traits, members and the account's timeline                                                                                                                                                                                                                                           |
| Live        | new events as they arrive (polls `events?after=` every 2 s), pause / resume, filter by event, expand an event to see every field                                                                                                                                                                         |
| Projects    | create a project; its settings (name, IP handling, bots, accounts from write keys, report time zone), write keys (create, copy, revoke), install snippets (analytics.js, analytics-node, HTTP), widget tokens and an NDJSON export                                                                       |

**Time zones** (ADR 0014). Reports bucket by the project's **report time zone**, set in the project
settings card (default UTC). Insights and Retention have a **Time zone** select. Its first option,
_Project (…)_, follows the project's zone; any other choice overrides it for that view and is kept
in the URL. Date ranges count local days of the zone in use: "Last 7 days" ends at the next local
midnight, and custom ranges are local dates. Funnels use the project's zone for their range. Axis
and tooltip labels show each bucket's local date. A store without `capabilities.timeZones` hides
the select and locks the setting to UTC.

**Cohorts** (ADR 0016). Insights, Funnels, Retention and Paths have a **Cohort** field listing the
project's saved cohorts; picking one counts only its members' events, membership as of the end of
the range. The choice is kept in the URL. Paths, Cohorts, the field and Funnels' **Step order**
switch appear only when the store reports `capabilities.paths`, `cohorts` and `unorderedFunnels`.

![Funnels](./assets/screenshots/ui-funnels-light.png)
![Retention](./assets/screenshots/ui-retention-dark.png)

Empty projects teach instead of showing blank charts: the first view shows the install snippet
with the project's first write key, pointed at this panel.

![An empty project](./assets/screenshots/ui-empty-light.png)

### Who sees what

`GET /config` reports the principal and the actions it may run (`allowed`): `events:read`,
`persons:read`, `persons:write`, `persons:export`, `export:run`, `projects:read`, `projects:write`,
`projects:delete`, `keys:read`, `keys:write`, `viewer-token:create`, `cohorts:write`. The SPA hides the tabs and controls the principal
can't use — People and Accounts need `persons:read`, Projects `projects:read`, saving a cohort
`cohorts:write`, a cohort's member list `persons:read`, Delete `persons:write`, Export `persons:export`, a project's Delete `projects:delete`. `readonly: true` hides every write (the API answers
`423`). `capabilities` hides what the store can't do.

### Viewer mode

When `/config` reports a `viewer` (`{ project, group? }`, from a viewer token), the SPA drops to
reduced chrome: Insights, Funnels, Retention, Paths, Experiments and Live for the token's project — and, with `group`,
only that account's events. No project switcher, no people, no keys. Open the panel with
`?token=evt_…` or mount [`<EventsWidget>`](./WIDGET.md).

![Viewer widget](./assets/screenshots/ui-widget-light.png)

## The embed

```tsx
import { EventsDashboard } from "@xtandard/events/react/embed";
import "@xtandard/events/react/styles.css";

<EventsDashboard apiBaseUrl="/events" theme="inherit" />;
```

| Prop          | Default         | Notes                                                                                                     |
| ------------- | --------------- | --------------------------------------------------------------------------------------------------------- |
| `apiBaseUrl`  | `""`            | where the panel is mounted (same origin, or a full URL)                                                   |
| `credentials` | `"same-origin"` | `"include"` for a cross-origin cookie embed (enable `cors` on the panel)                                  |
| `fetch`       | global `fetch`  | inject headers, instrument calls                                                                          |
| `theme`       | `"auto"`        | `"auto"` (own switcher), `"inherit"` (follow the host's `dark` class / `data-theme`), `"light"`, `"dark"` |
| `routing`     | `"hash"`        | `"hash"`, `"browser"` (under `routerBase`), `"memory"`, or a wouter location hook                         |
| `queryClient` | created         | bring your own TanStack `QueryClient`                                                                     |
| `logoUrl`     | the mark        | your own logo in the header                                                                               |

`react` and `react-dom` are peers; everything else is bundled. The stylesheet is scoped under
`.xtandard-events` (`xtandard-kit scope-embed-css`), so it never restyles the host; dialogs and
popovers portal inside the wrapper and take its theme. Its bodyless `POST`s carry
`X-Xtandard-Csrf: 1` for the panel's [CSRF check](./HTTP_API.md#csrf): a cross-origin cookie embed
whose CORS your framework answers must allow that header. The widget — the same app with a viewer
token — is on [WIDGET.md](./WIDGET.md).

![Embedded dashboard](./assets/screenshots/ui-embed-dark.png)

## Brand

The header shows the transparent symbol, recoloured per theme like `symbol-dark.svg` /
`symbol-light.svg`, and the browser tab uses `favicon.svg` (+ `favicon.ico`,
`apple-touch-icon.png`) from [`docs/assets/`](./assets/); pass `logoUrl` to show your own. See
[BRAND.md](./BRAND.md).

## Developing

```sh
bun run dev:ui      # vite dev server for src/ui, proxying /config, /api and /v1 to EVENTS_API (default :3412)
bun run test:e2e    # Playwright: the SPA journeys, readonly, a read-only principal, the embed, hooks and widget
bun run screenshots # docs/assets/screenshots/*.png, light and dark (against a running e2e server)
```

`e2e/server.ts` mounts the kit panel three times — `/` (every action), `/readonly/` and
`/analyst/` (read actions only) — plus `/e2e/embed` (a themed host page mounting the built embed,
widget and hooks) and `/e2e/token` (a viewer token).

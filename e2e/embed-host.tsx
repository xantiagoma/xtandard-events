/**
 * A minimal host app for the React e2e (e2e/embed.spec.ts, e2e/widget.spec.ts) and the embed
 * screenshots, bundled on demand by e2e/server.ts. Mounts the **built** artifacts consumers
 * install — `dist/react-embed.js` + the scoped `dist/react.css`, and the hooks package
 * `dist/entry-react.mjs` — not the sources.
 *
 * Query params: `view` = `dashboard` (default) | `widget` | `hooks`; `theme` → the embed's `theme`
 * prop; `token` → the widget's viewer token (else one is fetched from `/e2e/token?group=`).
 *
 * @module
 */

import React from "react";
import { createRoot } from "react-dom/client";
// @ts-expect-error — built artifact (types live in dist/types-react).
import { EventsDashboard, EventsWidget } from "../dist/react-embed.js";
// @ts-expect-error — built artifact (types live in dist/entry-react.d.mts).
import * as Hooks from "../dist/entry-react.mjs";
import type * as HookTypes from "../src/react/index.tsx";
import type { EmbedTheme } from "../src/react-embed.tsx";

const H = Hooks as typeof HookTypes;
const params = new URLSearchParams(location.search);
const view = params.get("view") ?? "dashboard";
const theme = (params.get("theme") ?? "inherit") as EmbedTheme;
const group = params.get("group");

const DAY = 86_400_000;
const to = new Date(Math.floor(Date.now() / DAY) * DAY + DAY).toISOString();
const from = new Date(Date.parse(to) - 30 * DAY).toISOString();

function HookCards() {
  const trends = H.useTrends({
    from,
    to,
    interval: "day",
    series: [{ event: "Signed Up", math: "total" }],
  });
  const funnel = H.useFunnel({
    from,
    to,
    steps: [{ event: "Signed Up" }, { event: "Project Created" }],
  });
  const names = H.useEventNames();
  const total = trends.data?.lines[0]?.total;
  const conv = funnel.data?.overall.steps[1]?.conversion;
  return (
    <div className="hooks">
      <div>
        <h2>Your own charts</h2>
        <p className="muted">Rendered by the host with @xtandard/events/react hooks.</p>
      </div>
      <div className="row">
        <div className="card" data-testid="hook-trends">
          <span className="muted">Sign-ups, 30 days</span>
          <span className="big">{trends.loading ? "…" : String(total ?? "—")}</span>
        </div>
        <div className="card" data-testid="hook-funnel">
          <span className="muted">Sign-up → project</span>
          <span className="big">
            {funnel.loading ? "…" : conv === undefined ? "—" : `${Math.round(conv * 100)}%`}
          </span>
        </div>
        <div className="card" data-testid="hook-names">
          <span className="muted">Top events</span>
          <ol>
            {(names.data ?? []).slice(0, 4).map((e) => (
              <li key={e.event}>{e.event}</li>
            ))}
          </ol>
        </div>
      </div>
    </div>
  );
}

function Widget() {
  const [token, setToken] = React.useState<string | null>(params.get("token"));
  React.useEffect(() => {
    if (token) return;
    void fetch(`/e2e/token${group ? `?group=${encodeURIComponent(group)}` : ""}`)
      .then((r) => r.json())
      .then((b: { token: string }) => setToken(b.token));
  }, [token]);
  return token ? <EventsWidget apiBaseUrl={location.origin} token={token} theme={theme} /> : null;
}

function Host() {
  if (view === "hooks") {
    return (
      <H.EventsProvider apiBaseUrl={location.origin}>
        <HookCards />
      </H.EventsProvider>
    );
  }
  if (view === "widget") return <Widget />;
  return <EventsDashboard apiBaseUrl={location.origin} routing="memory" theme={theme} />;
}

createRoot(document.getElementById("host-root")!).render(<Host />);

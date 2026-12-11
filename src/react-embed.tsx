/**
 * `@xtandard/events/react/embed` — the admin panel and the per-tenant widget as React components,
 * for hosts that want them inside their own React tree instead of the bundled SPA the adapters
 * serve.
 *
 * ```tsx
 * import { EventsDashboard, EventsWidget } from "@xtandard/events/react/embed";
 * import "@xtandard/events/react/styles.css";
 *
 * <EventsDashboard apiBaseUrl="/events" />
 * <EventsWidget apiBaseUrl="/events" token={viewerToken} theme="inherit" />
 * ```
 *
 * `react` and `react-dom` are peers; everything else (TanStack Query, Base UI, the charts, styles)
 * is bundled. The stylesheet is scoped under `.xtandard-events`, so it cannot leak into the host.
 * To draw your own charts, use the much smaller `@xtandard/events/react` hooks instead.
 *
 * @module
 */

import type { FetchLike } from "@xtandard/kit/ui";
import { createEmbed, type EmbedBaseProps, type TokenEmbedBaseProps } from "@xtandard/kit/ui/embed";
import { App } from "./ui/App.tsx";
import * as api from "./ui/api.ts";
import { themeStore } from "./ui/theme.ts";
import "./ui/styles.css";

export type { EmbedRouting, EmbedTheme } from "@xtandard/kit/ui/embed";

/**
 * Props for {@link EventsDashboard}: `apiBaseUrl` (where the panel is mounted), `credentials`
 * (`"include"` for a cross-origin cookie embed, with `cors` on the panel), a custom `fetch`, a
 * `queryClient`, `theme` (`"auto"` | `"inherit"` | `"light"` | `"dark"`), `routing` (`"hash"` by
 * default, `"browser"` under `routerBase`, `"memory"`, or a wouter hook), `logoUrl` and `className`.
 */
export interface EventsDashboardProps extends EmbedBaseProps {}

/**
 * Props for {@link EventsWidget}: the dashboard props plus `token`, an `evt_…` viewer token minted
 * server-side (`createViewerToken`, or `POST /api/projects/:project/viewer-tokens`). Routing is in
 * memory by default, so the widget never touches the host's URL.
 */
export interface EventsWidgetProps extends TokenEmbedBaseProps {}

/**
 * The shared embed plumbing (`@xtandard/kit/ui/embed`): one theme per embed on the
 * `.xtandard-events` wrapper, toasts and Base UI portals inside it, hash / browser / memory routing,
 * and the token component that attaches a bearer token and refetches when it changes.
 */
const embed = createEmbed({
  App,
  scopeClass: "xtandard-events",
  api,
  themeKey: themeStore,
  tokenRouting: "memory",
  displayNames: { dashboard: "EventsDashboard", token: "EventsWidget" },
});

/** The admin panel (Insights, Funnels, Retention, People, Accounts, Live, Projects) as a component. */
export const EventsDashboard: React.FC<EventsDashboardProps> = embed.Dashboard;

/**
 * The per-tenant widget (ADR 0008): the panel in viewer chrome, pinned to the token's project (and
 * account), showing Insights, Funnels, Retention and Live.
 */
export const EventsWidget: React.FC<EventsWidgetProps> = embed.TokenEmbed;

export { setApiBase, setApiToken } from "./ui/api.ts";
export type { FetchLike };
export {
  setThemePref,
  getThemePref,
  detectHostTheme,
  type ThemePref,
  type ResolvedTheme,
} from "./ui/theme.ts";
export default EventsDashboard;

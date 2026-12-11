/**
 * `@xtandard/events/react/embed` — the admin panel (`<EventsDashboard>`) and the per-tenant widget
 * (`<EventsWidget token>`) as React components, for hosts that want them inside their own React
 * tree instead of the bundled SPA the adapters serve.
 *
 * ```tsx
 * import { EventsDashboard, EventsWidget } from "@xtandard/events/react/embed";
 * import "@xtandard/events/react/styles.css";
 *
 * <EventsDashboard apiBaseUrl="/events" />
 * <EventsWidget apiBaseUrl="/events" token={viewerToken} />
 * ```
 *
 * `react` and `react-dom` are peers; everything else is bundled. The stylesheet is scoped under
 * `.xtandard-events`. To draw your own charts, use `@xtandard/events/react`.
 *
 * @module react/embed
 */

export * from "./react-embed.tsx";
export { default } from "./react-embed.tsx";

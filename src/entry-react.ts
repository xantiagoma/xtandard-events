/**
 * `EventsProvider`, `useTrends`, `useFunnel`, `useRetention`, `useTimeline`, `usePerson`,
 * `useGroup` and `useEventNames`: data hooks over the events panel's HTTP API for hosts that render
 * their own charts. Each returns `{ data, error, loading, refetch }`, keyed by the query's stable
 * JSON, abortable, shared across components and SSR-safe. Plain React (a peer), no other
 * dependencies. Pass a viewer token (`evt_…`) to show a tenant only its own data.
 *
 * @module react
 */

export * from "./react/index.tsx";

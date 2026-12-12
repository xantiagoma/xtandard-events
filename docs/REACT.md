# React

`@xtandard/events/react` gives **your product** the numbers behind its own charts — a sign-up
count on a dashboard card, a conversion rate, a person's recent activity — straight from the
panel's HTTP API. The admin panel as a React component is a different import:
[`/react/embed`](./UI.md#the-embed) (and the per-tenant widget, [WIDGET.md](./WIDGET.md)).

```sh
bun add react react-dom   # peers; the hooks depend on nothing else (no TanStack)
```

## Hooks

```tsx
import { EventsProvider, useFunnel, useTrends } from "@xtandard/events/react";

function App() {
  return (
    // Every hook below calls {apiBaseUrl}/api/projects/{project}/…
    <EventsProvider apiBaseUrl="/events" project="default">
      <SignupsCard />
    </EventsProvider>
  );
}

function SignupsCard() {
  const { data, loading, error } = useTrends({
    from: Date.now() - 30 * 86_400_000,
    to: Date.now(),
    interval: "day",
    series: [{ event: "Signed Up", math: "total" }],
  });
  if (loading) return <Skeleton />;
  if (error) return <p>Couldn't load sign-ups</p>;
  return <BigNumber value={data!.lines[0]!.total} label="Sign-ups, 30 days" />;
}
```

Queries are the contract's (`TrendsQuery`, `FunnelQuery`, `RetentionQuery` from
`@xtandard/events`) with `project` optional — it defaults to the provider's. Results are the
contract's result types, so the reference implementation's semantics apply unchanged.

## API

| API                              | What it does                                                                                                                                                                        |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<EventsProvider>`               | `apiBaseUrl` (the panel's mount, same origin or a full URL), `token?` (a viewer token, sent as `Authorization: Bearer`), `project?` (default `"default"`), `fetch?`, `credentials?` |
| `useTrends(query, options?)`     | `POST trends` → `TrendsResult`                                                                                                                                                      |
| `useFunnel(query, options?)`     | `POST funnel` → `FunnelResult`                                                                                                                                                      |
| `useRetention(query, options?)`  | `POST retention` → `RetentionResult`                                                                                                                                                |
| `usePaths(query, options?)`      | `POST paths` → `PathsResult` (nodes, links, drop-off; ADR 0016)                                                                                                                     |
| `useCohorts(options?)`           | `GET cohorts` → the project's saved cohorts, by name (pass an id as `cohort` to any report hook)                                                                                    |
| `useCohortMembers(id, options?)` | `GET cohorts/:id/members` → `{ items, next, size }`; `cursor`, `limit`; needs `persons:read`                                                                                        |
| `useTimeline(target, options?)`  | `{ personId }`, `{ groupId }` or `{ distinctId }` (+ `limit`) → events newest first, with `hasMore`, `loadMore()`, `loadingMore`                                                    |
| `usePerson(id)` / `useGroup(id)` | one person / account; `null` or `undefined` skips the request                                                                                                                       |
| `useEventNames(options?)`        | the project's event names with counts and last seen                                                                                                                                 |
| `useEventsClient()`              | the provider's client (`request(project, path, { body, query, method, signal })`) for anything else                                                                                 |
| `createEventsClient(options)`    | the same client outside React                                                                                                                                                       |
| `EventsRequestError`             | thrown for non-2xx answers: `status`, `code`, `message` from the API's error body                                                                                                   |

Every data hook returns `{ data, error, loading, refetch }`. Options: `enabled` (default `true`),
`initialData` (rendered on the server and before the first answer), `refreshInterval` (ms),
`project` (overrides the provider's).

## Behaviour

- **Stable keys.** A hook's key is its route plus a canonical JSON of the query (object keys
  sorted), so inline object literals don't refetch on every render.
- **Shared cache.** Hooks with the same key under one provider share one request and one result.
- **Abortable.** The request is aborted when the last component using it unmounts, and when the
  key changes. A new `apiBaseUrl`, `token`, `project` or `credentials` starts a fresh cache.
- **SSR-safe.** On the server nothing is fetched: hooks render `initialData` (or `loading`), then
  load after hydration. Fetch on the server yourself (the engine's `trends()` etc., in process) and
  pass the result as `initialData` to skip the first round trip.

## In a widget

With a viewer token the hooks see only the token's project — and, with an account in the token,
only that account's events — because the server scopes every query. Mint the token in your
backend ([WIDGET.md](./WIDGET.md)) and hand it to the provider:

```tsx
<EventsProvider
  apiBaseUrl="https://analytics.example.com/events"
  token={viewerToken}
  project="default"
>
  <UsageChart />
</EventsProvider>
```

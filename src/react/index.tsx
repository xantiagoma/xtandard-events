/**
 * `@xtandard/events/react` — data hooks for hosts that draw their own charts: trends, funnels,
 * retention, paths, saved cohorts, timelines, a person, the event names. Plain React (a peer), no other dependencies (no
 * TanStack Query).
 *
 * ```tsx
 * import { EventsProvider, useTrends } from "@xtandard/events/react";
 *
 * <EventsProvider apiBaseUrl="/events" token={viewerToken}>
 *   <SignupsChart />
 * </EventsProvider>
 *
 * function SignupsChart() {
 *   const { data, loading, error } = useTrends({
 *     from: "2026-11-01", to: "2026-12-01", interval: "day",
 *     series: [{ event: "Signed Up", math: "total" }],
 *   });
 *   …
 * }
 * ```
 *
 * Every hook returns `{ data, error, loading, refetch }`:
 *
 * - **Stable keys.** A query is keyed by its JSON with sorted object keys, so an inline object
 *   literal does not refetch on every render.
 * - **Abortable.** A request in flight is aborted when the key changes or the component unmounts.
 * - **Shared.** Components under one provider share a cache: the same query is fetched once, and a
 *   remount shows the cached result while it revalidates.
 * - **SSR-safe.** Nothing runs during server rendering (`loading` is `true`, or pass `initialData`).
 *
 * @module
 */

import React from "react";
import type { Group, Person, StoredEvent } from "../schema.ts";
import type {
  EventNameStat,
  FunnelQuery,
  FunnelResult,
  Page,
  PathsQuery,
  PathsResult,
  RetentionQuery,
  RetentionResult,
  TrendsQuery,
  TrendsResult,
} from "../store/contract.ts";
import type { Cohort } from "../cohorts.ts";

/* ─── Client ────────────────────────────────────────────────────────────────── */

/** A `fetch` implementation (inject headers, instrument calls, a test double). */
export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/** A non-2xx answer of the events API: the HTTP `status`, the server's `code` and message. */
export class EventsRequestError extends Error {
  /** The HTTP status. */
  readonly status: number;
  /** The machine-readable code the API sent (`"VALIDATION"`, `"TOKEN"`…), if any. */
  readonly code: string | undefined;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = "EventsRequestError";
    this.status = status;
    this.code = code;
  }
}

/** Options of {@link createEventsClient} (and the props of {@link EventsProvider}). */
export interface EventsClientOptions {
  /** Where the events panel is mounted: `"/events"`, `"https://analytics.example.com"`. */
  apiBaseUrl: string;
  /** An `evt_…` viewer token (sent as `Authorization: Bearer …`), or `null` for cookie auth. */
  token?: string | null;
  /** The project the hooks query unless a hook names one. Default `"default"`. */
  project?: string;
  /** Custom `fetch`. Default: the global one (read at call time). */
  fetch?: FetchLike;
  /** `credentials` mode. Default `"same-origin"` (`"include"` for cross-origin cookie auth). */
  credentials?: RequestCredentials;
}

/** The small HTTP client behind the hooks; usable without React. */
export interface EventsClient {
  /** The default project. */
  readonly project: string;
  /** `GET` / `POST` a path under `{apiBaseUrl}/api/projects/{project}/`. */
  request<T>(
    project: string,
    path: string,
    init?: { method?: string; body?: unknown; signal?: AbortSignal },
  ): Promise<T>;
}

/** Build the client the provider uses. */
export function createEventsClient(options: EventsClientOptions): EventsClient {
  const base = options.apiBaseUrl.replace(/\/$/, "");
  return {
    project: options.project ?? "default",
    async request<T>(
      project: string,
      path: string,
      init: { method?: string; body?: unknown; signal?: AbortSignal } = {},
    ): Promise<T> {
      const headers: Record<string, string> = { accept: "application/json" };
      if (init.body !== undefined) headers["content-type"] = "application/json";
      if (options.token) headers.authorization = `Bearer ${options.token}`;
      const method = init.method ?? (init.body === undefined ? "GET" : "POST");
      // A bodyless POST is a "simple" request: the header gets it preflighted cross-origin and
      // through the panel's CSRF check (the kit's `CSRF_HEADER`, inlined: no server import here).
      if (method.toUpperCase() === "POST" && init.body === undefined) {
        headers["x-xtandard-csrf"] = "1";
      }
      const doFetch =
        options.fetch ?? ((input: RequestInfo | URL, i?: RequestInit) => fetch(input, i));
      const res = await doFetch(`${base}/api/projects/${encodeURIComponent(project)}/${path}`, {
        method,
        headers,
        credentials: options.credentials ?? "same-origin",
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
        ...(init.signal ? { signal: init.signal } : {}),
      });
      const text = await res.text();
      let parsed: unknown;
      try {
        parsed = text ? JSON.parse(text) : undefined;
      } catch {
        parsed = undefined;
      }
      if (!res.ok) {
        const body = (parsed && typeof parsed === "object" ? parsed : {}) as {
          error?: unknown;
          code?: unknown;
        };
        throw new EventsRequestError(
          res.status,
          typeof body.error === "string" && body.error
            ? body.error
            : res.statusText || `HTTP ${res.status}`,
          typeof body.code === "string" ? body.code : undefined,
        );
      }
      return parsed as T;
    },
  };
}

/* ─── Stable keys ───────────────────────────────────────────────────────────── */

/** JSON with object keys sorted (arrays keep their order): equal queries give equal keys. */
export function stableKey(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v as Record<string, unknown>).sort(([a], [b]) =>
            a < b ? -1 : a > b ? 1 : 0,
          ),
        )
      : v,
  );
}

/* ─── Provider + cache ──────────────────────────────────────────────────────── */

interface CacheEntry {
  data?: unknown;
  error?: unknown;
  /** The request in flight, shared by every subscriber of the key. */
  inflight?: { promise: Promise<void>; controller: AbortController; users: number };
  listeners: Set<() => void>;
}

interface EventsContextValue {
  client: EventsClient;
  cache: Map<string, CacheEntry>;
  /** Bumps when the client changes (new token / base): every key refetches. */
  generation: string;
}

const EventsContext = React.createContext<EventsContextValue | null>(null);

/** Props for {@link EventsProvider}. */
export interface EventsProviderProps extends EventsClientOptions {
  children?: React.ReactNode;
}

/**
 * Configures the hooks below it: where the panel is, the viewer token (if any), the default
 * project. Changing `token` or `apiBaseUrl` refetches every hook (a new token may carry a new
 * scope).
 */
export function EventsProvider({ children, ...options }: EventsProviderProps): React.ReactElement {
  const generation = stableKey([
    options.apiBaseUrl,
    options.token ?? null,
    options.project ?? "default",
    options.credentials ?? null,
  ]);
  const fetchRef = React.useRef(options.fetch);
  fetchRef.current = options.fetch;
  const value = React.useMemo<EventsContextValue>(
    () => ({
      client: createEventsClient({
        ...options,
        fetch: (input, init) => (fetchRef.current ?? fetch)(input, init),
      }),
      cache: new Map(),
      generation,
    }),
    // The options are captured through `generation`; `fetch` through the ref.
    [generation],
  );
  return <EventsContext.Provider value={value}>{children}</EventsContext.Provider>;
}

/** The provider's client (for requests the hooks don't cover). Throws outside a provider. */
export function useEventsClient(): EventsClient {
  return useEventsContext().client;
}

function useEventsContext(): EventsContextValue {
  const ctx = React.useContext(EventsContext);
  if (!ctx)
    throw new Error("@xtandard/events/react: wrap your tree in <EventsProvider apiBaseUrl=…>");
  return ctx;
}

/* ─── The resource hook ─────────────────────────────────────────────────────── */

/** What every data hook returns. */
export interface ResourceState<T> {
  /** The last successful result (kept while a refetch runs or after it fails). */
  data: T | undefined;
  /** The last error, `undefined` after a success. */
  error: unknown;
  /** A request is in flight and there is no data yet, or `enabled` is pending its first load. */
  loading: boolean;
  /** Refetch now (resolves when it settles). */
  refetch: () => Promise<void>;
}

/** Options every data hook accepts. */
export interface HookOptions<T> {
  /** `false` skips the request (dependent queries). Default `true`. */
  enabled?: boolean;
  /** Shown until the first load (SSR, a server-rendered result). */
  initialData?: T;
  /** Refetch every N ms (a live counter). Off by default. */
  refreshInterval?: number;
  /** The project; default: the provider's. */
  project?: string;
}

function useResource<T>(
  key: string,
  load: (client: EventsClient, signal: AbortSignal) => Promise<T>,
  options: HookOptions<T> = {},
): ResourceState<T> {
  const ctx = useEventsContext();
  const enabled = options.enabled ?? true;
  const fullKey = `${ctx.generation}|${key}`;
  const loadRef = React.useRef(load);
  loadRef.current = load;

  const entry = React.useMemo(() => {
    let e = ctx.cache.get(fullKey);
    if (!e) {
      e = { listeners: new Set() };
      ctx.cache.set(fullKey, e);
    }
    return e;
  }, [ctx.cache, fullKey]);

  const [, force] = React.useReducer((n: number) => n + 1, 0);

  /** Start (or join) the request; `subscribe` counts the caller as a user that may abort it. */
  const start = React.useCallback(
    (subscribe: boolean): Promise<void> => {
      if (entry.inflight) {
        if (subscribe) entry.inflight.users++;
        return entry.inflight.promise;
      }
      const controller = new AbortController();
      const notify = () => entry.listeners.forEach((l) => l());
      const promise = loadRef
        .current(ctx.client, controller.signal)
        .then(
          (data) => {
            entry.data = data;
            entry.error = undefined;
          },
          (error: unknown) => {
            if (controller.signal.aborted) return;
            entry.error = error;
          },
        )
        .finally(() => {
          if (entry.inflight?.controller === controller) entry.inflight = undefined;
          notify();
        });
      entry.inflight = { promise, controller, users: subscribe ? 1 : 0 };
      notify();
      return promise;
    },
    [ctx.client, entry],
  );
  const run = React.useCallback(() => start(false), [start]);

  React.useEffect(() => {
    entry.listeners.add(force);
    return () => {
      entry.listeners.delete(force);
    };
  }, [entry]);

  React.useEffect(() => {
    if (!enabled) return;
    void start(true);
    return () => {
      // Abort when the last user of the request goes away (key change, unmount).
      const inflight = entry.inflight;
      if (inflight && --inflight.users <= 0) {
        inflight.controller.abort();
        entry.inflight = undefined;
      }
    };
  }, [enabled, start, entry]);

  React.useEffect(() => {
    if (!enabled || !options.refreshInterval) return;
    const id = setInterval(() => void run(), options.refreshInterval);
    return () => clearInterval(id);
  }, [enabled, options.refreshInterval, run]);

  const data = (entry.data as T | undefined) ?? options.initialData;
  return {
    data,
    error: entry.error,
    loading: enabled && data === undefined && entry.error === undefined,
    refetch: run,
  };
}

/* ─── Hooks ─────────────────────────────────────────────────────────────────── */

/** A trends query for a hook: the contract's `TrendsQuery`, `project` optional. */
export type TrendsInput = Omit<TrendsQuery, "project"> & { project?: string };
/** A funnel query for a hook. */
export type FunnelInput = Omit<FunnelQuery, "project"> & { project?: string };
/** A retention query for a hook. */
export type RetentionInput = Omit<RetentionQuery, "project"> & { project?: string };

function splitProject<Q extends { project?: string }>(
  query: Q,
  fallback: string,
): [string, Omit<Q, "project">] {
  const { project, ...body } = query;
  return [project ?? fallback, body];
}

/**
 * Trends (`POST trends`): one line per series (× breakdown value), zero-filled buckets. Pass
 * `timeZone` (an IANA name) to bucket by its local days / weeks; the default is the project's
 * `timezone` (ADR 0014).
 */
export function useTrends(
  query: TrendsInput,
  options?: HookOptions<TrendsResult>,
): ResourceState<TrendsResult> {
  const { client } = useEventsContext();
  const [project, body] = splitProject(query, options?.project ?? client.project);
  return useResource(
    stableKey(["trends", project, body]),
    (c, signal) => c.request<TrendsResult>(project, "trends", { body, signal }),
    options,
  );
}

/** A funnel (`POST funnel`): per-step counts, conversion and time to convert. */
export function useFunnel(
  query: FunnelInput,
  options?: HookOptions<FunnelResult>,
): ResourceState<FunnelResult> {
  const { client } = useEventsContext();
  const [project, body] = splitProject(query, options?.project ?? client.project);
  return useResource(
    stableKey(["funnel", project, body]),
    (c, signal) => c.request<FunnelResult>(project, "funnel", { body, signal }),
    options,
  );
}

/** Retention cohorts (`POST retention`); `timeZone` as in {@link useTrends}. */
export function useRetention(
  query: RetentionInput,
  options?: HookOptions<RetentionResult>,
): ResourceState<RetentionResult> {
  const { client } = useEventsContext();
  const [project, body] = splitProject(query, options?.project ?? client.project);
  return useResource(
    stableKey(["retention", project, body]),
    (c, signal) => c.request<RetentionResult>(project, "retention", { body, signal }),
    options,
  );
}

/** A paths query for a hook. */
export type PathsInput = Omit<PathsQuery, "project"> & { project?: string };

/**
 * Paths / flows (`POST paths`, ADR 0016): `nodes` per step (top `limit` events, the rest
 * `$other`), `links` between consecutive steps with counts and average seconds, drop-off.
 */
export function usePaths(
  query: PathsInput,
  options?: HookOptions<PathsResult>,
): ResourceState<PathsResult> {
  const { client } = useEventsContext();
  const [project, body] = splitProject(query, options?.project ?? client.project);
  return useResource(
    stableKey(["paths", project, body]),
    (c, signal) => c.request<PathsResult>(project, "paths", { body, signal }),
    options,
  );
}

/** The project's saved cohorts, by name (`GET cohorts`): for a cohort picker. */
export function useCohorts(options?: HookOptions<Cohort[]>): ResourceState<Cohort[]> {
  const { client } = useEventsContext();
  const project = options?.project ?? client.project;
  return useResource(
    stableKey(["cohorts", project]),
    async (c, signal) =>
      (await c.request<{ cohorts: Cohort[] }>(project, "cohorts", { signal })).cohorts,
    options,
  );
}

/** One page of a cohort's members (person ids) and its size. */
export interface CohortMembersPage extends Page<string> {
  size: number;
}

/**
 * A saved cohort's members and size (`GET cohorts/:id/members`; needs `persons:read`). Pass the
 * previous page's `next` as `cursor` for the next page.
 */
export function useCohortMembers(
  id: string | null | undefined,
  page: { cursor?: string; limit?: number } = {},
  options?: HookOptions<CohortMembersPage>,
): ResourceState<CohortMembersPage> {
  const { client } = useEventsContext();
  const project = options?.project ?? client.project;
  const q = new URLSearchParams();
  if (page.cursor) q.set("cursor", page.cursor);
  if (page.limit !== undefined) q.set("limit", String(page.limit));
  const qs = q.size ? `?${q}` : "";
  return useResource(
    stableKey(["cohort-members", project, id ?? null, qs]),
    (c, signal) =>
      c.request<CohortMembersPage>(
        project,
        `cohorts/${encodeURIComponent(id ?? "")}/members${qs}`,
        { signal },
      ),
    { ...options, enabled: (options?.enabled ?? true) && !!id },
  );
}

/** Whose timeline {@link useTimeline} reads: a person, an account, or one distinct id. */
export type TimelineTarget = { personId: string } | { groupId: string } | { distinctId: string };

/** What {@link useTimeline} returns: the loaded events plus paging. */
export interface TimelineState extends ResourceState<StoredEvent[]> {
  /** More (older) events exist. */
  hasMore: boolean;
  /** Load the next page (no-op while one is loading or at the end). */
  loadMore: () => Promise<void>;
  /** A next page is loading. */
  loadingMore: boolean;
}

function timelinePath(target: TimelineTarget, cursor: string | undefined, limit: number): string {
  const q = new URLSearchParams({ limit: String(limit) });
  if (cursor) q.set("cursor", cursor);
  if ("personId" in target) return `persons/${encodeURIComponent(target.personId)}/events?${q}`;
  if ("groupId" in target) return `groups/${encodeURIComponent(target.groupId)}/events?${q}`;
  q.set("distinctId", target.distinctId);
  return `events?${q}`;
}

/**
 * A timeline, newest first: a person's (every distinct id merged into them), an account's, or one
 * distinct id's. `loadMore()` appends older pages.
 */
export function useTimeline(
  target: TimelineTarget & { limit?: number },
  options?: HookOptions<Page<StoredEvent>>,
): TimelineState {
  const { client } = useEventsContext();
  const project = options?.project ?? client.project;
  const limit = target.limit ?? 50;
  const first = useResource(
    stableKey(["timeline", project, target, limit]),
    (c, signal) =>
      c.request<Page<StoredEvent>>(project, timelinePath(target, undefined, limit), { signal }),
    options,
  );
  const [more, setMore] = React.useState<{
    key: string;
    pages: Page<StoredEvent>[];
    loading: boolean;
  }>({ key: "", pages: [], loading: false });
  const key = stableKey([project, target, limit, first.data?.next ?? null]);
  const pages = more.key === key ? more.pages : [];
  const lastNext = pages.length ? pages[pages.length - 1]!.next : (first.data?.next ?? null);
  const loadingMore = more.key === key && more.loading;

  const loadMore = async () => {
    if (!lastNext || loadingMore) return;
    setMore({ key, pages, loading: true });
    try {
      const page = await client.request<Page<StoredEvent>>(
        project,
        timelinePath(target, lastNext, limit),
      );
      setMore({ key, pages: [...pages, page], loading: false });
    } catch {
      setMore({ key, pages, loading: false });
    }
  };

  return {
    data: first.data ? [...first.data.items, ...pages.flatMap((p) => p.items)] : undefined,
    error: first.error,
    loading: first.loading,
    refetch: async () => {
      setMore({ key: "", pages: [], loading: false });
      await first.refetch();
    },
    hasMore: !!lastNext,
    loadMore,
    loadingMore,
  };
}

/** One person: traits, distinct ids, accounts, first / last seen. */
export function usePerson(
  id: string | null | undefined,
  options?: HookOptions<Person>,
): ResourceState<Person> {
  const { client } = useEventsContext();
  const project = options?.project ?? client.project;
  return useResource(
    stableKey(["person", project, id ?? null]),
    (c, signal) =>
      c.request<Person>(project, `persons/${encodeURIComponent(id ?? "")}`, { signal }),
    { ...options, enabled: (options?.enabled ?? true) && !!id },
  );
}

/** One account (Segment group). */
export function useGroup(
  id: string | null | undefined,
  options?: HookOptions<Group>,
): ResourceState<Group> {
  const { client } = useEventsContext();
  const project = options?.project ?? client.project;
  return useResource(
    stableKey(["group", project, id ?? null]),
    (c, signal) => c.request<Group>(project, `groups/${encodeURIComponent(id ?? "")}`, { signal }),
    { ...options, enabled: (options?.enabled ?? true) && !!id },
  );
}

/** The project's event names by volume (pickers). */
export function useEventNames(
  options?: HookOptions<EventNameStat[]>,
): ResourceState<EventNameStat[]> {
  const { client } = useEventsContext();
  const project = options?.project ?? client.project;
  return useResource(
    stableKey(["event-names", project]),
    async (c, signal) =>
      (await c.request<{ events: EventNameStat[] }>(project, "event-names", { signal })).events,
    options,
  );
}

export type {
  Cohort,
  EventNameStat,
  FunnelResult,
  Group,
  Page,
  PathsResult,
  Person,
  RetentionResult,
  StoredEvent,
  TrendsResult,
};

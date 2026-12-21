// @vitest-environment happy-dom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  createEventsClient,
  EventsProvider,
  EventsRequestError,
  stableKey,
  useCohortMembers,
  useCohorts,
  useEventNames,
  useFunnel,
  usePaths,
  usePerson,
  useRetention,
  useTimeline,
  useTrends,
  type FetchLike,
  type TrendsInput,
} from "../src/react/index.tsx";
import type { Person, StoredEvent } from "../src/schema.ts";
import type { Page, TrendsResult } from "../src/store/contract.ts";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const trendsResult: TrendsResult = {
  lines: [
    {
      series: 0,
      label: "Signed Up",
      buckets: [{ at: "2026-12-01T00:00:00.000Z", value: 3 }],
      total: 3,
    },
  ],
};

const query: TrendsInput = {
  from: "2026-12-01",
  to: "2026-12-02",
  interval: "day",
  series: [{ event: "Signed Up", math: "total" }],
};

/** A fetch double that records calls and answers with `handler`. */
function mockFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn: FetchLike = async (input, init = {}) => {
    const url = String(input);
    calls.push({ url, init });
    return handler(url, init);
  };
  return { fn, calls };
}

function Trends({ q = query }: { q?: TrendsInput }) {
  const { data, loading, error } = useTrends({ ...q });
  if (loading) return <p>loading</p>;
  if (error) return <p>error: {(error as Error).message}</p>;
  return <p data-testid="total">{data?.lines[0]?.total}</p>;
}

describe("createEventsClient", () => {
  test("posts JSON under the project with the bearer token, and maps errors", async () => {
    const { fn, calls } = mockFetch((url) =>
      url.endsWith("/bad") ? json({ error: "Nope", code: "VALIDATION" }, 400) : json({ ok: true }),
    );
    const client = createEventsClient({
      apiBaseUrl: "https://a.test/events/",
      token: "evt_x",
      fetch: fn,
      project: "app",
    });
    expect(await client.request("app", "trends", { body: { a: 1 } })).toEqual({ ok: true });
    expect(calls[0]!.url).toBe("https://a.test/events/api/projects/app/trends");
    expect(calls[0]!.init.method).toBe("POST");
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer evt_x");
    expect(calls[0]!.init.body).toBe('{"a":1}');
    const err = await client.request("app", "bad").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EventsRequestError);
    expect(err).toMatchObject({
      status: 400,
      code: "VALIDATION",
      message: "Nope",
      name: "EventsRequestError",
    });
  });

  test("a bodyless POST carries the CSRF header (the panel's check, kit 0.1.7); JSON and GET don't", async () => {
    const { fn, calls } = mockFetch(() => json({ ok: true }));
    const client = createEventsClient({ apiBaseUrl: "", fetch: fn });
    await client.request("app", "keys", { method: "POST" });
    await client.request("app", "trends", { body: {} });
    await client.request("app", "events");
    const header = (i: number) =>
      (calls[i]!.init.headers as Record<string, string>)["x-xtandard-csrf"];
    expect(header(0)).toBe("1");
    expect(header(1)).toBeUndefined();
    expect(header(2)).toBeUndefined();
  });

  test("a non-JSON error body falls back to the status text", async () => {
    const { fn } = mockFetch(
      () => new Response("boom", { status: 502, statusText: "Bad Gateway" }),
    );
    const client = createEventsClient({ apiBaseUrl: "", fetch: fn });
    await expect(client.request("default", "x")).rejects.toMatchObject({
      status: 502,
      message: "Bad Gateway",
    });
  });
});

describe("stableKey", () => {
  test("ignores object key order, keeps array order", () => {
    expect(stableKey({ b: 1, a: { d: 2, c: 3 } })).toBe(stableKey({ a: { c: 3, d: 2 }, b: 1 }));
    expect(stableKey([1, 2])).not.toBe(stableKey([2, 1]));
  });
});

describe("hooks", () => {
  test("useTrends loads once per stable key, even with inline object literals", async () => {
    const { fn, calls } = mockFetch(() => json(trendsResult));
    const ui = (n: number) => (
      <EventsProvider apiBaseUrl="/events" fetch={fn}>
        <Trends key="t" q={{ ...query, series: [{ math: "total", event: "Signed Up" }] }} />
        <span>{n}</span>
      </EventsProvider>
    );
    const { rerender } = render(ui(1));
    expect(screen.getByText("loading")).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId("total").textContent).toBe("3"));
    rerender(ui(2));
    rerender(ui(3));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("/events/api/projects/default/trends");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ ...query });
  });

  test("components under one provider share one request", async () => {
    const { fn, calls } = mockFetch(() => json(trendsResult));
    render(
      <EventsProvider apiBaseUrl="" fetch={fn}>
        <Trends />
        <Trends />
      </EventsProvider>,
    );
    await waitFor(() => expect(screen.getAllByTestId("total")).toHaveLength(2));
    expect(calls).toHaveLength(1);
  });

  test("errors surface as EventsRequestError; refetch recovers", async () => {
    let fail = true;
    const { fn } = mockFetch(() =>
      fail ? json({ error: "Range too long" }, 400) : json(trendsResult),
    );
    let refetch: () => Promise<void> = async () => {};
    function Probe() {
      const r = useTrends(query);
      refetch = r.refetch;
      return (
        <p>
          {r.error
            ? `error: ${(r.error as Error).message}`
            : r.data
              ? `total ${r.data.lines[0]!.total}`
              : "…"}
        </p>
      );
    }
    render(
      <EventsProvider apiBaseUrl="" fetch={fn}>
        <Probe />
      </EventsProvider>,
    );
    await screen.findByText("error: Range too long");
    fail = false;
    await act(() => refetch());
    await screen.findByText("total 3");
  });

  test("unmounting aborts the request in flight", async () => {
    let signal: AbortSignal | undefined;
    const { fn } = mockFetch(
      (_url, init) =>
        new Promise<Response>((_, reject) => {
          signal = init.signal ?? undefined;
          init.signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        }),
    );
    const { unmount } = render(
      <EventsProvider apiBaseUrl="" fetch={fn}>
        <Trends />
      </EventsProvider>,
    );
    await waitFor(() => expect(signal).toBeDefined());
    unmount();
    expect(signal!.aborted).toBe(true);
  });

  test("a new token refetches with the new credentials", async () => {
    const { fn, calls } = mockFetch(() => json(trendsResult));
    const ui = (token: string) => (
      <EventsProvider apiBaseUrl="" token={token} fetch={fn}>
        <Trends />
      </EventsProvider>
    );
    const { rerender } = render(ui("evt_a"));
    await screen.findByTestId("total");
    rerender(ui("evt_b"));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect((calls[1]!.init.headers as Record<string, string>).authorization).toBe("Bearer evt_b");
  });

  test("enabled: false and a missing person id skip the request", async () => {
    const { fn, calls } = mockFetch(() => json({}));
    function Probe() {
      const p = usePerson(null);
      const t = useTrends(query, { enabled: false });
      return <p>{`${p.loading}/${t.loading}`}</p>;
    }
    render(
      <EventsProvider apiBaseUrl="" fetch={fn}>
        <Probe />
      </EventsProvider>,
    );
    expect(screen.getByText("false/false")).toBeTruthy();
    await new Promise((r) => setTimeout(r, 10));
    expect(calls).toHaveLength(0);
  });

  test("useFunnel, useRetention, usePerson and useEventNames hit their routes", async () => {
    const person: Person = {
      id: "p1",
      project: "app",
      distinctIds: ["u1"],
      traits: { name: "Ada" },
      identified: true,
      firstSeen: 1,
      lastSeen: 2,
      groups: [],
    };
    const { fn, calls } = mockFetch((url) => {
      if (url.endsWith("/funnel")) return json({ overall: { steps: [] } });
      if (url.endsWith("/retention")) return json({ interval: "week", periods: 1, cohorts: [] });
      if (url.includes("/persons/")) return json(person);
      return json({ events: [{ event: "Signed Up", type: "track", count: 2, lastSeen: 1 }] });
    });
    function Probe() {
      const f = useFunnel({ from: 0, to: 1, steps: [{ event: "a" }, { event: "b" }] });
      const r = useRetention({ from: 0, to: 1, interval: "week" });
      const p = usePerson("p 1");
      const n = useEventNames({ project: "other" });
      return (
        <p>
          {[
            f.data ? "f" : "",
            r.data ? "r" : "",
            p.data?.traits.name ?? "",
            n.data?.[0]?.event ?? "",
          ].join("|")}
        </p>
      );
    }
    render(
      <EventsProvider apiBaseUrl="" project="app" fetch={fn}>
        <Probe />
      </EventsProvider>,
    );
    await screen.findByText("f|r|Ada|Signed Up");
    expect(calls.map((c) => c.url).sort()).toEqual([
      "/api/projects/app/funnel",
      "/api/projects/app/persons/p%201",
      "/api/projects/app/retention",
      "/api/projects/other/event-names",
    ]);
  });

  test("usePaths, useCohorts and useCohortMembers hit their routes (ADR 0016)", async () => {
    const { fn, calls } = mockFetch((url, init) => {
      if (url.endsWith("/paths")) {
        expect(JSON.parse(String(init.body))).toMatchObject({ start: "Signed Up", steps: 3 });
        return json({ direction: "after", units: 4, nodes: [], links: [] });
      }
      if (url.endsWith("/cohorts")) return json({ cohorts: [{ id: "coh_1", name: "Buyers" }] });
      return json({ items: ["p1"], next: null, size: 1 });
    });
    function Probe() {
      const p = usePaths({ from: 0, to: 1, start: "Signed Up", steps: 3 });
      const c = useCohorts();
      const m = useCohortMembers(c.data?.[0]?.id, { limit: 10 });
      const idle = useCohortMembers(null);
      return (
        <p>
          {[p.data?.units ?? "", c.data?.[0]?.name ?? "", m.data?.size ?? "", idle.loading].join(
            "|",
          )}
        </p>
      );
    }
    render(
      <EventsProvider apiBaseUrl="" project="app" fetch={fn}>
        <Probe />
      </EventsProvider>,
    );
    await screen.findByText("4|Buyers|1|false");
    expect(calls.map((c) => c.url).sort()).toEqual([
      "/api/projects/app/cohorts",
      "/api/projects/app/cohorts/coh_1/members?limit=10",
      "/api/projects/app/paths",
    ]);
  });

  test("useTimeline pages with the cursor and appends older events", async () => {
    const ev = (id: string) => ({ id, event: "x" }) as unknown as StoredEvent;
    const { fn, calls } = mockFetch((url) =>
      json(
        (url.includes("cursor=c1")
          ? { items: [ev("e3")], next: null }
          : { items: [ev("e1"), ev("e2")], next: "c1" }) satisfies Page<StoredEvent>,
      ),
    );
    let more: () => Promise<void> = async () => {};
    function Probe() {
      const t = useTimeline({ personId: "p1", limit: 2 });
      more = t.loadMore;
      return <p>{`${(t.data ?? []).map((e) => e.id).join(",")} more=${t.hasMore}`}</p>;
    }
    render(
      <EventsProvider apiBaseUrl="" fetch={fn}>
        <Probe />
      </EventsProvider>,
    );
    await screen.findByText("e1,e2 more=true");
    await act(() => more());
    await screen.findByText("e1,e2,e3 more=false");
    expect(calls[0]!.url).toBe("/api/projects/default/persons/p1/events?limit=2");
    expect(calls[1]!.url).toBe("/api/projects/default/persons/p1/events?limit=2&cursor=c1");
  });

  test("useTimeline by distinct id or account uses the right route", async () => {
    const { fn, calls } = mockFetch(() => json({ items: [], next: null }));
    function Probe() {
      useTimeline({ distinctId: "anon 1" });
      useTimeline({ groupId: "acme" });
      return null;
    }
    render(
      <EventsProvider apiBaseUrl="" fetch={fn}>
        <Probe />
      </EventsProvider>,
    );
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls.map((c) => c.url).sort()).toEqual([
      "/api/projects/default/events?limit=50&distinctId=anon+1",
      "/api/projects/default/groups/acme/events?limit=50",
    ]);
  });

  test("server rendering fetches nothing and shows initialData or loading", () => {
    const { fn, calls } = mockFetch(() => json(trendsResult));
    function Probe() {
      const a = useTrends(query);
      const b = useTrends({ ...query, interval: "week" }, { initialData: trendsResult });
      return <p>{`${a.loading}:${b.data?.lines[0]?.total}`}</p>;
    }
    const html = renderToString(
      <EventsProvider apiBaseUrl="" fetch={fn}>
        <Probe />
      </EventsProvider>,
    );
    expect(html).toContain("true:3");
    expect(calls).toHaveLength(0);
  });

  test("hooks outside a provider throw a helpful error", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() => render(<Trends />)).toThrow(/EventsProvider/);
  });
});

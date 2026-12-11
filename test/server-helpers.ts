import { createEvents, type EventsOptions } from "../src/engine.ts";
import type { AnyEvents } from "../src/server/ingest.ts";
import { createFetchHandler, type EventsPanelOptions } from "../src/server/create-fetch-handler.ts";
import { createMemoryEventStore, type MemoryEventStoreOptions } from "../src/store/memory.ts";
import { createMemoryStorage } from "../src/storage/memory.ts";

/** A fixed "now" inside the reports' range. */
export const NOW = Date.parse("2026-12-01T12:00:00Z");
export const DAY = 86_400_000;

/** The static write keys of the test projects. */
export const KEY = "wk_app_static";
export const OTHER_KEY = "wk_other_static";

/** An engine with two static projects (`app`, `other`), memory storage and a fixed clock. */
export function setupEngine(
  // oxlint-disable-next-line no-explicit-any -- tests mix catalog and catalog-free engines
  extra: Partial<EventsOptions<any>> = {},
  store: MemoryEventStoreOptions = {},
): AnyEvents {
  return createEvents({
    store: createMemoryEventStore(store),
    storage: createMemoryStorage(),
    projects: [
      { id: "app", name: "App", writeKeys: [KEY], ipMode: "keep" },
      { id: "other", name: "Other", writeKeys: [OTHER_KEY] },
    ],
    now: () => NOW,
    ...extra,
  });
}

/** The handler over {@link setupEngine} (no UI dir). */
export function setup(
  options: Partial<EventsPanelOptions> = {},
  // oxlint-disable-next-line no-explicit-any -- see setupEngine
  engine: Partial<EventsOptions<any>> = {},
  store: MemoryEventStoreOptions = {},
) {
  const events = options.events ?? setupEngine(engine, store);
  const handler = createFetchHandler({ events, uiDir: "/no/such/ui", ...options });
  return { events, handler };
}

/** `Authorization: Basic base64(key:)`. */
export const basic = (key: string): string => `Basic ${btoa(`${key}:`)}`;

/** A request to `http://localhost{path}`. */
export const req = (path: string, init: RequestInit & { json?: unknown } = {}): Request => {
  const { json, ...rest } = init;
  return new Request(`http://localhost${path}`, {
    ...rest,
    ...(json !== undefined
      ? {
          method: rest.method ?? "POST",
          body: JSON.stringify(json),
          headers: { "content-type": "application/json", ...(rest.headers as object) },
        }
      : {}),
  });
};

/** Parse a JSON response. */
export const body = async <T = Record<string, unknown>>(r: Response): Promise<T> =>
  (await r.json()) as T;

/** A small dataset: two users in `acme`, one in `globex`, an anonymous visitor. */
export async function seed(events: AnyEvents): Promise<void> {
  const t = (h: number) => new Date(NOW - DAY + h * 3_600_000).toISOString();
  await events.ingest(
    [
      {
        type: "identify",
        userId: "u1",
        anonymousId: "a1",
        traits: { email: "ana@acme.test", name: "Ana" },
        timestamp: t(0),
      },
      { type: "group", userId: "u1", groupId: "acme", traits: { name: "Acme" }, timestamp: t(1) },
      {
        type: "track",
        userId: "u1",
        event: "Signed Up",
        properties: { plan: "pro" },
        timestamp: t(2),
      },
      {
        type: "track",
        userId: "u1",
        event: "Purchased",
        properties: { amount: 30 },
        timestamp: t(3),
      },
      { type: "identify", userId: "u2", traits: { email: "bo@acme.test" }, timestamp: t(4) },
      { type: "group", userId: "u2", groupId: "acme", timestamp: t(5) },
      { type: "track", userId: "u2", event: "Signed Up", timestamp: t(6) },
      { type: "identify", userId: "u3", traits: { email: "cy@globex.test" }, timestamp: t(7) },
      {
        type: "group",
        userId: "u3",
        groupId: "globex",
        traits: { name: "Globex" },
        timestamp: t(8),
      },
      { type: "track", userId: "u3", event: "Signed Up", timestamp: t(9) },
      {
        type: "track",
        userId: "u3",
        event: "Purchased",
        properties: { amount: 12 },
        timestamp: t(10),
      },
      {
        type: "page",
        anonymousId: "anon",
        name: "Home",
        properties: { path: "/" },
        timestamp: t(11),
      },
    ],
    { project: "app" },
  );
}

/**
 * The real `@segment/analytics-node` SDK (pinned 3.1.0) against the handler on a real local port:
 * identify, track, page, group, alias and batch flushes land in the store with identity merges and
 * `groupId`; a batch retried after a 5xx is not stored twice.
 */
import { Analytics } from "@segment/analytics-node";
import { startServer, type RunningServer } from "@xtandard/kit/cli";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { AnyEvents } from "../src/server/ingest.ts";
import { createFetchHandler } from "../src/server/create-fetch-handler.ts";
import { KEY, setupEngine } from "./server-helpers.ts";

let server: RunningServer;
let events: AnyEvents;
let host: string;
/** Batches the SDK posted (path + Basic user), in order. */
const posted: { path: string; auth: string | null; count: number }[] = [];
/** Answer the next N batch posts with 503 *after* ingesting them (simulates a lost response). */
let failNext = 0;

beforeAll(async () => {
  events = setupEngine({ now: () => Date.now() });
  const handler = createFetchHandler({ events, basePath: "/ev", uiDir: "/no/such/ui" });
  server = await startServer(
    0,
    async (request) => {
      const url = new URL(request.url);
      const clone = request.clone();
      const body = (await clone.json().catch(() => ({}))) as { batch?: unknown[] };
      posted.push({
        path: url.pathname,
        auth: request.headers.get("authorization"),
        count: body.batch?.length ?? 0,
      });
      const response = await handler.fetch(request, { ip: "127.0.0.1" });
      if (failNext > 0 && url.pathname.endsWith("/v1/batch")) {
        failNext--;
        return new Response("try again", { status: 503 });
      }
      return response;
    },
    { node: true },
  );
  host = `http://localhost:${server.port}`;
});

afterAll(async () => {
  await server?.stop();
});

const sdk = (extra: Partial<ConstructorParameters<typeof Analytics>[0]> = {}) =>
  new Analytics({
    writeKey: KEY,
    host,
    // The SDK resolves `path` against `host` (dropping host's path): a basePath goes here.
    path: "/ev/v1/batch",
    flushInterval: 50,
    maxEventsInBatch: 15,
    maxRetries: 3,
    httpRequestTimeout: 5000,
    ...extra,
  });

const stored = async (filter: { distinctId?: string } = {}) =>
  (await events.query.events({ project: "app", limit: 500, includeBots: true, ...filter })).items;

describe("@segment/analytics-node → /v1/batch", () => {
  test("identify, track, page, group, alias + flush: stored, merged, grouped", async () => {
    const analytics = sdk();
    analytics.track({
      anonymousId: "anon-1",
      event: "Viewed Pricing",
      properties: { tier: "pro" },
    });
    analytics.page({ anonymousId: "anon-1", name: "Pricing", properties: { path: "/pricing" } });
    analytics.identify({
      userId: "user-1",
      anonymousId: "anon-1",
      traits: { email: "user1@example.test", name: "User One" },
    });
    analytics.group({ userId: "user-1", groupId: "org-1", traits: { name: "Org One" } });
    analytics.track({ userId: "user-1", event: "Signed Up", properties: { plan: "pro" } });
    analytics.alias({ userId: "user-1", previousId: "legacy-1" });
    await analytics.closeAndFlush({ timeout: 5000 });

    expect(
      posted.some((p) => p.path === "/ev/v1/batch" && p.auth === `Basic ${btoa(`${KEY}:`)}`),
    ).toBe(true);
    const all = await stored();
    expect(all.map((e) => e.event).sort()).toEqual(
      ["$alias", "$group", "$identify", "$page", "Signed Up", "Viewed Pricing"].sort(),
    );
    // SDK context survives (library name), messageIds are the SDK's.
    expect(all.every((e) => typeof e.messageId === "string" && e.messageId.length > 0)).toBe(true);
    expect(all[0]!.context.library).toMatchObject({ name: "@segment/analytics-node" });

    // Identity: the anonymous pre-signup events, the user and the alias are one person.
    const person = await events.persons.byDistinctId("app", "user-1");
    expect(person).not.toBeNull();
    expect([...person!.distinctIds].sort()).toEqual(["anon-1", "legacy-1", "user-1"]);
    expect(person!.traits).toMatchObject({ email: "user1@example.test", name: "User One" });
    const timeline = await events.persons.timeline({
      project: "app",
      personId: person!.id,
      limit: 50,
    });
    expect(timeline.items.map((e) => e.event)).toContain("Viewed Pricing");

    // Group: events after the group call carry groupId; the account exists.
    const signedUp = all.find((e) => e.event === "Signed Up")!;
    expect(signedUp.groupId).toBe("org-1");
    expect(await events.groups.get("app", "org-1")).toMatchObject({ traits: { name: "Org One" } });
  });

  test("batch flush: many events in several /v1/batch posts", async () => {
    const before = posted.length;
    const analytics = sdk();
    for (let i = 0; i < 40; i++) {
      analytics.track({ userId: "bulk-user", event: "Bulk", properties: { i } });
    }
    await analytics.closeAndFlush({ timeout: 5000 });
    const batches = posted.slice(before).filter((p) => p.path === "/ev/v1/batch");
    expect(batches.length).toBeGreaterThanOrEqual(3);
    expect(batches.reduce((n, b) => n + b.count, 0)).toBe(40);
    const bulk = await stored({ distinctId: "bulk-user" });
    expect(bulk).toHaveLength(40);
    expect(new Set(bulk.map((e) => e.properties.i)).size).toBe(40);
  });

  test("a batch retried after a 5xx is stored once (messageId idempotency)", async () => {
    const before = posted.length;
    failNext = 1;
    const analytics = sdk();
    analytics.track({ userId: "retry-user", event: "Retried", messageId: "retry-msg-1" });
    analytics.track({ userId: "retry-user", event: "Retried Too" });
    await analytics.closeAndFlush({ timeout: 10_000 });
    const attempts = posted.slice(before).filter((p) => p.path === "/ev/v1/batch");
    expect(attempts.length).toBeGreaterThanOrEqual(2); // the failed one + the retry
    const events = await stored({ distinctId: "retry-user" });
    expect(events.map((e) => e.event).sort()).toEqual(["Retried", "Retried Too"]);
    expect(events.find((e) => e.event === "Retried")!.messageId).toBe("retry-msg-1");
  });

  test("a wrong write key is rejected (the SDK reports the error)", async () => {
    const errors: unknown[] = [];
    const analytics = sdk({ writeKey: "wk_wrong", maxRetries: 0 });
    analytics.on("error", (e) => errors.push(e));
    analytics.track({ userId: "nobody", event: "Nope" });
    await analytics.closeAndFlush({ timeout: 5000 });
    expect(errors.length).toBeGreaterThan(0);
    expect(await stored({ distinctId: "nobody" })).toEqual([]);
  });
});

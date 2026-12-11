/**
 * Every adapter mounts ingest + API + panel under a base path and hands the engine the client IP.
 * Elysia 2 lives in `test/elysia2.test.ts` (its own vitest project).
 */
import type { AddressInfo } from "node:net";
import express from "express";
import { Elysia } from "elysia";
import { Hono } from "hono";
import { describe, expect, test } from "vitest";
import { eventsPanel as bunPanel } from "../src/adapters/bun.ts";
import { eventsElysia, eventsPanel as elysiaPanel } from "../src/adapters/elysia.ts";
import { eventsPanel as expressPanel } from "../src/adapters/express.ts";
import { eventsPanel as honoPanel, honoConnection } from "../src/adapters/hono.ts";
import { eventsPanel as nextPanel, toNextHandler } from "../src/adapters/next.ts";
import { KEY, basic, setupEngine } from "./server-helpers.ts";

const track = (base: string, userId: string, headers: Record<string, string> = {}) =>
  new Request(`${base}/v1/track`, {
    method: "POST",
    headers: { authorization: basic(KEY), "content-type": "application/json", ...headers },
    body: JSON.stringify({ userId, event: "Adapter", messageId: `m-${userId}` }),
  });

async function lastIp(events: ReturnType<typeof setupEngine>, userId: string) {
  const page = await events.query.events({ project: "app", distinctId: userId });
  return page.items[0]?.ip;
}

describe("adapters", () => {
  test("bun: the panel is the fetch handler; Bun's server is the second argument", async () => {
    const events = setupEngine();
    const panel = bunPanel({ events, basePath: "/events", uiDir: "/no/such/ui" });
    const r = await panel.fetch(track("http://localhost/events", "bun-user"), {
      requestIP: () => ({ address: "192.0.2.10" }),
    });
    expect(r.status).toBe(200);
    expect(await lastIp(events, "bun-user")).toBe("192.0.2.10");
    expect((await panel.fetch(new Request("http://localhost/events/api/config"))).status).toBe(200);
  });

  test("hono: sub-app under app.route; IP from the Bun / Node env", async () => {
    const events = setupEngine();
    const app = new Hono();
    app.route("/events", honoPanel({ events, basePath: "/events", uiDir: "/no/such/ui" }));
    const r = await app.fetch(track("http://localhost/events", "hono-user"), {
      requestIP: () => ({ address: "192.0.2.11" }),
    });
    expect(r.status).toBe(200);
    expect(await lastIp(events, "hono-user")).toBe("192.0.2.11");
    const node = await app.fetch(track("http://localhost/events", "hono-node"), {
      incoming: { socket: { remoteAddress: "192.0.2.12" } },
    });
    expect(node.status).toBe(200);
    expect(await lastIp(events, "hono-node")).toBe("192.0.2.12");
    const config = await app.fetch(new Request("http://localhost/events/api/config"));
    expect(((await config.json()) as { basePath: string }).basePath).toBe("/events");
    expect(honoConnection({ env: undefined } as never)).toBeUndefined();
  });

  test("express: app.use(path, handler) on a real port; socket IP", async () => {
    const events = setupEngine();
    const handler = expressPanel({ events, basePath: "/events", uiDir: "/no/such/ui" });
    const app = express();
    app.use("/events", handler);
    const server = app.listen(0);
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/events`;
    try {
      const r = await fetch(track(base, "express-user"));
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({ success: true });
      expect(await lastIp(events, "express-user")).toMatch(/127\.0\.0\.1$/);
      const beacon = await fetch(`${base}/v1/b`, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: JSON.stringify({
          writeKey: KEY,
          batch: [{ type: "track", userId: "b", event: "B" }],
        }),
      });
      expect(beacon.status).toBe(200);
      const pre = await fetch(`${base}/v1/batch`, {
        method: "OPTIONS",
        headers: { origin: "https://site.test", "access-control-request-method": "POST" },
      });
      expect(pre.status).toBe(204);
      expect(pre.headers.get("access-control-allow-origin")).toBe("*");
      const api = await fetch(`${base}/api/projects/app/events`);
      expect(((await api.json()) as { items: unknown[] }).items).toHaveLength(2);
      expect(handler.events).toBe(events);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  test("next: toNextHandler method exports; IP via trustProxy", async () => {
    const events = setupEngine();
    const ctx = { params: Promise.resolve({}) };
    const { GET, POST, OPTIONS } = toNextHandler(
      nextPanel({ events, basePath: "/events", trustProxy: true, uiDir: "/no/such/ui" }),
    );
    const r = await POST(
      track("http://localhost/events", "next-user", { "x-forwarded-for": "198.51.100.3" }),
      ctx,
    );
    expect(r.status).toBe(200);
    expect(await lastIp(events, "next-user")).toBe("198.51.100.3");
    expect((await GET(new Request("http://localhost/events/healthcheck"), ctx)).status).toBe(200);
    const pre = await OPTIONS(
      new Request("http://localhost/events/v1/t", { method: "OPTIONS" }),
      ctx,
    );
    expect(pre.status).toBe(204);
  });

  test("elysia 1: plugin under prefix (raw body, socket IP) and mount", async () => {
    const events = setupEngine();
    const app = new Elysia().use(eventsElysia({ prefix: "/events", events, uiDir: "/no/such/ui" }));
    const r = await app.handle(track("http://localhost/events", "elysia-user"));
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ success: true });
    const beacon = await app.handle(
      new Request("http://localhost/events/v1/b", {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: JSON.stringify({
          writeKey: KEY,
          batch: [{ type: "track", userId: "eb", event: "B" }],
        }),
      }),
    );
    expect(beacon.status).toBe(200);
    const config = await app.handle(new Request("http://localhost/events/config"));
    expect(((await config.json()) as { basePath: string }).basePath).toBe("/events");
    expect((await app.handle(new Request("http://localhost/events/api/projects"))).status).toBe(
      200,
    );
    expect(app.decorator.events).toBe(events);

    const mounted = setupEngine();
    const viaMount = new Elysia().mount(
      "/m",
      elysiaPanel({ events: mounted, basePath: "/m", uiDir: "/no/such/ui" }),
    );
    expect((await viaMount.handle(track("http://localhost/m", "mount-user"))).status).toBe(200);
    expect(await mounted.query.events({ project: "app" })).toMatchObject({
      items: [expect.objectContaining({ event: "Adapter" })],
    });
  });
});

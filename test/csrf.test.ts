/**
 * The panel's CSRF check (kit 0.1.7, on by default): a cross-site form-style mutation of `/api/*`
 * answers 403; JSON, bearer tokens, trusted origins and non-browser clients pass; the Segment
 * ingest routes (`/v1/*`) are public by design and never checked. Plus the framework context the
 * adapters attach for `delegatedAuth`.
 */
import { Elysia } from "elysia";
import express from "express";
import { Hono } from "hono";
import type { AddressInfo } from "node:net";
import { describe, expect, test } from "vitest";
import { eventsElysia } from "../src/adapters/elysia.ts";
import { eventsPanel as expressPanel } from "../src/adapters/express.ts";
import { eventsPanel as honoPanel } from "../src/adapters/hono.ts";
import { delegatedAuth } from "../src/auth/delegated.ts";
import { KEY, basic, req, setup, setupEngine } from "./server-helpers.ts";

const EVIL = "https://evil.example";

/** The handler plus a stored project `dyn` (static projects' keys are read-only). */
async function mk(options: Parameters<typeof setup>[0] = {}) {
  const s = setup(options);
  await s.events.projects.create({ id: "dyn", name: "Dyn" });
  return s;
}

/** A cross-site, form-style request as a browser would send it from another site. */
const crossSite = (path: string, init: RequestInit = {}, origin = EVIL): Request =>
  req(path, {
    method: "POST",
    ...init,
    headers: { origin, "sec-fetch-site": "cross-site", ...(init.headers as object) },
  });

describe("CSRF (panel mutations)", () => {
  test("a cross-site bodyless POST answers 403 CSRF and creates nothing", async () => {
    const { events, handler } = await mk();
    const before = (await events.keys.list("dyn")).length;
    const r = await handler.fetch(crossSite("/api/projects/dyn/keys"));
    expect(r.status).toBe(403);
    expect(((await r.json()) as { code: string }).code).toBe("CSRF");
    const form = await handler.fetch(
      crossSite("/api/projects/dyn/keys", {
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "label=x",
      }),
    );
    expect(form.status).toBe(403);
    const text = await handler.fetch(
      crossSite("/api/projects", {
        headers: { "content-type": "text/plain" },
        body: JSON.stringify({ id: "pwned", name: "x" }),
      }),
    );
    expect(text.status).toBe(403);
    expect((await events.keys.list("dyn")).length).toBe(before);
    expect(await events.projects.get("pwned")).toBeNull();
  });

  test("JSON, the CSRF header, same-origin and non-browser clients pass", async () => {
    const { handler } = await mk();
    const json = await handler.fetch(
      crossSite("/api/projects/dyn/keys", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ label: "ci" }),
      }),
    );
    expect(json.status).toBe(201);
    const header = await handler.fetch(
      crossSite("/api/projects/dyn/keys", { headers: { "x-xtandard-csrf": "1" } }),
    );
    expect(header.status).toBe(201);
    const same = await handler.fetch(
      req("/api/projects/dyn/keys", {
        method: "POST",
        headers: { origin: "http://localhost", "sec-fetch-site": "same-origin" },
      }),
    );
    expect(same.status).toBe(201);
    const curl = await handler.fetch(req("/api/projects/dyn/keys", { method: "POST" }));
    expect(curl.status).toBe(201);
  });

  test("a bearer token passes (Basic is checked like a cookie)", async () => {
    const { handler } = await mk({
      auth: delegatedAuth({ authenticate: () => ({ id: "admin" }) }),
    });
    const bearer = await handler.fetch(
      crossSite("/api/projects/dyn/keys", { headers: { authorization: "Bearer abc" } }),
    );
    expect(bearer.status).toBe(201);
    const basicAuth = await handler.fetch(
      crossSite("/api/projects/dyn/keys", { headers: { authorization: basic("u") } }),
    );
    expect(basicAuth.status).toBe(403);
  });

  test("csrf.allowedOrigins and the panel's cors origins are trusted; csrf: false turns it off", async () => {
    const allowed = (await mk({ csrf: { allowedOrigins: [EVIL] } })).handler;
    expect((await allowed.fetch(crossSite("/api/projects/dyn/keys"))).status).toBe(201);
    const viaCors = (await mk({ cors: { origin: EVIL } })).handler;
    expect((await viaCors.fetch(crossSite("/api/projects/dyn/keys"))).status).toBe(201);
    const off = (await mk({ csrf: false })).handler;
    expect((await off.fetch(crossSite("/api/projects/dyn/keys"))).status).toBe(201);
    const other = (await mk({ csrf: { allowedOrigins: ["https://app.example"] } })).handler;
    expect((await other.fetch(crossSite("/api/projects/dyn/keys"))).status).toBe(403);
  });

  test("ingest is never checked: analytics.js beacons (text/plain, cross-site) still land", async () => {
    const { events, handler } = setup();
    const beacon = await handler.fetch(
      crossSite("/v1/b", {
        headers: { "content-type": "text/plain" },
        body: JSON.stringify({
          writeKey: KEY,
          batch: [{ type: "track", userId: "u", event: "B" }],
        }),
      }),
    );
    expect(beacon.status).toBe(200);
    const track = await handler.fetch(
      crossSite("/v1/track", {
        headers: { "content-type": "text/plain", authorization: basic(KEY) },
        body: JSON.stringify({ userId: "u", event: "T" }),
      }),
    );
    expect(track.status).toBe(200);
    const page = await events.query.events({ project: "app", distinctId: "u" });
    expect(page.items.map((e) => e.event).sort()).toEqual(["B", "T"]);
  });

  test("GET is never checked", async () => {
    const { handler } = setup();
    const r = await handler.fetch(
      req("/api/config", { headers: { origin: EVIL, "sec-fetch-site": "cross-site" } }),
    );
    expect(r.status).toBe(200);
  });
});

describe("framework context for delegatedAuth", () => {
  /** An auth that reads the principal the framework resolved (`user` on the context). */
  const ctxAuth = (seen: string[]) =>
    delegatedAuth<{ user?: string; get?: (k: string) => unknown }>({
      authenticate: (_request, ctx, context) => {
        seen.push(context?.adapter ?? "none");
        const user = ctx?.user ?? (ctx?.get?.("user") as string | undefined);
        return user ? { id: user } : null;
      },
    });

  test("hono: `c` is the context (c.get)", async () => {
    const seen: string[] = [];
    const app = new Hono<{ Variables: { user: string } }>();
    app.use("*", async (c, next) => {
      c.set("user", "hono-user");
      await next();
    });
    app.route(
      "/events",
      honoPanel({ events: setupEngine(), basePath: "/events", auth: ctxAuth(seen), uiDir: "/x" }),
    );
    const r = await app.fetch(new Request("http://localhost/events/api/projects"));
    expect(r.status).toBe(200);
    expect(seen).toContain("hono");
  });

  test("express: `req` is the context (req.user)", async () => {
    const seen: string[] = [];
    const app = express();
    app.use((req, _res, next) => {
      (req as unknown as { user: string }).user = "express-user";
      next();
    });
    app.use(
      "/events",
      expressPanel({
        events: setupEngine(),
        basePath: "/events",
        auth: ctxAuth(seen),
        uiDir: "/x",
      }),
    );
    const server = app.listen(0);
    await new Promise((r) => server.once("listening", r));
    try {
      const port = (server.address() as AddressInfo).port;
      const r = await fetch(`http://127.0.0.1:${port}/events/api/projects`);
      expect(r.status).toBe(200);
      expect(seen).toContain("express");
    } finally {
      server.close();
    }
  });

  test("elysia plugin: the handler context with what derive added", async () => {
    const seen: string[] = [];
    const app = new Elysia()
      .derive({ as: "global" }, () => ({ user: "elysia-user" }))
      .use(eventsElysia({ events: setupEngine(), auth: ctxAuth(seen), uiDir: "/x" }));
    const r = await app.handle(new Request("http://localhost/events/api/projects"));
    expect(r.status).toBe(200);
    expect(seen).toContain("elysia");
  });

  test("without an adapter the context is undefined (anonymous is refused)", async () => {
    const seen: string[] = [];
    const { handler } = setup({ auth: ctxAuth(seen) });
    const r = await handler.fetch(req("/api/projects"));
    expect(r.status).toBe(401);
    expect(seen).toEqual(["none"]);
  });
});

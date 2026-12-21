/**
 * Elysia **2** adapter. Runs in the kit's `elysia2` vitest project, where `elysia` resolves to the
 * `elysia-v2` devDep alias (as `tsconfig.elysia2.json` does for types).
 */
import { Elysia } from "elysia";
import { describe, expect, test } from "vitest";
import { eventsElysia, eventsPanel } from "../src/adapters/elysia2.ts";
import { delegatedAuth } from "../src/auth/delegated.ts";
import { KEY, basic, setupEngine } from "./server-helpers.ts";

const track = (base: string, userId: string) =>
  new Request(`${base}/v1/track`, {
    method: "POST",
    headers: { authorization: basic(KEY), "content-type": "application/json" },
    body: JSON.stringify({ userId, event: "Elysia2" }),
  });

describe("elysia 2 adapter", () => {
  test("plugin under prefix: ingest (raw body), beacon, API, config", async () => {
    const events = setupEngine();
    const app = new Elysia().use(eventsElysia({ prefix: "/events", events, uiDir: "/no/such/ui" }));
    const r = await app.handle(track("http://localhost/events", "e2-user"));
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ success: true });
    const beacon = await app.handle(
      new Request("http://localhost/events/v1/b", {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: JSON.stringify({
          writeKey: KEY,
          batch: [{ type: "track", userId: "b", event: "B" }],
        }),
      }),
    );
    expect(beacon.status).toBe(200);
    const config = await app.handle(new Request("http://localhost/events/config"));
    expect(((await config.json()) as { basePath: string }).basePath).toBe("/events");
    const page = await app.handle(new Request("http://localhost/events/api/projects/app/events"));
    expect(((await page.json()) as { items: unknown[] }).items).toHaveLength(2);
  });

  test("mount", async () => {
    const events = setupEngine();
    const app = new Elysia().mount(
      "/m",
      eventsPanel({ events, basePath: "/m", uiDir: "/no/such/ui" }),
    );
    expect((await app.handle(track("http://localhost/m", "mount-user"))).status).toBe(200);
    expect((await events.query.events({ project: "app" })).items).toHaveLength(1);
  });

  test("delegatedAuth receives Elysia's handler context (what derive added)", async () => {
    const seen: string[] = [];
    const auth = delegatedAuth<{ user?: string }>({
      authenticate: (_request, ctx, context) => {
        seen.push(context?.adapter ?? "none");
        return ctx?.user ? { id: ctx.user } : null;
      },
    });
    const app = new Elysia()
      .derive({ as: "global" }, () => ({ user: "e2-admin" }))
      .use(eventsElysia({ events: setupEngine(), auth, uiDir: "/no/such/ui" }));
    const r = await app.handle(new Request("http://localhost/events/api/projects"));
    expect(r.status).toBe(200);
    expect(seen).toContain("elysia");
  });
});

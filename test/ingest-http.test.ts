import { gzipSync } from "node:zlib";
import { describe, expect, test } from "vitest";
import { createIngestHandler, basicWriteKey, connectionIp } from "../src/server/ingest.ts";
import { MAX_MESSAGE_BYTES } from "../src/ingest/types.ts";
import { KEY, NOW, OTHER_KEY, basic, body, req, setup, setupEngine } from "./server-helpers.ts";

const post = (path: string, payload: unknown, headers: Record<string, string> = {}) =>
  req(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof payload === "string" ? payload : JSON.stringify(payload),
  });

const all = async (events: ReturnType<typeof setupEngine>, project = "app") =>
  (await events.query.events({ project, limit: 500, includeBots: true })).items;

describe("Segment ingest routes", () => {
  test("/v1/batch with Basic write key: stored, CORS *, { success: true }", async () => {
    const { handler, events } = setup();
    const r = await handler.fetch(
      post(
        "/v1/batch",
        {
          batch: [
            { type: "identify", userId: "u1", anonymousId: "a1", traits: { email: "a@x.test" } },
            { type: "track", userId: "u1", event: "Signed Up", properties: { plan: "pro" } },
          ],
          sentAt: new Date(NOW).toISOString(),
          context: { library: { name: "test" } },
        },
        { authorization: basic(KEY) },
      ),
      { ip: "203.0.113.7" },
    );
    expect(r.status).toBe(200);
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
    expect(await body(r)).toEqual({ success: true });
    const stored = await all(events);
    expect(stored.map((e) => e.event).sort()).toEqual(["$identify", "Signed Up"]);
    // ipMode "keep" on `app`: the socket IP from the adapter is stored; batch context merged.
    expect(stored[0]!.ip).toBe("203.0.113.7");
    expect(stored[0]!.context.library).toEqual({ name: "test" });
  });

  test("one bad message is reported in `rejected`, the rest stored", async () => {
    const { handler, events } = setup();
    const r = await handler.fetch(
      post("/v1/batch", {
        writeKey: KEY,
        batch: [
          { type: "track", userId: "u1", event: "Ok" },
          { type: "track", event: "No id" },
          {
            type: "track",
            userId: "u1",
            event: "x".repeat(10),
            properties: { big: "y".repeat(MAX_MESSAGE_BYTES) },
          },
        ],
      }),
    );
    expect(r.status).toBe(200);
    const json = await body<{ success: boolean; rejected: { index: number; code: string }[] }>(r);
    expect(json.success).toBe(true);
    expect(json.rejected.map((x) => [x.index, x.code])).toEqual([
      [1, "invalid"],
      [2, "too_large"],
    ]);
    expect((await all(events)).map((e) => e.event)).toEqual(["Ok"]);
  });

  test("a message with an out-of-range timestamp is rejected; the batch still answers 200", async () => {
    const { handler, events } = setup();
    const r = await handler.fetch(
      post("/v1/batch", {
        writeKey: KEY,
        sentAt: new Date(NOW).toISOString(),
        batch: [
          { type: "track", userId: "u1", event: "Good", timestamp: new Date(NOW).toISOString() },
          { type: "track", userId: "u1", event: "Bad", timestamp: 1e16 },
        ],
      }),
    );
    expect(r.status).toBe(200);
    const json = await body<{ success: boolean; rejected: { index: number; code: string }[] }>(r);
    expect(json.rejected.map((x) => [x.index, x.code])).toEqual([[1, "invalid"]]);
    expect((await all(events)).map((e) => e.event)).toEqual(["Good"]);
  });

  test("write key: Basic > body > per message (grouped by key, indexes kept)", async () => {
    const { handler, events } = setup();
    const r = await handler.fetch(
      post("/v1/import", {
        batch: [
          { type: "track", userId: "u1", event: "A", writeKey: KEY },
          { type: "track", userId: "u1", event: "B", writeKey: OTHER_KEY },
          { type: "track", event: "bad", writeKey: OTHER_KEY },
        ],
      }),
    );
    expect(await body(r)).toEqual({
      success: true,
      rejected: [expect.objectContaining({ index: 2, code: "invalid" })],
    });
    expect((await all(events, "app")).map((e) => e.event)).toEqual(["A"]);
    expect((await all(events, "other")).map((e) => e.event)).toEqual(["B"]);
    // The Basic key wins over the body's.
    await handler.fetch(
      post(
        "/v1/batch",
        { writeKey: KEY, batch: [{ type: "track", userId: "u", event: "C" }] },
        { authorization: basic(OTHER_KEY) },
      ),
    );
    expect((await all(events, "other")).map((e) => e.event).sort()).toEqual(["B", "C"]);
    expect(basicWriteKey(req("/", { headers: { authorization: basic("wk_x") } }))).toBe("wk_x");
    expect(basicWriteKey(req("/", { headers: { authorization: "Basic !!" } }))).toBeUndefined();
    expect(basicWriteKey(req("/", { headers: { authorization: "Bearer x" } }))).toBeUndefined();
  });

  test("per-message keys are all resolved first: bad keys reject their messages, all bad → 401", async () => {
    const { handler, events } = setup();
    const mixed = await handler.fetch(
      post("/v1/batch", {
        batch: [
          { type: "track", userId: "u1", event: "A", writeKey: KEY },
          { type: "track", userId: "u1", event: "B", writeKey: "wk_bogus" },
          { type: "track", userId: "u1", event: "C" },
          { type: "track", userId: "u1", event: "D", writeKey: OTHER_KEY },
        ],
      }),
    );
    expect(mixed.status).toBe(200);
    expect(await body(mixed)).toEqual({
      success: true,
      rejected: [
        expect.objectContaining({ index: 1, code: "invalid_write_key" }),
        expect.objectContaining({ index: 2, code: "invalid_write_key" }),
      ],
    });
    expect((await all(events, "app")).map((e) => e.event)).toEqual(["A"]);
    expect((await all(events, "other")).map((e) => e.event)).toEqual(["D"]);

    // Every key bad → 401 and nothing stored.
    const allBad = await handler.fetch(
      post("/v1/batch", {
        batch: [
          { type: "track", userId: "u1", event: "E", writeKey: "wk_bogus" },
          { type: "track", userId: "u1", event: "F", writeKey: "wk_other_bogus" },
        ],
      }),
    );
    expect(allBad.status).toBe(401);
    expect(await body(allBad)).toMatchObject({ code: "INVALID_WRITE_KEY" });
    expect((await all(events, "app")).map((e) => e.event)).toEqual(["A"]);
  });

  test("missing / unknown / revoked write key → 401", async () => {
    const { handler, events } = setup();
    const missing = await handler.fetch(
      post("/v1/batch", { batch: [{ type: "track", userId: "u", event: "x" }] }),
    );
    expect(missing.status).toBe(401);
    expect(await body(missing)).toMatchObject({ code: "MISSING_WRITE_KEY" });
    expect(missing.headers.get("access-control-allow-origin")).toBe("*");
    const unknown = await handler.fetch(
      post("/v1/track", { userId: "u", event: "x" }, { authorization: basic("wk_nope") }),
    );
    expect(unknown.status).toBe(401);
    expect(await body(unknown)).toMatchObject({ code: "INVALID_WRITE_KEY" });
    await events.projects.create({ id: "stored" });
    const key = await events.keys.create("stored");
    const ok = await handler.fetch(
      post("/v1/track", { userId: "u", event: "x" }, { authorization: basic(key.key) }),
    );
    expect(ok.status).toBe(200);
    await events.keys.revoke(key.key);
    const revoked = await handler.fetch(
      post("/v1/track", { userId: "u", event: "x" }, { authorization: basic(key.key) }),
    );
    expect(revoked.status).toBe(401);
    const noKey = await handler.fetch(post("/v1/t", { userId: "u", event: "x" }));
    expect(noKey.status).toBe(401);
  });

  test("the six calls and the analytics.js short routes set the type", async () => {
    const { handler, events } = setup();
    const calls: [string, Record<string, unknown>, string][] = [
      ["track", { event: "Clicked" }, "Clicked"],
      ["identify", { traits: { a: 1 } }, "$identify"],
      ["page", { name: "Home" }, "$page"],
      ["screen", { name: "Main" }, "$screen"],
      ["group", { groupId: "g1" }, "$group"],
      ["alias", { previousId: "old" }, "$alias"],
    ];
    for (const [route, extra, event] of calls) {
      for (const path of [`/v1/${route}`, `/v1/${route[0]}`]) {
        // A conflicting `type` in the message loses to the route.
        const r = await handler.fetch(
          post(path, { type: "track", userId: `u-${path}`, writeKey: KEY, ...extra }),
        );
        expect(r.status, path).toBe(200);
        expect(await body(r)).toEqual({ success: true });
        const last = (await events.query.events({ project: "app", distinctId: `u-${path}` }))
          .items[0];
        expect(last?.event, path).toBe(event);
      }
    }
  });

  test("single-message routes: invalid → 400, too large → 413", async () => {
    const { handler } = setup();
    const invalid = await handler.fetch(post("/v1/track", { writeKey: KEY, event: "x" }));
    expect(invalid.status).toBe(400);
    expect(await body(invalid)).toMatchObject({ success: false, code: "INVALID_MESSAGE" });
    const big = await handler.fetch(
      post("/v1/t", {
        writeKey: KEY,
        userId: "u",
        event: "x",
        properties: { x: "y".repeat(MAX_MESSAGE_BYTES) },
      }),
    );
    expect(big.status).toBe(413);
    expect(await body(big)).toMatchObject({ code: "MESSAGE_TOO_LARGE" });
    const array = await handler.fetch(post("/v1/track", [1]));
    expect(array.status).toBe(400);
  });

  test("beacon: text/plain body with the write key inside (/v1/b)", async () => {
    const { handler, events } = setup();
    const r = await handler.fetch(
      req("/v1/b", {
        method: "POST",
        headers: { "content-type": "text/plain;charset=UTF-8" },
        body: JSON.stringify({
          writeKey: KEY,
          sentAt: new Date(NOW).toISOString(),
          batch: [
            { type: "page", anonymousId: "a9", name: "Docs", messageId: "m1" },
            { type: "track", anonymousId: "a9", event: "Read", messageId: "m2" },
          ],
        }),
      }),
    );
    expect(r.status).toBe(200);
    expect((await all(events)).map((e) => e.messageId).sort()).toEqual(["m1", "m2"]);
  });

  test("retries are idempotent (same messageId)", async () => {
    const { handler, events } = setup();
    const payload = { batch: [{ type: "track", userId: "u", event: "x", messageId: "dup-1" }] };
    for (let i = 0; i < 3; i++) {
      const r = await handler.fetch(post("/v1/batch", payload, { authorization: basic(KEY) }));
      expect(r.status).toBe(200);
    }
    expect(await all(events)).toHaveLength(1);
  });

  test("malformed bodies → 400; > 500 KB → 413; gzip bodies are accepted", async () => {
    const { handler, events } = setup();
    const bad = await handler.fetch(post("/v1/batch", "{nope", { authorization: basic(KEY) }));
    expect(bad.status).toBe(400);
    expect(await body(bad)).toMatchObject({ code: "VALIDATION" });
    const empty = await handler.fetch(post("/v1/batch", "", { authorization: basic(KEY) }));
    expect(empty.status).toBe(400);
    const notArray = await handler.fetch(
      post("/v1/batch", { batch: {} }, { authorization: basic(KEY) }),
    );
    expect(notArray.status).toBe(400);
    const huge = JSON.stringify({
      batch: Array.from({ length: 30 }, (_, i) => ({
        type: "track",
        userId: "u",
        event: `e${i}`,
        properties: { p: "x".repeat(20_000) },
      })),
    });
    const tooLarge = await handler.fetch(post("/v1/batch", huge, { authorization: basic(KEY) }));
    expect(tooLarge.status).toBe(413);
    expect(tooLarge.headers.get("access-control-allow-origin")).toBe("*");
    // A streamed body with no content-length is cut off at the limit too.
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(huge));
        controller.close();
      },
    });
    const streamed = await handler.fetch(
      new Request("http://localhost/v1/batch", {
        method: "POST",
        headers: { authorization: basic(KEY) },
        body: stream,
        duplex: "half",
      } as RequestInit),
    );
    expect(streamed.status).toBe(413);

    const zipped = gzipSync(
      JSON.stringify({ batch: [{ type: "track", userId: "z", event: "Zipped" }] }),
    );
    const gz = await handler.fetch(
      req("/v1/batch", {
        method: "POST",
        headers: { authorization: basic(KEY), "content-encoding": "gzip" },
        body: zipped,
      }),
    );
    expect(gz.status).toBe(200);
    expect((await all(events)).map((e) => e.event)).toContain("Zipped");
    const brotli = await handler.fetch(
      req("/v1/batch", {
        method: "POST",
        headers: { authorization: basic(KEY), "content-encoding": "br" },
        body: "x",
      }),
    );
    expect(brotli.status).toBe(415);
    const badGzip = await handler.fetch(
      req("/v1/batch", {
        method: "POST",
        headers: { authorization: basic(KEY), "content-encoding": "gzip" },
        body: "not gzip",
      }),
    );
    expect(badGzip.status).toBe(400);
  });

  test("CORS preflight on any /v1 path; 405 / 404 shapes", async () => {
    const { handler } = setup();
    const pre = await handler.fetch(
      req("/v1/t", {
        method: "OPTIONS",
        headers: {
          origin: "https://site.test",
          "access-control-request-method": "POST",
          "access-control-request-headers": "content-type,authorization",
        },
      }),
    );
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-origin")).toBe("*");
    expect(pre.headers.get("access-control-allow-headers")).toBe("content-type,authorization");
    expect(pre.headers.get("access-control-allow-methods")).toContain("POST");
    const get = await handler.fetch(req("/v1/batch"));
    expect(get.status).toBe(405);
    expect(get.headers.get("allow")).toContain("POST");
    const unknown = await handler.fetch(post("/v1/nope", {}));
    expect(unknown.status).toBe(404);
    const metrics = await handler.fetch(post("/v1/m", { series: [] }));
    expect(metrics.status).toBe(200);
  });

  test("settings: apiHost points at this mount (request, trustProxy, publicUrl)", async () => {
    const { handler } = setup({ basePath: "/events" });
    const r = await handler.fetch(
      new Request(`https://cdn.example.test/events/v1/projects/${KEY}/settings`),
    );
    expect(r.status).toBe(200);
    const s = await body<{ integrations: Record<string, Record<string, unknown>> }>(r);
    expect(s.integrations["Segment.io"]).toMatchObject({
      apiKey: KEY,
      apiHost: "cdn.example.test/events/v1",
      protocol: "https",
    });
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
    const unknown = await handler.fetch(req("/events/v1/projects/wk_nope/settings"));
    expect(unknown.status).toBe(401);
    const post405 = await handler.fetch(post(`/events/v1/projects/${KEY}/settings`, {}));
    expect(post405.status).toBe(405);

    const proxied = setup({ basePath: "/events", trustProxy: true }).handler;
    const viaProxy = await proxied.fetch(
      req(`/events/v1/projects/${KEY}/settings`, {
        headers: { "x-forwarded-host": "events.example.test", "x-forwarded-proto": "https" },
      }),
    );
    expect((await body<{ integrations: Record<string, unknown> }>(viaProxy)).integrations).toEqual(
      expect.objectContaining({
        "Segment.io": expect.objectContaining({
          apiHost: "events.example.test/events/v1",
          protocol: "https",
        }),
      }),
    );
    const fixed = setup({ publicUrl: "https://e.example.test/x/" }).handler;
    const viaPublic = await fixed.fetch(req(`/v1/projects/${KEY}/settings`));
    expect(
      (await body<{ integrations: Record<string, { apiHost: string }> }>(viaPublic)).integrations[
        "Segment.io"
      ]!.apiHost,
    ).toBe("e.example.test/x/v1");
  });

  test("client IP: socket by default; forwarding headers only with trustProxy", async () => {
    const headers = { authorization: basic(KEY), "x-forwarded-for": "198.51.100.1, 10.0.0.1" };
    const msg = { batch: [{ type: "track", userId: "u", event: "x", messageId: "ip-1" }] };
    const direct = setup();
    await direct.handler.fetch(post("/v1/batch", msg, headers), { ip: "192.0.2.5" });
    expect((await all(direct.events))[0]!.ip).toBe("192.0.2.5");
    const proxied = setup({ trustProxy: true });
    await proxied.handler.fetch(post("/v1/batch", msg, headers), { ip: "192.0.2.5" });
    expect((await all(proxied.events))[0]!.ip).toBe("198.51.100.1");
    // Bun's server object (requestIP) is accepted as the second argument.
    const bunLike = setup();
    await bunLike.handler.fetch(post("/v1/batch", msg, headers), {
      requestIP: () => ({ address: "192.0.2.9" }),
    });
    expect((await all(bunLike.events))[0]!.ip).toBe("192.0.2.9");
    expect(connectionIp(req("/"), { requestIP: () => null })).toBeUndefined();
    expect(
      connectionIp(req("/"), {
        requestIP: () => {
          throw new Error("closed");
        },
      }),
    ).toBeUndefined();
    expect(connectionIp(req("/"), null)).toBeUndefined();
  });

  test("the panel's readonly never blocks ingest; the engine's answers 423", async () => {
    const panelReadonly = setup({ readonly: true });
    const ok = await panelReadonly.handler.fetch(
      post("/v1/t", { userId: "u", event: "x" }, { authorization: basic(KEY) }),
    );
    expect(ok.status).toBe(200);
    const engineReadonly = setup({}, { readonly: true });
    const blocked = await engineReadonly.handler.fetch(
      post("/v1/t", { userId: "u", event: "x" }, { authorization: basic(KEY) }),
    );
    expect(blocked.status).toBe(423);
    expect(await body(blocked)).toMatchObject({ code: "READONLY" });
  });

  test("ingest: false leaves /v1 to the panel; createIngestHandler alone", async () => {
    const off = setup({ ingest: false });
    const r = await off.handler.fetch(post("/v1/t", { userId: "u", event: "x", writeKey: KEY }));
    expect(r.status).toBe(405); // the panel serves GET only outside /api
    const events = setupEngine();
    const only = createIngestHandler({ events, basePath: "/in", now: () => NOW });
    const stored = await only.fetch(
      post("/in/v1/track", { userId: "u", event: "Solo" }, { authorization: basic(KEY) }),
    );
    expect(stored.status).toBe(200);
    expect((await only.fetch(req("/in/api/config"))).status).toBe(404);
    expect((await all(events)).map((e) => e.receivedAt)).toEqual([NOW]);
  });
});

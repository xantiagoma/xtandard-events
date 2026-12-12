import { describe, expect, test } from "vitest";
import { isBot, isPreviewBot } from "../src/ingest/bots.ts";
import { headerGeo, lookupGeo } from "../src/ingest/geo.ts";
import { clientIp, dailySalt, hashIp, protectIp, sha256Hex, truncateIp } from "../src/ingest/ip.ts";
import {
  byteLength,
  normalizeMessage,
  parseTime,
  type NormalizedMessage,
} from "../src/ingest/normalize.ts";

const T0 = Date.UTC(2026, 5, 1, 12, 0, 0);
const iso = (ms: number) => new Date(ms).toISOString();

async function ok(raw: unknown, ctx: Partial<Parameters<typeof normalizeMessage>[1]> = {}) {
  const r = await normalizeMessage(raw, { receivedAt: T0, ...ctx });
  if (!r.ok) throw new Error(`rejected: ${r.reason}`);
  return r.message as NormalizedMessage;
}
async function bad(raw: unknown, ctx: Partial<Parameters<typeof normalizeMessage>[1]> = {}) {
  const r = await normalizeMessage(raw, { receivedAt: T0, ...ctx });
  if (r.ok) throw new Error("expected a rejection");
  return r;
}

describe("normalizeMessage", () => {
  test("track: fields, distinctId, defaults", async () => {
    const m = await ok({
      type: "track",
      event: "Signed Up",
      userId: "u1",
      anonymousId: "a1",
      messageId: "m1",
      properties: { plan: "pro" },
    });
    expect(m).toMatchObject({
      type: "track",
      event: "Signed Up",
      distinctId: "u1",
      userId: "u1",
      anonymousId: "a1",
      messageId: "m1",
      timestamp: T0,
      receivedAt: T0,
      sentAt: null,
      properties: { plan: "pro" },
      traits: null,
      context: {},
      ip: null,
      previousId: null,
      groupId: null,
    });
    expect((await ok({ type: "track", event: "x", anonymousId: "a" })).distinctId).toBe("a");
  });

  test("type from the route wins over the body", async () => {
    const m = await ok({ type: "page", event: "x", anonymousId: "a" }, { type: "track" });
    expect(m.type).toBe("track");
    expect(await bad({ anonymousId: "a" })).toMatchObject({ reason: "type is required" });
    expect(await bad({ type: "boom", anonymousId: "a" })).toMatchObject({
      reason: 'unknown type "boom"',
    });
  });

  test("special event names and page/screen name → properties", async () => {
    const page = await ok({
      type: "page",
      anonymousId: "a",
      name: "Pricing",
      category: "Docs",
      properties: { path: "/pricing" },
    });
    expect(page.event).toBe("$page");
    expect(page.properties).toEqual({ path: "/pricing", name: "Pricing", category: "Docs" });
    const screen = await ok({ type: "screen", userId: "u", name: "Home" });
    expect(screen).toMatchObject({ event: "$screen", properties: { name: "Home" } });
    const identify = await ok({ type: "identify", userId: "u", traits: { email: "x@y.z" } });
    expect(identify).toMatchObject({ event: "$identify", traits: { email: "x@y.z" } });
    expect((await ok({ type: "identify", userId: "u" })).traits).toEqual({});
  });

  test("required fields per type", async () => {
    expect((await bad({ type: "track", event: "x" })).reason).toMatch(/userId or anonymousId/);
    expect((await bad({ type: "track", anonymousId: "a" })).reason).toMatch(/event is required/);
    expect((await bad({ type: "track", event: "  ", anonymousId: "a" })).reason).toMatch(
      /event is required/,
    );
    expect((await bad({ type: "track", event: "$page", anonymousId: "a" })).reason).toMatch(
      /reserved/,
    );
    expect((await bad({ type: "track", event: "x".repeat(201), anonymousId: "a" })).reason).toMatch(
      /longer/,
    );
    expect((await bad({ type: "group", userId: "u" })).reason).toMatch(/groupId/);
    expect((await bad({ type: "alias", userId: "u" })).reason).toMatch(/previousId/);
    expect((await bad({ type: "alias", previousId: "a", anonymousId: "x" })).reason).toMatch(
      /previousId and userId/,
    );
    expect((await bad("nope")).reason).toMatch(/object/);
    expect((await bad([1])).reason).toMatch(/object/);
  });

  test("ids: numbers coerce, empty strings are absent, bad types reject", async () => {
    const m = await ok({ type: "group", userId: 42, groupId: 7 });
    expect(m).toMatchObject({ userId: "42", groupId: "7", distinctId: "42" });
    expect((await ok({ type: "track", event: "x", userId: "", anonymousId: "a" })).userId).toBe(
      null,
    );
    expect((await ok({ type: "track", event: "x", userId: "  ", anonymousId: "a" })).userId).toBe(
      null,
    );
    expect((await bad({ type: "track", event: "x", userId: {} })).reason).toMatch(/userId must/);
    expect((await bad({ type: "track", event: "x", userId: "u".repeat(201) })).reason).toMatch(
      /longer/,
    );
  });

  test("alias: distinctId is the userId", async () => {
    const m = await ok({ type: "alias", previousId: "anon", userId: "u1" });
    expect(m).toMatchObject({ event: "$alias", distinctId: "u1", previousId: "anon" });
  });

  test("properties / traits / context must be objects", async () => {
    for (const field of ["properties", "traits", "context"]) {
      expect(
        (await bad({ type: "track", event: "x", anonymousId: "a", [field]: [1] })).reason,
      ).toBe(`${field} must be an object`);
    }
    expect(
      (await ok({ type: "track", event: "x", anonymousId: "a", properties: null })).properties,
    ).toEqual({});
  });

  test("messageId: random when absent and there is no client timestamp", async () => {
    const base = { type: "track", event: "x", anonymousId: "a" };
    const a = await ok(base);
    const b = await ok(base);
    expect(a.messageId).not.toBe(b.messageId);
    expect(a.messageId).not.toMatch(/^h_/);
    // With only sentAt (no timestamp) it's still random.
    const c = await ok({ ...base, sentAt: iso(T0) });
    const d = await ok({ ...base, sentAt: iso(T0) });
    expect(c.messageId).not.toBe(d.messageId);
    // originalTimestamp counts as a client timestamp.
    const e = await ok({ ...base, originalTimestamp: iso(T0) });
    const f = await ok({ ...base, originalTimestamp: iso(T0) });
    expect(e.messageId).toMatch(/^h_/);
    expect(e.messageId).toBe(f.messageId);
  });

  test("messageId: deterministic hash when absent with a timestamp, ignoring sentAt / writeKey", async () => {
    const base = { type: "track", event: "x", anonymousId: "a", timestamp: iso(T0) };
    const a = await ok({ ...base, sentAt: iso(T0), writeKey: "k1" });
    const b = await ok({ ...base, sentAt: iso(T0 + 5000), writeKey: "k2" });
    const c = await ok({ ...base, properties: { n: 1 } });
    expect(a.messageId).toMatch(/^h_[0-9a-f]{32}$/);
    expect(a.messageId).toBe(b.messageId);
    expect(c.messageId).not.toBe(a.messageId);
    // Key order does not matter.
    const d = await ok({ anonymousId: "a", event: "x", timestamp: iso(T0), type: "track" });
    expect(d.messageId).toBe(a.messageId);
    // The route type counts when the body has none.
    const e = await ok({ event: "x", anonymousId: "a", timestamp: iso(T0) }, { type: "track" });
    expect(e.messageId).toBe(a.messageId);
  });

  test("messageId hash never covers context.ip (it could be brute-forced back)", async () => {
    const base = { type: "track", event: "x", userId: "u", timestamp: iso(T0) };
    const plain = await ok(base);
    const a = await ok({ ...base, context: { ip: "203.0.113.77" } });
    const b = await ok({ ...base, context: { ip: "198.51.100.1" } });
    expect(a.ip).toBe("203.0.113.77");
    expect(a.messageId).toBe(plain.messageId);
    expect(b.messageId).toBe(plain.messageId);
    // Other context fields still count.
    const c = await ok({ ...base, context: { ip: "203.0.113.77", locale: "en" } });
    expect(c.messageId).not.toBe(plain.messageId);
  });

  test("out-of-range times are rejected, never thrown", async () => {
    const base = { type: "track", event: "x", anonymousId: "a" };
    expect(await bad({ ...base, timestamp: 1e16, sentAt: iso(T0) })).toMatchObject({
      code: "invalid",
      reason: "timestamp is not a valid date",
    });
    expect(await bad({ ...base, timestamp: iso(T0), sentAt: -1e16 })).toMatchObject({
      code: "invalid",
    });
    // Anything unexpected becomes an `invalid` rejection (normalizeMessage never throws).
    const hostile = {
      ...base,
      get properties(): never {
        throw new Error("boom");
      },
    };
    expect(await bad(hostile)).toMatchObject({ code: "invalid" });
  });

  test("skew-corrected timestamps before 1970 or > 10 years before receivedAt are clamped", async () => {
    const base = { type: "track", event: "x", anonymousId: "a" };
    // sentAt far in the future: the corrected time lands at year ≈ −195,000.
    const far = await ok({ ...base, timestamp: iso(T0), sentAt: "+200000-01-01T00:00:00Z" });
    expect(far.timestamp).toBe(T0);
    expect(far.context.originalTimestamp).toBe(iso(T0));
    // 11 years before receivedAt → clamped; 9 years → kept.
    const YEAR = 365 * 86_400_000;
    const old = await ok({ ...base, timestamp: iso(T0 - 11 * YEAR), sentAt: iso(T0) });
    expect(old.timestamp).toBe(T0);
    const fine = await ok({ ...base, timestamp: iso(T0 - 9 * YEAR), sentAt: iso(T0) });
    expect(fine.timestamp).toBe(T0 - 9 * YEAR);
    // Without sentAt (imports) an old timestamp is kept as is.
    const imported = await ok({ ...base, timestamp: iso(T0 - 20 * YEAR) });
    expect(imported.timestamp).toBe(T0 - 20 * YEAR);
  });

  test("size limit: 32 KB per message", async () => {
    const big = {
      type: "track",
      event: "x",
      anonymousId: "a",
      properties: { s: "x".repeat(33_000) },
    };
    expect(await bad(big)).toMatchObject({ code: "too_large" });
    expect(byteLength("é")).toBe(2);
  });

  test("clock skew: receivedAt − (sentAt − originalTimestamp)", async () => {
    // Client clock 10 min ahead: the event happened 2 s before it was sent.
    const client = T0 + 10 * 60_000;
    const m = await ok({
      type: "track",
      event: "x",
      anonymousId: "a",
      timestamp: iso(client - 2000),
      sentAt: iso(client),
    });
    expect(m.timestamp).toBe(T0 - 2000);
    expect(m.sentAt).toBe(client);
    expect(m.context.originalTimestamp).toBe(iso(client - 2000));
    // Batch-level sentAt and originalTimestamp.
    const n = await ok(
      { type: "track", event: "x", anonymousId: "a", originalTimestamp: client - 500 },
      { sentAt: new Date(client) },
    );
    expect(n.timestamp).toBe(T0 - 500);
  });

  test("clock skew: no sentAt keeps the timestamp; future clamps; bad dates reject", async () => {
    const past = T0 - 86_400_000;
    expect(
      (await ok({ type: "track", event: "x", anonymousId: "a", timestamp: iso(past) })).timestamp,
    ).toBe(past);
    const future = T0 + 2 * 3600_000;
    expect(
      (await ok({ type: "track", event: "x", anonymousId: "a", timestamp: iso(future) })).timestamp,
    ).toBe(T0);
    const soon = T0 + 30 * 60_000;
    expect(
      (await ok({ type: "track", event: "x", anonymousId: "a", timestamp: iso(soon) })).timestamp,
    ).toBe(soon);
    expect(
      (await bad({ type: "track", event: "x", anonymousId: "a", timestamp: "yesterday" })).reason,
    ).toMatch(/timestamp/);
    expect((await bad({ type: "track", event: "x", anonymousId: "a", sentAt: {} })).reason).toMatch(
      /sentAt/,
    );
  });

  test("context: batch under message, ip removed, user agent and groupId read", async () => {
    const m = await ok(
      {
        type: "track",
        event: "x",
        anonymousId: "a",
        context: { ip: "1.2.3.4", userAgent: "UA-msg", groupId: "acme", locale: "en" },
      },
      { context: { locale: "de", library: { name: "x" } }, ip: "9.9.9.9", userAgent: "UA-req" },
    );
    expect(m.context).toEqual({
      locale: "en",
      library: { name: "x" },
      userAgent: "UA-msg",
      groupId: "acme",
    });
    expect(m).toMatchObject({ ip: "1.2.3.4", userAgent: "UA-msg", contextGroupId: "acme" });
    const n = await ok(
      { type: "track", event: "x", anonymousId: "a", context: { groupId: 5 } },
      { ip: "9.9.9.9", userAgent: "UA-req" },
    );
    expect(n).toMatchObject({ ip: "9.9.9.9", userAgent: "UA-req", contextGroupId: "5" });
  });

  test("parseTime", () => {
    expect(parseTime(undefined)).toBeUndefined();
    expect(parseTime("")).toBeUndefined();
    expect(parseTime(5)).toBe(5);
    expect(parseTime(new Date(7))).toBe(7);
    expect(parseTime(Number.POSITIVE_INFINITY)).toBeNaN();
    // Outside the Date range (±8.64e15 ms) → NaN, so the message is rejected, not thrown on.
    expect(parseTime(8.64e15)).toBe(8.64e15);
    expect(parseTime(1e16)).toBeNaN();
    expect(parseTime(-1e16)).toBeNaN();
    expect(parseTime("+300000-01-01T00:00:00Z")).toBeNaN();
    expect(parseTime(true)).toBeNaN();
  });
});

describe("bots", () => {
  const chrome =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";
  test("strict (links semantics)", () => {
    expect(isBot(chrome)).toBe(false);
    expect(isBot(undefined)).toBe(true);
    expect(isBot("abc")).toBe(true);
    expect(isBot("Googlebot/2.1 (+http://www.google.com/bot.html)")).toBe(true);
    expect(isBot("curl/8.0")).toBe(true);
    expect(isBot("MyApp/1.0 CFNetwork/1410 Darwin/22")).toBe(true);
    expect(isPreviewBot("Slackbot-LinkExpanding 1.0")).toBe(true);
    expect(isPreviewBot(chrome)).toBe(false);
    expect(isPreviewBot(null)).toBe(false);
  });

  test("lenient (ingest): only crawler / preview / monitor patterns", () => {
    const lenient = { strict: false };
    expect(isBot(undefined, lenient)).toBe(false);
    expect(isBot("curl/8.0", lenient)).toBe(false);
    expect(isBot("analytics-node/3.0 node-fetch", lenient)).toBe(false);
    expect(isBot("MyApp/1.0 CFNetwork/1410 Darwin/22", lenient)).toBe(false);
    expect(isBot(chrome, lenient)).toBe(false);
    expect(isBot("Mozilla/5.0 HeadlessChrome/120", lenient)).toBe(true);
    expect(isBot("Mozilla/5.0 (compatible; bingbot/2.0)", lenient)).toBe(true);
    expect(isBot("facebookexternalhit/1.1", lenient)).toBe(true);
  });

  test("extra patterns", () => {
    expect(isBot(chrome, { strict: false, patterns: ["Macintosh"] })).toBe(true);
    expect(isBot(chrome, { strict: false, patterns: [/chrome\/120/i] })).toBe(true);
    expect(isBot(chrome, { strict: false, patterns: ["", "nope"] })).toBe(false);
  });
});

describe("ip", () => {
  test("stored hashes are byte-identical to 0.1.0 (pinned; now computed by the kit)", async () => {
    // Values computed with the pre-kit implementation (events 0.1.0, src/ingest/ip.ts).
    const at = Date.UTC(2026, 0, 2, 12);
    expect(
      await hashIp("203.0.113.42", { project: "proj_pinned", salt: "pinned-secret" }, at),
    ).toBe("745609e200b81b519bb265ecfd347c0f");
    expect(await hashIp("2001:db8::1", { project: "p", salt: "s" }, at)).toBe(
      "860d24fd55dcba3ab0e40df06b078136",
    );
    expect(
      await protectIp(
        "198.51.100.7",
        "hash",
        { project: "default", salt: "s" },
        Date.UTC(2026, 11, 31, 23, 59, 59),
      ),
    ).toBe("3732555d28018d71af6639bc5a5d308c");
  });

  test("clientIp: the socket address (socketIp) without trustProxy, and as the fallback", () => {
    const r = new Request("http://x/", { headers: { "x-forwarded-for": "1.1.1.1" } });
    expect(clientIp(r, { socketIp: "9.9.9.9" })).toBe("9.9.9.9");
    expect(clientIp(r, { trustProxy: true, socketIp: "9.9.9.9" })).toBe("1.1.1.1");
    expect(clientIp(new Request("http://x/"), { trustProxy: true, socketIp: "9.9.9.9" })).toBe(
      "9.9.9.9",
    );
  });

  const req = (headers: Record<string, string>) => new Request("http://x/", { headers });
  test("clientIp: forwarding headers only with trustProxy", () => {
    const r = req({ "x-forwarded-for": "1.1.1.1, 10.0.0.1", "x-real-ip": "2.2.2.2" });
    expect(clientIp(r)).toBeUndefined();
    expect(clientIp(r, { fallback: "3.3.3.3" })).toBe("3.3.3.3");
    expect(clientIp(r, { trustProxy: true })).toBe("2.2.2.2");
    expect(clientIp(req({ "x-forwarded-for": "1.1.1.1, 10.0.0.1" }), { trustProxy: true })).toBe(
      "1.1.1.1",
    );
    expect(clientIp(req({ "cf-connecting-ip": " 4.4.4.4 " }), { trustProxy: true })).toBe(
      "4.4.4.4",
    );
    expect(clientIp(req({}), { trustProxy: true, fallback: "5.5.5.5" })).toBe("5.5.5.5");
    expect(clientIp(req({ "x-forwarded-for": " ," }), { trustProxy: true })).toBeUndefined();
  });

  test("truncateIp and dailySalt (links semantics)", () => {
    expect(truncateIp("203.0.113.42")).toBe("203.0.113.0");
    expect(truncateIp("2001:db8:85a3:0:0:8a2e:370:7334")).toBe("2001:db8:85a3::");
    expect(truncateIp("fe80::1%eth0")).toBe("fe80:0:0::");
    // Fails closed (kit 0.1.4): a value that is not an address is never passed through.
    for (const bad of ["1.2.3", "garbage", "256.1.1.1", "1::2::3", ""]) {
      expect(truncateIp(bad)).toBeUndefined();
    }
    expect(dailySalt("s", Date.UTC(2026, 0, 2, 23, 59))).toBe("s:2026-01-02");
    expect(dailySalt(undefined, 0)).toMatch(/^[0-9a-f]{32}:1970-01-01$/);
  });

  test("hashIp: 32 hex, stable within a UTC day, varies by day / project / secret", async () => {
    const day = Date.UTC(2026, 0, 2, 1);
    const h = await hashIp("1.2.3.4", { project: "p", salt: "s" }, day);
    expect(h).toMatch(/^[0-9a-f]{32}$/);
    expect(h).toBe((await sha256Hex(`s:2026-01-02|ip|p|1.2.3.4`)).slice(0, 32));
    expect(await hashIp("1.2.3.4", { project: "p", salt: "s" }, day + 3600_000 * 20)).toBe(h);
    expect(await hashIp("1.2.3.4", { project: "p", salt: "s" }, day + 86_400_000)).not.toBe(h);
    expect(await hashIp("1.2.3.4", { project: "q", salt: "s" }, day)).not.toBe(h);
    expect(await hashIp("1.2.3.4", { project: "p", salt: "t" }, day)).not.toBe(h);
  });

  test("protectIp modes", async () => {
    const o = { project: "p", salt: "s" };
    expect(await protectIp("1.2.3.4", "keep", o, 0)).toBe("1.2.3.4");
    expect(await protectIp("1.2.3.4", "drop", o, 0)).toBeNull();
    expect(await protectIp("1.2.3.4", "hash", o, 0)).toMatch(/^[0-9a-f]{32}$/);
    expect(await protectIp(null, "keep", o, 0)).toBeNull();
    expect(await protectIp(undefined, "hash", o, 0)).toBeNull();
  });
});

describe("geo", () => {
  const req = (headers: Record<string, string>) => new Request("http://x/", { headers });
  test("headerGeo: Cloudflare then Vercel by default", async () => {
    const geo = headerGeo();
    expect(await geo(req({ "cf-ipcountry": "de", "cf-ipcity": "Berlin" }), undefined)).toEqual({
      country: "DE",
      city: "Berlin",
    });
    expect(
      await geo(
        req({
          "x-vercel-ip-country": "US",
          "x-vercel-ip-country-region": "CA",
          "x-vercel-ip-city": "San%20Francisco",
        }),
        undefined,
      ),
    ).toEqual({ country: "US", region: "CA", city: "San Francisco" });
    expect(await geo(req({ "cf-ipcountry": "XX" }), undefined)).toBeNull();
    expect(await geo(req({ "cf-ipcity": "Somewhere" }), undefined)).toEqual({ city: "Somewhere" });
    expect(await geo(undefined, "1.2.3.4")).toBeNull();
  });

  test("headerGeo with explicit names", async () => {
    const geo = headerGeo({ country: "x-country", region: "x-region" });
    expect(await geo(req({ "x-country": "fr", "x-region": "IDF" }), undefined)).toEqual({
      country: "FR",
      region: "IDF",
    });
  });

  test("lookupGeo is safe", async () => {
    expect(await lookupGeo(undefined, undefined, "1.1.1.1")).toEqual({
      country: null,
      region: null,
      city: null,
    });
    expect(
      await lookupGeo(
        () => {
          throw new Error("boom");
        },
        undefined,
        "1.1.1.1",
      ),
    ).toEqual({ country: null, region: null, city: null });
    expect(
      await lookupGeo(async (_r, ip) => ({ country: "nl", city: ip }), undefined, "1.1.1.1"),
    ).toEqual({ country: "NL", region: null, city: "1.1.1.1" });
    expect(await lookupGeo(() => "x" as never, undefined, undefined)).toMatchObject({
      country: null,
    });
  });
});

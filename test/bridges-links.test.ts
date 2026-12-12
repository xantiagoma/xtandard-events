/**
 * The links bridge: `linksAnalyticsSink` run through `@xtandard/links`' own `AnalyticsSink`
 * conformance cases, **ported** here — links' suite (`xtandard-links/test/analytics-contract.ts`)
 * isn't importable in CI (a sibling repo; never a dependency, ADR 0010). The fixture, the expected
 * totals / breakdown orders and the reference aggregation are links' (hand-computed there and
 * pinned again here). Cases left out, by the sink's declared capabilities: hourly buckets
 * (`intervals: ["day"]`) and `deleteLink` (events are immutable).
 */
import { describe, expect, test } from "vitest";
import {
  fromLinksStoredEvent,
  linksAnalyticsSink,
  linksEventProperties,
  type LinksAnalyticsEventLike as AnalyticsEvent,
  type LinksAnalyticsQueryLike as AnalyticsQuery,
  type LinksAnalyticsResultLike as AnalyticsResult,
  type LinksClickLike as ClickEvent,
  type LinksDimension as AnalyticsDimension,
  type LinksLeadLike as LeadEvent,
  type LinksMetricsLike as AnalyticsMetrics,
  type LinksSaleLike as SaleEvent,
} from "../src/bridges/links.ts";
import { createEvents } from "../src/engine.ts";
import { createMemoryStorage } from "../src/storage/memory.ts";
import { createMemoryEventStore } from "../src/store/memory.ts";

const H = 3_600_000;
const D = 86_400_000;
const B = Date.UTC(2026, 10, 20); // the fixture day (UTC midnight)
const iso = (ms: number) => new Date(ms).toISOString();

const DIMENSIONS: AnalyticsDimension[] = [
  "link",
  "domain",
  "country",
  "continent",
  "city",
  "device",
  "os",
  "browser",
  "referrer",
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "qr",
  "variant",
];

// ─── links' reference semantics (ported from xtandard-links src/analytics/contract.ts) ───────

const NONE_KEY = "(none)";

function dimensionValue(event: AnalyticsEvent, dimension: AnalyticsDimension): string {
  switch (dimension) {
    case "link":
      return event.linkId;
    case "domain":
      return event.domain;
    case "referrer":
      return event.referrerHost ?? NONE_KEY;
    case "utm_source":
      return event.utm?.source ?? NONE_KEY;
    case "utm_medium":
      return event.utm?.medium ?? NONE_KEY;
    case "utm_campaign":
      return event.utm?.campaign ?? NONE_KEY;
    case "qr":
      return event.qr === undefined ? NONE_KEY : event.qr ? "true" : "false";
    default:
      return (event[dimension] as string | undefined) ?? NONE_KEY;
  }
}

function matchesQuery(event: AnalyticsEvent, q: AnalyticsQuery): boolean {
  if (event.tenant !== q.tenant) return false;
  const t = Date.parse(event.at);
  if (t < Date.parse(q.from) || t >= Date.parse(q.to)) return false;
  if (q.linkIds && !q.linkIds.includes(event.linkId)) return false;
  for (const [dim, values] of Object.entries(q.filters ?? {}) as [AnalyticsDimension, string[]][]) {
    if (values.length > 0 && !values.includes(dimensionValue(event, dim))) return false;
  }
  return true;
}

const metrics = (partial: Partial<AnalyticsMetrics> = {}): AnalyticsMetrics => ({
  clicks: 0,
  botClicks: 0,
  leads: 0,
  sales: 0,
  saleAmount: 0,
  uniques: 0,
  ...partial,
});

function add(m: AnalyticsMetrics, e: AnalyticsEvent) {
  if (e.type === "click") {
    if (e.bot) m.botClicks++;
    else m.clicks++;
  } else if (e.type === "lead") m.leads++;
  else {
    m.sales++;
    m.saleAmount += e.amount;
  }
}

/** links' `aggregateEvents`, with uniques = distinct visitors of non-bot clicks. */
function reference(events: readonly AnalyticsEvent[], q: AnalyticsQuery): AnalyticsResult {
  const scoped = events.filter((e) => matchesQuery(e, q));
  const visitors = (pick: (e: AnalyticsEvent) => boolean) =>
    new Set(
      scoped
        .filter(pick)
        .flatMap((e) => (e.type === "click" && !e.bot && e.visitor ? [e.visitor] : [])),
    ).size;
  const totals = metrics();
  for (const e of scoped) add(totals, e);
  totals.uniques = visitors(() => true);
  const result: AnalyticsResult = { totals };
  if (q.interval) {
    const day = (t: number) => Math.floor(t / D) * D;
    const series = [];
    for (let t = day(Date.parse(q.from)); t < Date.parse(q.to); t += D) {
      const m = metrics();
      for (const e of scoped) if (day(Date.parse(e.at)) === t) add(m, e);
      m.uniques = visitors((e) => day(Date.parse(e.at)) === t);
      series.push({ at: iso(t), ...m });
    }
    result.timeseries = series;
  }
  if (q.groupBy) {
    const groups = new Map<string, AnalyticsMetrics>();
    for (const e of scoped) {
      const key = dimensionValue(e, q.groupBy);
      if (!groups.has(key)) groups.set(key, metrics());
      add(groups.get(key)!, e);
    }
    result.breakdown = [...groups]
      .map(([key, m]) => ({
        key,
        ...m,
        uniques: visitors((e) => dimensionValue(e, q.groupBy!) === key),
      }))
      .sort(
        (a, b) =>
          b.clicks - a.clicks ||
          b.leads - a.leads ||
          b.sales - a.sales ||
          b.saleAmount - a.saleAmount ||
          (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
      )
      .slice(0, q.limit ?? 10);
  }
  return result;
}

// ─── links' fixture ───────────────────────────────────────────────────────────────────────

const LINKS: Record<string, { domain: string; slug: string }> = {
  lnk_a: { domain: "go.acme.com", slug: "a" },
  lnk_b: { domain: "acme.link", slug: "b" },
};
const base = (tenant: string, id: string, at: number, linkId: string) => ({
  id,
  at: iso(at),
  tenant,
  linkId,
  ...(LINKS[linkId] ?? { domain: "go.acme.com", slug: linkId }),
});
const click = (
  tenant: string,
  id: string,
  at: number,
  linkId: string,
  fields: Partial<Omit<ClickEvent, "type">> = {},
): ClickEvent => ({
  type: "click",
  ...base(tenant, id, at, linkId),
  destination: `https://example.com/${linkId}`,
  device: "desktop",
  os: "macOS",
  browser: "Chrome",
  referrerHost: "(direct)",
  bot: false,
  qr: false,
  ...fields,
});
const lead = (
  tenant: string,
  id: string,
  at: number,
  linkId: string,
  clickId: string,
): LeadEvent => ({
  type: "lead",
  ...base(tenant, id, at, linkId),
  clickId,
  customerId: `cus_${id}`,
  name: "Sign up",
});
const sale = (
  tenant: string,
  id: string,
  at: number,
  linkId: string,
  clickId: string,
  amount: number,
  currency: string,
  extra: Partial<SaleEvent> = {},
): SaleEvent => ({
  type: "sale",
  ...base(tenant, id, at, linkId),
  clickId,
  customerId: `cus_${clickId}`,
  name: "Purchase",
  amount,
  currency,
  ...extra,
});

function fixture() {
  const suffix = Math.random().toString(36).slice(2, 10);
  const acme = `acme-${suffix}`;
  const other = `other-${suffix}`;
  const empty = `empty-${suffix}`;
  const c1 = click(acme, "c1", B + H + 5 * 60_000, "lnk_a", {
    country: "US",
    continent: "NA",
    city: "New York",
    referrer: "https://twitter.com/acme/status/1",
    referrerHost: "twitter.com",
    utm: { source: "twitter", medium: "social", campaign: "launch" },
    variant: "a",
    visitor: "v1",
    language: "en",
  });
  const c2 = click(acme, "c2", B + H + 30 * 60_000, "lnk_a", {
    country: "US",
    continent: "NA",
    device: "mobile",
    os: "iOS",
    browser: "Safari",
    qr: true,
    variant: "b",
    visitor: "v2",
  });
  const c3 = click(acme, "c3", B + 2 * H + 10 * 60_000, "lnk_a", {
    country: "DE",
    continent: "EU",
    city: "Berlin",
    os: "Windows",
    browser: "Firefox",
    referrer: "https://www.google.com/",
    referrerHost: "google.com",
    utm: { source: "google" },
    variant: "a",
    visitor: "v1",
  });
  const c4 = click(acme, "c4", B + 2 * H + 20 * 60_000, "lnk_a", {
    country: "US",
    continent: "NA",
    device: "bot",
    os: "Other",
    browser: "Googlebot",
    bot: true,
    visitor: "v9",
  });
  const l1 = lead(acme, "l1", B + 2 * H + 30 * 60_000, "lnk_a", "c1");
  const s1 = sale(acme, "s1", B + 3 * H, "lnk_a", "c1", 4999, "USD");
  const s2 = sale(acme, "s2", B + D + 5 * H, "lnk_a", "c1", 1000, "EUR", {
    invoiceId: "inv_1",
    metadata: { plan: "pro", seats: 3, tags: ["a", "b"], nested: { ok: true, none: null } },
  });
  const c5 = click(acme, "c5", B + D + 2 * H, "lnk_b", {
    country: "GB",
    continent: "EU",
    city: "London",
    device: "mobile",
    os: "Android",
    referrerHost: "twitter.com",
    utm: { source: "newsletter", medium: "email", campaign: "launch" },
    visitor: "v3",
  });
  const c6 = click(acme, "c6", B + D + 2 * H + 30 * 60_000, "lnk_b", {
    device: "unknown",
    os: "Unknown",
    browser: "Unknown",
    qr: true,
  });
  const l2 = lead(acme, "l2", B + D + 3 * H, "lnk_b", "c5");
  const c7 = click(acme, "c7", B + 2 * D, "lnk_a", {
    country: "US",
    continent: "NA",
    visitor: "v1",
  });
  const c8 = click(acme, "c8", B - 1, "lnk_b", { country: "US", continent: "NA", visitor: "v4" });
  const o1 = click(other, "o1", B + H + 10 * 60_000, "lnk_a", { country: "US", visitor: "v1" });
  const o2 = lead(other, "o2", B + 2 * H, "lnk_a", "o1");
  const o3 = sale(other, "o3", B + 3 * H, "lnk_a", "o1", 777, "USD");
  const e = { c1, c2, c3, c4, l1, s1, s2, c5, c6, l2, c7, c8, o1, o2, o3 };
  return {
    acme,
    other,
    empty,
    R: { from: iso(B), to: iso(B + 2 * D) },
    wide: { from: iso(B - D), to: iso(B + 3 * D) },
    e,
    events: Object.values(e) as AnalyticsEvent[],
  };
}

/** Deterministic shuffle so ingestion order never matches time order. */
function shuffled<T>(items: readonly T[]): T[] {
  const out = [...items];
  let seed = 42;
  for (let i = out.length - 1; i > 0; i--) {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    const j = seed % (i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

// One engine and sink for the whole file: every test uses fresh random tenants (as links' suite).
const engine = createEvents({
  store: createMemoryEventStore(),
  storage: createMemoryStorage(),
  projects: [{ id: "links" }],
  now: () => B + 5 * D,
});
const sink = linksAnalyticsSink(engine, { project: "links" });

async function setup(ingest = true) {
  const f = fixture();
  if (ingest) await sink.ingest(shuffled(f.events));
  const full = (q: Omit<AnalyticsQuery, "tenant"> & { tenant?: string }): AnalyticsQuery => ({
    tenant: f.acme,
    ...q,
  });
  return {
    f,
    q: (q: Omit<AnalyticsQuery, "tenant"> & { tenant?: string }) => sink.query(full(q)),
    ref: (q: Omit<AnalyticsQuery, "tenant"> & { tenant?: string }) => reference(f.events, full(q)),
  };
}

describe("linksAnalyticsSink: links' AnalyticsSink contract (ported)", () => {
  test("declares capabilities; ingest([]) is a no-op", async () => {
    expect(sink.capabilities).toEqual({
      crossFilter: true,
      uniques: true,
      events: true,
      intervals: ["day"],
    });
    await expect(sink.ingest([])).resolves.toBeUndefined();
  });

  describe("totals", () => {
    test("counts clicks, bot clicks, leads, sales and sale amount", async () => {
      const c = await setup();
      const r = await c.q(c.f.R);
      expect(r.totals).toEqual(
        metrics({ clicks: 5, botClicks: 1, leads: 2, sales: 2, saleAmount: 5999, uniques: 3 }),
      );
      expect(r).toEqual(c.ref(c.f.R));
      expect(r.timeseries).toBeUndefined();
      expect(r.breakdown).toBeUndefined();
    });

    test("bot clicks never count toward clicks or uniques", async () => {
      const c = await setup();
      expect((await c.q({ ...c.f.R, filters: { device: ["bot"] } })).totals).toEqual(
        metrics({ botClicks: 1 }),
      );
    });

    test("[from, to) bounds: from inclusive, to exclusive", async () => {
      const c = await setup();
      const { c1, c2, c7, c8 } = c.f.e;
      expect((await c.q({ from: c1.at, to: c2.at })).totals).toEqual(
        metrics({ clicks: 1, uniques: 1 }),
      );
      expect((await c.q({ from: c7.at, to: iso(Date.parse(c7.at) + 1) })).totals).toEqual(
        metrics({ clicks: 1, uniques: 1 }),
      );
      expect((await c.q({ from: c8.at, to: c.f.R.from })).totals).toEqual(
        metrics({ clicks: 1, uniques: 1 }),
      );
      expect((await c.q(c.f.wide)).totals).toEqual(
        metrics({ clicks: 7, botClicks: 1, leads: 2, sales: 2, saleAmount: 5999, uniques: 4 }),
      );
      expect((await c.q({ from: c.f.R.to, to: c.f.R.to })).totals).toEqual(metrics());
    });

    test("tenants are isolated", async () => {
      const c = await setup();
      expect((await c.q({ tenant: c.f.other, ...c.f.R })).totals).toEqual(
        metrics({ clicks: 1, leads: 1, sales: 1, saleAmount: 777, uniques: 1 }),
      );
      expect((await c.q({ tenant: c.f.empty, ...c.f.R })).totals).toEqual(metrics());
    });

    test("concurrent ingests all land; separate batches accumulate", async () => {
      const c = await setup(false);
      const events = shuffled(c.f.events);
      const third = Math.ceil(events.length / 3);
      await Promise.all([
        sink.ingest(events.slice(0, third)),
        sink.ingest(events.slice(third, 2 * third)),
        sink.ingest(events.slice(2 * third)),
      ]);
      expect(await c.q(c.f.wide)).toEqual(c.ref(c.f.wide));
      await sink.ingest([{ ...c.f.e.c1, id: "c1-again", visitor: "v5" }]);
      expect((await c.q(c.f.R)).totals).toEqual(
        metrics({ clicks: 6, botClicks: 1, leads: 2, sales: 2, saleAmount: 5999, uniques: 4 }),
      );
    });
  });

  describe("links and filters", () => {
    test("linkIds restricts to those links; an empty list matches nothing", async () => {
      const c = await setup();
      expect((await c.q({ ...c.f.R, linkIds: ["lnk_a"] })).totals).toEqual(
        metrics({ clicks: 3, botClicks: 1, leads: 1, sales: 2, saleAmount: 5999, uniques: 2 }),
      );
      expect((await c.q({ ...c.f.R, linkIds: ["lnk_b"] })).totals).toEqual(
        metrics({ clicks: 2, leads: 1, uniques: 1 }),
      );
      expect((await c.q({ ...c.f.R, linkIds: ["lnk_a", "lnk_b"] })).totals.clicks).toBe(5);
      expect((await c.q({ ...c.f.R, linkIds: ["lnk_missing"] })).totals).toEqual(metrics());
      expect((await c.q({ ...c.f.R, linkIds: [] })).totals).toEqual(metrics());
    });

    test("filter on link combines with linkIds", async () => {
      const c = await setup();
      expect((await c.q({ ...c.f.R, filters: { link: ["lnk_b"] } })).totals).toEqual(
        metrics({ clicks: 2, leads: 1, uniques: 1 }),
      );
      expect(
        (await c.q({ ...c.f.R, linkIds: ["lnk_a"], filters: { link: ["lnk_b"] } })).totals,
      ).toEqual(metrics());
      const query = {
        ...c.f.R,
        linkIds: ["lnk_a", "lnk_b"],
        filters: { link: ["lnk_a"] },
        groupBy: "country" as const,
        interval: "day" as const,
      };
      expect(await c.q(query)).toEqual(c.ref(query));
    });

    test("a dimension filter matches any listed value", async () => {
      const c = await setup();
      expect((await c.q({ ...c.f.R, filters: { country: ["US"] } })).totals).toEqual(
        metrics({ clicks: 2, botClicks: 1, uniques: 2 }),
      );
      expect((await c.q({ ...c.f.R, filters: { country: ["US", "DE"] } })).totals).toEqual(
        metrics({ clicks: 3, botClicks: 1, uniques: 2 }),
      );
      expect((await c.q({ ...c.f.R, filters: { qr: ["true"] } })).totals).toEqual(
        metrics({ clicks: 2, uniques: 1 }),
      );
      expect((await c.q({ ...c.f.R, filters: { domain: ["acme.link"] } })).totals).toEqual(
        metrics({ clicks: 2, leads: 1, uniques: 1 }),
      );
      expect((await c.q({ ...c.f.R, filters: { country: ["ZZ"] } })).totals).toEqual(metrics());
      expect((await c.q({ ...c.f.R, filters: { qr: ["maybe"] } })).totals).toEqual(metrics());
    });

    test('"(none)" filters match absent values, incl. leads and sales', async () => {
      const c = await setup();
      expect((await c.q({ ...c.f.R, filters: { country: ["(none)"] } })).totals).toEqual(
        metrics({ clicks: 1, leads: 2, sales: 2, saleAmount: 5999 }),
      );
      expect((await c.q({ ...c.f.R, filters: { utm_source: ["(none)"] } })).totals).toEqual(
        metrics({ clicks: 2, botClicks: 1, leads: 2, sales: 2, saleAmount: 5999, uniques: 1 }),
      );
      // Mixed with values (several disjoint queries, summed): exact for every additive metric.
      const mixed = { ...c.f.R, filters: { country: ["(none)", "DE"], qr: ["false", "(none)"] } };
      const r = await c.q(mixed);
      const { uniques: _u, ...additive } = r.totals;
      const { uniques: _r, ...expected } = c.ref(mixed).totals;
      expect(additive).toEqual(expected);
    });

    test("an empty filter list is ignored; filter values are data", async () => {
      const c = await setup();
      expect(await c.q({ ...c.f.R, filters: { country: [] } })).toEqual(await c.q(c.f.R));
      const evil = ["' OR 1=1 --", "\\'", 'x"); DROP TABLE t; --', "{p0:String}", "\\"];
      for (const dim of ["country", "link", "utm_source"] as AnalyticsDimension[]) {
        expect((await c.q({ ...c.f.R, filters: { [dim]: evil } })).totals).toEqual(metrics());
      }
      expect((await c.q({ ...c.f.R, linkIds: evil })).totals).toEqual(metrics());
      expect((await c.q({ ...c.f.R, tenant: "' OR 1=1 --" })).totals).toEqual(metrics());
    });

    test("a filter on the grouped dimension narrows the breakdown", async () => {
      const c = await setup();
      const r = await c.q({ ...c.f.R, filters: { country: ["US", "DE"] }, groupBy: "country" });
      expect(r.breakdown).toEqual([
        { key: "US", ...metrics({ clicks: 2, botClicks: 1, uniques: 2 }) },
        { key: "DE", ...metrics({ clicks: 1, uniques: 1 }) },
      ]);
    });

    test("cross filters: filter one dimension, group by another; several are ANDed", async () => {
      const c = await setup();
      const r = await c.q({ ...c.f.R, filters: { device: ["desktop"] }, groupBy: "country" });
      expect(r.breakdown).toEqual([
        { key: "DE", ...metrics({ clicks: 1, uniques: 1 }) },
        { key: "US", ...metrics({ clicks: 1, uniques: 1 }) },
      ]);
      expect(r.totals).toEqual(metrics({ clicks: 2, uniques: 1 }));
      for (const groupBy of DIMENSIONS) {
        const query = {
          ...c.f.wide,
          filters: { continent: ["NA", "EU"], qr: ["false"] },
          groupBy,
          limit: 100,
        };
        expect(await c.q(query), groupBy).toEqual(c.ref(query));
      }
      expect(
        (await c.q({ ...c.f.R, filters: { country: ["US"], device: ["mobile"] } })).totals,
      ).toEqual(metrics({ clicks: 1, uniques: 1 }));
      expect(
        (await c.q({ ...c.f.R, filters: { country: ["US"], device: ["tablet"] } })).totals,
      ).toEqual(metrics());
    });

    test("dimension values with quotes and unicode round-trip", async () => {
      const c = await setup(false);
      const tricky = 'O\'Brien \\ "Café" ☕ 東京';
      await sink.ingest([
        click(c.f.acme, "u1", B + H, "lnk_a", { city: tricky, visitor: "v1" }),
        click(c.f.acme, "u2", B + H, "lnk_a", { city: "plain" }),
      ]);
      const r = await c.q({ ...c.f.R, groupBy: "city", filters: { city: [tricky] } });
      expect(r.breakdown).toEqual([{ key: tricky, ...metrics({ clicks: 1, uniques: 1 }) }]);
    });
  });

  describe("timeseries (daily)", () => {
    test("buckets per UTC day, contiguous and zero-filled", async () => {
      const c = await setup();
      const r = await c.q({ ...c.f.R, interval: "day" });
      expect(r.timeseries).toEqual([
        {
          at: iso(B),
          ...metrics({ clicks: 3, botClicks: 1, leads: 1, sales: 1, saleAmount: 4999, uniques: 2 }),
        },
        {
          at: iso(B + D),
          ...metrics({ clicks: 2, leads: 1, sales: 1, saleAmount: 1000, uniques: 1 }),
        },
      ]);
      const wide = await c.q({ ...c.f.wide, interval: "day" });
      expect(wide.timeseries!.map((b) => b.at)).toEqual([
        iso(B - D),
        iso(B),
        iso(B + D),
        iso(B + 2 * D),
      ]);
      expect(wide).toEqual(c.ref({ ...c.f.wide, interval: "day" }));
    });

    test("an unaligned window counts only events inside it", async () => {
      const c = await setup();
      const r = await c.q({ from: iso(B + 12 * H), to: iso(B + D + 12 * H), interval: "day" });
      expect(r.timeseries).toEqual([
        { at: iso(B), ...metrics() },
        {
          at: iso(B + D),
          ...metrics({ clicks: 2, leads: 1, sales: 1, saleAmount: 1000, uniques: 1 }),
        },
      ]);
    });

    test("an empty tenant gets a fully zero-filled series; filters and linkIds apply", async () => {
      const c = await setup();
      const r = await c.q({ tenant: c.f.empty, ...c.f.R, interval: "day" });
      expect(r.timeseries).toHaveLength(2);
      for (const b of r.timeseries!) expect(b).toEqual({ at: b.at, ...metrics() });
      const queries: Omit<AnalyticsQuery, "tenant">[] = [
        { ...c.f.wide, interval: "day", linkIds: ["lnk_b"] },
        { ...c.f.wide, interval: "day", filters: { country: ["US"] } },
        { ...c.f.wide, interval: "day", filters: { link: ["lnk_a"] }, groupBy: "link" },
      ];
      for (const query of queries) expect(await c.q(query)).toEqual(c.ref(query));
    });

    test("hourly buckets are refused (capabilities.intervals)", async () => {
      const c = await setup(false);
      await expect(c.q({ ...c.f.R, interval: "hour" })).rejects.toThrow(/hourly/);
    });
  });

  describe("breakdown", () => {
    test("groupBy link / country, with (none)", async () => {
      const c = await setup();
      expect((await c.q({ ...c.f.R, groupBy: "link" })).breakdown).toEqual([
        {
          key: "lnk_a",
          ...metrics({ clicks: 3, botClicks: 1, leads: 1, sales: 2, saleAmount: 5999, uniques: 2 }),
        },
        { key: "lnk_b", ...metrics({ clicks: 2, leads: 1, uniques: 1 }) },
      ]);
      expect((await c.q({ ...c.f.R, groupBy: "country" })).breakdown).toEqual([
        { key: "US", ...metrics({ clicks: 2, botClicks: 1, uniques: 2 }) },
        { key: "(none)", ...metrics({ clicks: 1, leads: 2, sales: 2, saleAmount: 5999 }) },
        { key: "DE", ...metrics({ clicks: 1, uniques: 1 }) },
        { key: "GB", ...metrics({ clicks: 1, uniques: 1 }) },
      ]);
    });

    test("groupBy device / referrer / qr / variant / domain / utm", async () => {
      const c = await setup();
      const keys = async (groupBy: AnalyticsDimension) =>
        (await c.q({ ...c.f.R, groupBy })).breakdown!.map((r) => r.key);
      expect(await keys("device")).toEqual(["desktop", "mobile", "unknown", "(none)", "bot"]);
      expect(await keys("referrer")).toEqual(["(direct)", "twitter.com", "google.com", "(none)"]);
      expect(await keys("qr")).toEqual(["false", "true", "(none)"]);
      expect(await keys("variant")).toEqual(["(none)", "a", "b"]);
      expect(await keys("domain")).toEqual(["go.acme.com", "acme.link"]);
      expect(await keys("utm_source")).toEqual(["(none)", "google", "newsletter", "twitter"]);
      expect(await keys("utm_campaign")).toEqual(["(none)", "launch"]);
    });

    test("every dimension matches the reference", async () => {
      const c = await setup();
      for (const groupBy of DIMENSIONS) {
        const query = { ...c.f.wide, groupBy, interval: "day" as const, limit: 100 };
        expect(await c.q(query), groupBy).toEqual(c.ref(query));
      }
    });

    test("limit truncates after sorting; default limit is 10", async () => {
      const c = await setup();
      const keys = async (limit?: number) =>
        (await c.q({ ...c.f.R, groupBy: "country", limit })).breakdown!.map((r) => r.key);
      expect(await keys(2)).toEqual(["US", "(none)"]);
      expect(await keys(1)).toEqual(["US"]);
      expect(await keys(0)).toEqual([]);
      await sink.ingest(
        Array.from({ length: 12 }, (_, i) =>
          click(c.f.acme, `m${i}`, B + 4 * H, "lnk_a", {
            city: `city-${String(i).padStart(2, "0")}`,
          }),
        ),
      );
      const r = await c.q({ ...c.f.R, groupBy: "city" });
      expect(r.breakdown!.map((row) => row.key)).toEqual([
        "(none)",
        "Berlin",
        "London",
        "New York",
        ...Array.from({ length: 6 }, (_, i) => `city-${String(i).padStart(2, "0")}`),
      ]);
    });

    test("sort: clicks desc, then leads, sales, saleAmount, key asc", async () => {
      const c = await setup(false);
      const { acme } = c.f;
      const t = B + H;
      const k = (n: number) => `lnk_k${n}`;
      await sink.ingest([
        click(acme, "k9a", t, k(9)),
        click(acme, "k9b", t, k(9)),
        click(acme, "k0", t, k(0)),
        click(acme, "k1", t, k(1)),
        click(acme, "k2", t, k(2)),
        lead(acme, "k2l", t, k(2), "k2"),
        click(acme, "k3", t, k(3)),
        sale(acme, "k3s", t, k(3), "k3", 10, "USD"),
        click(acme, "k4", t, k(4)),
        sale(acme, "k4s", t, k(4), "k4", 20, "USD"),
        click(acme, "k5", t, k(5)),
        sale(acme, "k5s1", t, k(5), "k5", 1, "USD"),
        sale(acme, "k5s2", t, k(5), "k5", 1, "USD"),
      ]);
      const r = await c.q({ ...c.f.R, groupBy: "link" });
      expect(r.breakdown!.map((row) => row.key)).toEqual([9, 2, 5, 4, 3, 0, 1].map((n) => k(n)));
      expect(r.breakdown![2]).toEqual({
        key: k(5),
        ...metrics({ clicks: 1, sales: 2, saleAmount: 2 }),
      });
    });

    test("an empty result yields an empty breakdown; timeseries + breakdown together", async () => {
      const c = await setup();
      const r = await c.q({ tenant: c.f.empty, ...c.f.R, groupBy: "country" });
      expect(r.breakdown).toEqual([]);
      expect(r.totals).toEqual(metrics());
      const query = {
        ...c.f.R,
        interval: "day" as const,
        groupBy: "device" as const,
        linkIds: ["lnk_a"],
      };
      expect(await c.q(query)).toEqual(c.ref(query));
    });
  });

  describe("events()", () => {
    const newestFirst = (f: ReturnType<typeof fixture>) => {
      const { c1, c2, c3, l1, s1, s2, c5, c6, l2, c7, c8 } = f.e;
      return [c7, s2, l2, c6, c5, s1, l1, c3, c2, c1, c8];
    };

    test("newest first, bots excluded by default, events round-trip", async () => {
      const c = await setup();
      expect(await sink.events({ tenant: c.f.acme })).toEqual(newestFirst(c.f));
      const ids = (await sink.events({ tenant: c.f.acme, includeBots: true })).map((e) => e.id);
      expect(ids).toEqual(["c7", "s2", "l2", "c6", "c5", "s1", "l1", "c4", "c3", "c2", "c1", "c8"]);
    });

    test("types and linkIds filters; tenants isolated", async () => {
      const c = await setup();
      const ids = async (q: { types?: AnalyticsEvent["type"][]; linkIds?: string[] }) =>
        (await sink.events({ tenant: c.f.acme, ...q })).map((e) => e.id);
      expect(await ids({ types: ["lead", "sale"] })).toEqual(["s2", "l2", "s1", "l1"]);
      expect(await ids({ types: ["sale"] })).toEqual(["s2", "s1"]);
      expect(await ids({ linkIds: ["lnk_b"] })).toEqual(["l2", "c6", "c5", "c8"]);
      expect(await ids({ linkIds: ["lnk_b"], types: ["click"] })).toEqual(["c6", "c5", "c8"]);
      expect(await ids({ linkIds: ["lnk_missing"] })).toEqual([]);
      expect((await sink.events({ tenant: c.f.other })).map((e) => e.id)).toEqual([
        "o3",
        "o2",
        "o1",
      ]);
      expect(await sink.events({ tenant: c.f.empty })).toEqual([]);
    });

    test("limit and before page backwards without gaps", async () => {
      const c = await setup();
      const all = newestFirst(c.f).map((e) => e.id);
      expect((await sink.events({ tenant: c.f.acme, limit: 3 })).map((e) => e.id)).toEqual(
        all.slice(0, 3),
      );
      const pages: string[] = [];
      let before: string | undefined;
      for (let i = 0; i < 10; i++) {
        const page = await sink.events({
          tenant: c.f.acme,
          limit: 4,
          ...(before ? { before } : {}),
        });
        if (page.length === 0) break;
        pages.push(...page.map((e) => e.id));
        before = page[page.length - 1]!.at;
      }
      expect(pages).toEqual(all);
      expect(
        (await sink.events({ tenant: c.f.acme, before: c.f.e.s1.at })).map((e) => e.id),
      ).toEqual(["l1", "c3", "c2", "c1", "c8"]);
    });

    test("default limit is 50", async () => {
      const c = await setup(false);
      await sink.ingest(
        Array.from({ length: 60 }, (_, i) =>
          click(c.f.acme, `bulk${String(i).padStart(2, "0")}`, B + i * 60_000, "lnk_a"),
        ),
      );
      const page = await sink.events({ tenant: c.f.acme });
      expect(page).toHaveLength(50);
      expect(page[0]!.id).toBe("bulk59");
      expect(page[49]!.id).toBe("bulk10");
    });
  });
});

describe("linksAnalyticsSink: in the events store", () => {
  test("clicks, leads and sales as events: names, identities, properties", async () => {
    const events = createEvents({
      store: createMemoryEventStore(),
      storage: createMemoryStorage(),
      now: () => B + 5 * D,
    });
    const s = linksAnalyticsSink(events, { eventNames: { lead: "Signed Up" } });
    const f = fixture();
    await s.ingest([f.e.c1, f.e.c6, f.e.l1, f.e.s2]);
    const stored = (await events.query.events({ project: "default" })).items.reverse();
    expect(stored.map((e) => [e.event, e.userId, e.anonymousId])).toEqual([
      ["Link Clicked", null, "v1"],
      ["Signed Up", "cus_l1", null],
      ["Link Clicked", null, `lnk_click_${f.acme}_c6`],
      ["Sale", "cus_c1", null],
    ]);
    expect(stored[0]!.properties).toEqual(linksEventProperties(f.e.c1));
    expect(stored[0]!.properties).toMatchObject({
      tenant: f.acme,
      link: "lnk_a",
      click_id: "c1",
      referrer_host: "twitter.com",
      utm_source: "twitter",
      bot: false,
      qr: false,
    });
    expect(stored[3]!.properties).toMatchObject({ sale_id: "s2", amount: 1000, currency: "EUR" });
    expect(fromLinksStoredEvent(stored[3]!)).toEqual(f.e.s2);
    expect(fromLinksStoredEvent(stored[1]!)).toBeNull(); // renamed: pass the names
    // A device outside links' DeviceType union (e.g. written by hand) reads back as "unknown".
    const odd = { ...stored[0]!, properties: { ...stored[0]!.properties, device: "smartwatch" } };
    expect(fromLinksStoredEvent(odd)).toMatchObject({ type: "click", device: "unknown" });
    expect(
      fromLinksStoredEvent(stored[1]!, { click: "Link Clicked", lead: "Signed Up", sale: "Sale" }),
    ).toEqual(f.e.l1);
    // The same clicks join product reports: a funnel from the click to the sale.
    const funnel = await events.query.funnel({
      project: "default",
      from: B - D,
      to: B + 3 * D,
      steps: [{ event: "Signed Up" }, { event: "Sale" }],
    });
    expect(funnel.overall.steps.map((x) => x.count)).toEqual([1, 0]); // different customers
  });

  test("a project with a time zone still buckets by UTC day (links' buckets are UTC)", async () => {
    const events = createEvents({
      store: createMemoryEventStore(),
      storage: createMemoryStorage(),
      projects: [{ id: "links", timezone: "America/New_York" }],
      now: () => B + 5 * D,
    });
    const s = linksAnalyticsSink(events, { project: "links" });
    const f = fixture();
    await s.ingest([f.e.c1]);
    const r = await s.query({
      tenant: f.acme,
      from: iso(B - D),
      to: iso(B + 3 * D),
      interval: "day",
    });
    expect(r.totals.clicks).toBe(1);
    expect(r.timeseries!.reduce((n, b) => n + b.clicks, 0)).toBe(1);
    expect(r.timeseries!.map((b) => b.at)).toEqual(
      [B - D, B, B + D, B + 2 * D].map((t) => new Date(t).toISOString()),
    );
  });

  test("bots: drop; custom identify; rejected events throw; long ids fit", async () => {
    const events = createEvents({
      store: createMemoryEventStore(),
      storage: createMemoryStorage(),
      now: () => B + 5 * D,
      catalog: undefined,
    });
    const s = linksAnalyticsSink(events, {
      bots: "drop",
      identify: (e) => ({ userId: `t:${e.tenant}` }),
    });
    const f = fixture();
    await s.ingest([f.e.c4, f.e.c1, { ...f.e.c2, id: "x".repeat(300) }]);
    const stored = (await events.query.events({ project: "default" })).items;
    expect(stored).toHaveLength(2);
    expect(stored.every((e) => e.userId === `t:${f.acme}`)).toBe(true);
    expect(stored.every((e) => e.messageId.length <= 200)).toBe(true);

    const bad = linksAnalyticsSink(events, { identify: () => ({}) });
    await expect(bad.ingest([f.e.c1])).rejects.toThrow(/rejected/);
  });
});

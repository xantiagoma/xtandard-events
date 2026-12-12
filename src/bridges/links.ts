/**
 * Links bridge (ADR 0010): an `AnalyticsSink` for `@xtandard/links` backed by the event store, so
 * short-link clicks, leads and sales land next to your product events — _clicked the campaign link
 * → signed up → paid_ is one funnel — and links' own dashboards read them back.
 *
 * - **Writes.** `ingest` turns each links event into a `track` (`Link Clicked`, `Lead`, `Sale`
 *   by default) in one project: clicks as the visitor (`anonymousId` = the click's `visitor`
 *   hash, else a per-click id), leads and sales as the customer (`userId` = `customerId`, the
 *   host's own id — so they join that user's person). Every links field is a snake_case property
 *   (`tenant`, `link`, `domain`, `slug`, `country`, `device`, `referrer_host`, `utm_source`, `qr`,
 *   `bot`, `amount`, `currency`, …), so the events are filterable and break down like any other.
 * - **Reads.** `query` answers links' `AnalyticsQuery` with the trends API (a dimension is a
 *   property; `"(none)"` is "not set"); `events()` with event lists.
 *
 * Every type here is structural (`Links*Like`); this module imports nothing from
 * `@xtandard/links`.
 *
 * **Differences from links' own sinks** (documented in ECOSYSTEM.md): daily buckets only
 * (`capabilities.intervals: ["day"]`); breakdowns rank the top 50 values per metric (beyond 50
 * distinct values a row's leads / sales may land in the uncounted rest); `uniques` counts the
 * distinct persons behind the visitor ids, and is an upper bound when a filter mixes `"(none)"`
 * with values (or lists over 100 links) — those queries run as several disjoint ones; bot clicks
 * are stored (`properties.bot: true`, never in `clicks`) unless `bots: "drop"`; events are
 * immutable, so there is no `deleteLink`.
 *
 * @module bridges/links
 */

import type { JsonObject, StoredEvent } from "../schema.ts";
import type {
  EventListQuery,
  Page,
  TrendsQuery,
  TrendsResult,
  TrendsSeries,
  Where,
} from "../store/contract.ts";

// ─── Structural links types ────────────────────────────────────────────────────────────────

/** UTM parameters of a click (structural subset of `@xtandard/links`' `Utm`). */
export interface LinksUtmLike {
  source?: string;
  medium?: string;
  campaign?: string;
  term?: string;
  content?: string;
}

/** The fields every links analytics event carries. */
interface LinksEventBaseLike {
  id: string;
  /** ISO-8601. */
  at: string;
  tenant: string;
  linkId: string;
  domain: string;
  slug: string;
}

/** A JSON value (mirrors `@xtandard/links`' `JsonValue`). */
export type LinksJsonValue =
  | string
  | number
  | boolean
  | null
  | LinksJsonValue[]
  | { [key: string]: LinksJsonValue };

/** A JSON object (mirrors `@xtandard/links`' `JsonObject`): lead / sale metadata. */
export type LinksJsonObject = { [key: string]: LinksJsonValue };

/** A device class (mirrors `@xtandard/links`' `DeviceType`). */
export type LinksDeviceType =
  | "desktop"
  | "mobile"
  | "tablet"
  | "tv"
  | "console"
  | "bot"
  | "unknown";

const DEVICE_TYPES: ReadonlySet<string> = new Set<LinksDeviceType>([
  "desktop",
  "mobile",
  "tablet",
  "tv",
  "console",
  "bot",
  "unknown",
]);

/** A stored device value back as a {@link LinksDeviceType} (anything else is `"unknown"`). */
const deviceOf = (value: unknown): LinksDeviceType | undefined =>
  typeof value !== "string"
    ? undefined
    : DEVICE_TYPES.has(value)
      ? (value as LinksDeviceType)
      : "unknown";

/** Click dimensions copied onto leads and sales. */
interface LinksDimensionsLike {
  country?: string;
  continent?: string;
  city?: string;
  device?: LinksDeviceType;
  os?: string;
  browser?: string;
  referrerHost?: string;
  qr?: boolean;
  variant?: string;
  utm?: LinksUtmLike;
}

/** A click (structural subset of `@xtandard/links`' `ClickEvent`). */
export interface LinksClickLike extends LinksEventBaseLike, LinksDimensionsLike {
  type: "click";
  destination: string;
  ruleId?: string;
  region?: string;
  device: LinksDeviceType;
  os: string;
  browser: string;
  language?: string;
  referrer?: string;
  referrerHost: string;
  ip?: string;
  visitor?: string;
  userAgent?: string;
  bot: boolean;
  qr: boolean;
}

/** A lead (structural subset of `@xtandard/links`' `LeadEvent`). */
export interface LinksLeadLike extends LinksEventBaseLike, LinksDimensionsLike {
  type: "lead";
  clickId: string;
  customerId: string;
  name: string;
  metadata?: LinksJsonObject;
}

/** A sale (structural subset of `@xtandard/links`' `SaleEvent`). */
export interface LinksSaleLike extends LinksEventBaseLike, LinksDimensionsLike {
  type: "sale";
  clickId: string;
  customerId: string;
  name: string;
  /** Minor units. */
  amount: number;
  currency: string;
  invoiceId?: string;
  metadata?: LinksJsonObject;
}

/** Any links analytics event. */
export type LinksAnalyticsEventLike = LinksClickLike | LinksLeadLike | LinksSaleLike;

/** A links analytics dimension. */
export type LinksDimension =
  | "link"
  | "domain"
  | "country"
  | "continent"
  | "city"
  | "device"
  | "os"
  | "browser"
  | "referrer"
  | "utm_source"
  | "utm_medium"
  | "utm_campaign"
  | "qr"
  | "variant";

/** Links' `AnalyticsQuery`. */
export interface LinksAnalyticsQueryLike {
  tenant: string;
  /** ISO-8601, inclusive. */
  from: string;
  /** ISO-8601, exclusive. */
  to: string;
  linkIds?: string[];
  filters?: Partial<Record<LinksDimension, string[]>>;
  interval?: "hour" | "day";
  groupBy?: LinksDimension;
  /** Default 10. */
  limit?: number;
}

/** Links' metrics. */
export interface LinksMetricsLike {
  clicks: number;
  botClicks: number;
  leads: number;
  sales: number;
  saleAmount: number;
  uniques?: number;
}

/** Links' `AnalyticsResult`. */
export interface LinksAnalyticsResultLike {
  totals: LinksMetricsLike;
  timeseries?: (LinksMetricsLike & { at: string })[];
  breakdown?: (LinksMetricsLike & { key: string })[];
}

/** Links' `EventsQuery`. */
export interface LinksEventsQueryLike {
  tenant: string;
  linkIds?: string[];
  types?: LinksAnalyticsEventLike["type"][];
  /** ISO-8601, exclusive. */
  before?: string;
  /** Default 50. */
  limit?: number;
  includeBots?: boolean;
}

/** Links' `AnalyticsCapabilities`. */
export interface LinksCapabilitiesLike {
  crossFilter: boolean;
  uniques: boolean;
  events: boolean;
  intervals: ("hour" | "day")[];
}

/** The sink (structurally links' `AnalyticsSink`). */
export interface LinksAnalyticsSinkLike {
  readonly capabilities: LinksCapabilitiesLike;
  ingest(events: readonly LinksAnalyticsEventLike[]): Promise<void>;
  query(query: LinksAnalyticsQueryLike): Promise<LinksAnalyticsResultLike>;
  events(query: LinksEventsQueryLike): Promise<LinksAnalyticsEventLike[]>;
}

// ─── Options ───────────────────────────────────────────────────────────────────────────────

/** What the sink needs from events (the engine). */
export interface LinksEventsTarget {
  ingest(
    messages: readonly unknown[],
    meta: { project?: string },
  ): Promise<{ rejected: readonly { index: number; reason: string }[] }>;
  query: {
    trends(query: TrendsQuery): Promise<TrendsResult>;
    events(query: EventListQuery): Promise<Page<StoredEvent>>;
  };
}

/** Options for {@link linksAnalyticsSink}. */
export interface LinksAnalyticsSinkOptions {
  /** The events project the links events go to. Default `"default"`. */
  project?: string;
  /** Event names. Default `Link Clicked`, `Lead`, `Sale`. */
  eventNames?: { click?: string; lead?: string; sale?: string };
  /**
   * Bot clicks: `"store"` (default) keeps them as `Link Clicked` with `properties.bot: true`
   * (counted as links' `botClicks`, never as `clicks`; filter them out of your own reports),
   * `"drop"` doesn't write them (`botClicks` is then 0).
   */
  bots?: "store" | "drop";
  /**
   * Who an event belongs to. Default: a click is its `visitor` (`anonymousId`), or a per-click
   * anonymous id without one; a lead or sale is its `customerId` (`userId`).
   */
  identify?: (event: LinksAnalyticsEventLike) => { userId?: string; anonymousId?: string };
}

/** The default event names. */
export const LINKS_EVENT_NAMES = { click: "Link Clicked", lead: "Lead", sale: "Sale" } as const;

/** Dimension → the stored property it reads, and the filter kind. */
export const LINKS_DIMENSION_FIELDS: Readonly<
  Record<LinksDimension, { field: string; kind: "text" | "boolean" }>
> = {
  link: { field: "properties.link", kind: "text" },
  domain: { field: "properties.domain", kind: "text" },
  country: { field: "properties.country", kind: "text" },
  continent: { field: "properties.continent", kind: "text" },
  city: { field: "properties.city", kind: "text" },
  device: { field: "properties.device", kind: "text" },
  os: { field: "properties.os", kind: "text" },
  browser: { field: "properties.browser", kind: "text" },
  referrer: { field: "properties.referrer_host", kind: "text" },
  utm_source: { field: "properties.utm_source", kind: "text" },
  utm_medium: { field: "properties.utm_medium", kind: "text" },
  utm_campaign: { field: "properties.utm_campaign", kind: "text" },
  qr: { field: "properties.qr", kind: "boolean" },
  variant: { field: "properties.variant", kind: "text" },
};

const NONE = "(none)";
const OTHER = "$other";
const DAY = 86_400_000;
/** The engine's id limit. */
const MAX_ID = 200;
/** `inArray` takes at most 100 values. */
const IN_MAX = 100;
const INGEST_CHUNK = 50;

// ─── Mapping ───────────────────────────────────────────────────────────────────────────────

/** FNV-1a 32-bit as 8 hex chars (shortens over-long ids deterministically). */
function hex32(value: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/** An id within the engine's 200-character limit (long ones keep a prefix and a hash). */
const fitId = (id: string): string =>
  id.length <= MAX_ID ? id : `${id.slice(0, MAX_ID - 18)}~${hex32(id)}${hex32(`${id}~`)}`;

const set = (props: JsonObject, key: string, value: unknown) => {
  if (value !== undefined) props[key] = value;
};

function dimensionProps(props: JsonObject, e: LinksDimensionsLike) {
  set(props, "country", e.country);
  set(props, "continent", e.continent);
  set(props, "city", e.city);
  set(props, "device", e.device);
  set(props, "os", e.os);
  set(props, "browser", e.browser);
  set(props, "referrer_host", e.referrerHost);
  set(props, "qr", e.qr);
  set(props, "variant", e.variant);
  set(props, "utm_source", e.utm?.source);
  set(props, "utm_medium", e.utm?.medium);
  set(props, "utm_campaign", e.utm?.campaign);
  set(props, "utm_term", e.utm?.term);
  set(props, "utm_content", e.utm?.content);
}

/** The stored properties of a links event (see the module doc for the names). */
export function linksEventProperties(e: LinksAnalyticsEventLike): JsonObject {
  const props: JsonObject = { tenant: e.tenant, link: e.linkId, domain: e.domain, slug: e.slug };
  dimensionProps(props, e);
  if (e.type === "click") {
    props.click_id = e.id;
    props.destination = e.destination;
    set(props, "rule_id", e.ruleId);
    set(props, "region", e.region);
    set(props, "language", e.language);
    set(props, "referrer", e.referrer);
    set(props, "ip", e.ip);
    set(props, "visitor", e.visitor);
    set(props, "user_agent", e.userAgent);
    props.bot = e.bot;
    return props;
  }
  props.click_id = e.clickId;
  props.customer_id = e.customerId;
  props.name = e.name;
  if (e.type === "lead") props.lead_id = e.id;
  else {
    props.sale_id = e.id;
    props.amount = e.amount;
    props.currency = e.currency;
    set(props, "invoice_id", e.invoiceId);
  }
  set(props, "metadata", e.metadata);
  return props;
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** A stored event written by the sink, back as the links event (inverse of the mapping). */
export function fromLinksStoredEvent(
  stored: StoredEvent,
  names: { click: string; lead: string; sale: string } = LINKS_EVENT_NAMES,
): LinksAnalyticsEventLike | null {
  const p = stored.properties;
  const base = {
    at: new Date(stored.timestamp).toISOString(),
    tenant: str(p.tenant) ?? "",
    linkId: str(p.link) ?? "",
    domain: str(p.domain) ?? "",
    slug: str(p.slug) ?? "",
  };
  const dims: LinksDimensionsLike = {};
  const assign = <K extends keyof LinksDimensionsLike>(k: K, v: LinksDimensionsLike[K]) => {
    if (v !== undefined) dims[k] = v;
  };
  assign("country", str(p.country));
  assign("continent", str(p.continent));
  assign("city", str(p.city));
  assign("device", deviceOf(p.device));
  assign("os", str(p.os));
  assign("browser", str(p.browser));
  assign("referrerHost", str(p.referrer_host));
  assign("qr", typeof p.qr === "boolean" ? p.qr : undefined);
  assign("variant", str(p.variant));
  const utm: LinksUtmLike = {};
  for (const k of ["source", "medium", "campaign", "term", "content"] as const) {
    const v = str(p[`utm_${k}`]);
    if (v !== undefined) utm[k] = v;
  }
  if (Object.keys(utm).length) dims.utm = utm;

  if (stored.event === names.click) {
    const click: LinksClickLike = {
      type: "click",
      id: str(p.click_id) ?? "",
      ...base,
      ...dims,
      destination: str(p.destination) ?? "",
      device: dims.device ?? "unknown",
      os: dims.os ?? "",
      browser: dims.browser ?? "",
      referrerHost: dims.referrerHost ?? "",
      bot: p.bot === true,
      qr: p.qr === true,
    };
    const extra: [keyof LinksClickLike, string][] = [
      ["ruleId", "rule_id"],
      ["region", "region"],
      ["language", "language"],
      ["referrer", "referrer"],
      ["ip", "ip"],
      ["visitor", "visitor"],
      ["userAgent", "user_agent"],
    ];
    for (const [key, prop] of extra) {
      const v = str(p[prop]);
      if (v !== undefined) (click as unknown as Record<string, unknown>)[key] = v;
    }
    return click;
  }
  const conversion = {
    ...base,
    ...dims,
    clickId: str(p.click_id) ?? "",
    customerId: str(p.customer_id) ?? "",
    name: str(p.name) ?? "",
    ...(p.metadata && typeof p.metadata === "object"
      ? { metadata: p.metadata as LinksJsonObject }
      : {}),
  };
  if (stored.event === names.lead) {
    return { type: "lead", id: str(p.lead_id) ?? "", ...conversion };
  }
  if (stored.event === names.sale) {
    const sale: LinksSaleLike = {
      type: "sale",
      id: str(p.sale_id) ?? "",
      ...conversion,
      amount: typeof p.amount === "number" ? p.amount : 0,
      currency: str(p.currency) ?? "",
    };
    const invoiceId = str(p.invoice_id);
    if (invoiceId !== undefined) sale.invoiceId = invoiceId;
    return sale;
  }
  return null;
}

// ─── Query planning ────────────────────────────────────────────────────────────────────────

type Filter = Where[number];
const text = (field: string, operator: "eq" | "inArray" | "isNull", values?: string[]): Filter =>
  operator === "isNull"
    ? { field, filter: { kind: "text", operator: "isNull" } }
    : operator === "eq"
      ? { field, filter: { kind: "text", operator: "eq", value: values![0]! } }
      : { field, filter: { kind: "text", operator: "inArray", values: values! } };
const bool = (field: string, value: boolean | "isNull" | "isNotNull"): Filter =>
  typeof value === "boolean"
    ? { field, filter: { kind: "boolean", operator: "eq", value } }
    : { field, filter: { kind: "boolean", operator: value } };

const chunks = <T>(items: readonly T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
};

/**
 * The disjoint alternatives (each an AND list) a dimension's `values` expand to — `null` when they
 * can match nothing.
 */
function dimensionAlternatives(
  dimension: LinksDimension,
  values: readonly string[],
): Where[] | null {
  const { field, kind } = LINKS_DIMENSION_FIELDS[dimension];
  const none = values.includes(NONE);
  const concrete = [...new Set(values.filter((v) => v !== NONE))];
  const out: Where[] = [];
  if (kind === "boolean") {
    const bools = [...new Set(concrete.filter((v) => v === "true" || v === "false"))];
    if (bools.length === 2) out.push([bool(field, "isNotNull")]);
    else if (bools.length === 1) out.push([bool(field, bools[0] === "true")]);
    if (none) out.push([bool(field, "isNull")]);
  } else {
    for (const chunk of chunks(concrete, IN_MAX)) out.push([text(field, "inArray", chunk)]);
    if (none) out.push([text(field, "isNull")]);
  }
  return out.length ? out : null;
}

/** AND-combine alternative lists (a cartesian product of disjoint sets stays disjoint). */
const product = (a: Where[], b: Where[]): Where[] => a.flatMap((x) => b.map((y) => [...x, ...y]));

/** The `where` alternatives of a links query; `null` when it matches nothing. */
function plan(
  tenant: string,
  linkIds: readonly string[] | undefined,
  filters: LinksAnalyticsQueryLike["filters"],
): Where[] | null {
  let alternatives: Where[] = [[text("properties.tenant", "eq", [tenant])]];
  if (linkIds) {
    if (linkIds.length === 0) return null;
    const unique = [...new Set(linkIds)];
    alternatives = product(
      alternatives,
      chunks(unique, IN_MAX).map((c) => [text("properties.link", "inArray", c)]),
    );
  }
  for (const [dimension, values] of Object.entries(filters ?? {}) as [
    LinksDimension,
    string[] | undefined,
  ][]) {
    if (!values || values.length === 0 || !(dimension in LINKS_DIMENSION_FIELDS)) continue;
    const alt = dimensionAlternatives(dimension, values);
    if (!alt) return null;
    alternatives = product(alternatives, alt);
  }
  return alternatives;
}

const emptyMetrics = (): LinksMetricsLike => ({
  clicks: 0,
  botClicks: 0,
  leads: 0,
  sales: 0,
  saleAmount: 0,
  uniques: 0,
});

/** Additive series → metric (by index in the trends query). */
const ADDITIVE = ["clicks", "botClicks", "leads", "sales", "saleAmount"] as const;

/** Links' breakdown order: clicks desc, then leads, sales, sale amount, key asc. */
function sortRows<T extends LinksMetricsLike & { key: string }>(rows: T[]): T[] {
  return rows.sort(
    (a, b) =>
      b.clicks - a.clicks ||
      b.leads - a.leads ||
      b.sales - a.sales ||
      b.saleAmount - a.saleAmount ||
      (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
  );
}

/**
 * An `@xtandard/links` analytics sink backed by events (see the module doc). Pass it as
 * `createLinksCore({ analytics: linksAnalyticsSink(events, { project: "links" }) })`.
 */
export function linksAnalyticsSink(
  events: LinksEventsTarget,
  options: LinksAnalyticsSinkOptions = {},
): LinksAnalyticsSinkLike {
  const project = options.project ?? "default";
  const names = { ...LINKS_EVENT_NAMES, ...options.eventNames };
  const dropBots = options.bots === "drop";

  const identify =
    options.identify ??
    ((e: LinksAnalyticsEventLike) =>
      e.type === "click"
        ? { anonymousId: e.visitor ?? `lnk_click_${e.tenant}_${e.id}` }
        : { userId: e.customerId });

  const toMessage = (e: LinksAnalyticsEventLike) => {
    const who = identify(e);
    return {
      type: "track",
      event: names[e.type],
      messageId: fitId(`lnk_${e.tenant}_${e.id}`),
      ...(who.userId ? { userId: fitId(who.userId) } : {}),
      ...(who.anonymousId ? { anonymousId: fitId(who.anonymousId) } : {}),
      timestamp: e.at,
      properties: linksEventProperties(e),
    };
  };

  const bot = (value: boolean): Filter => bool("properties.bot", value);

  async function aggregate(
    q: LinksAnalyticsQueryLike,
    where: Where,
    interval: "day" | "week",
  ): Promise<{ additive: TrendsResult; uniques: TrendsResult; uniquesByKey: TrendsResult | null }> {
    const field = q.groupBy ? LINKS_DIMENSION_FIELDS[q.groupBy].field : undefined;
    const breakdown = field ? { field, limit: 50 } : undefined;
    const series: TrendsSeries[] = [
      { event: names.click, math: "total", where: [bot(false)] },
      { event: names.click, math: "total", where: [bot(true)] },
      { event: names.lead, math: "total" },
      { event: names.sale, math: "total" },
      { event: names.sale, math: "sum", property: "properties.amount" },
    ];
    const uniqueSeries: TrendsSeries[] = [
      {
        event: names.click,
        math: "uniques",
        where: [
          bot(false),
          { field: "properties.visitor", filter: { kind: "text", operator: "isNotNull" } },
        ],
      },
    ];
    // Links' buckets are UTC days: never the project's zone (ADR 0014), or no label would match.
    const base = { project, from: q.from, to: q.to, interval, where, timeZone: "UTC" };
    const [additive, uniques, uniquesByKey] = await Promise.all([
      events.query.trends({ ...base, series, ...(breakdown ? { breakdown } : {}) }),
      events.query.trends({ ...base, series: uniqueSeries }),
      breakdown
        ? events.query.trends({ ...base, series: uniqueSeries, breakdown })
        : Promise.resolve(null),
    ]);
    return { additive, uniques, uniquesByKey };
  }

  return {
    capabilities: { crossFilter: true, uniques: true, events: true, intervals: ["day"] },

    async ingest(batch) {
      const messages = batch
        .filter((e) => !(dropBots && e.type === "click" && e.bot))
        .map(toMessage);
      for (const chunk of chunks(messages, INGEST_CHUNK)) {
        const result = await events.ingest(chunk, { project });
        if (result.rejected.length) {
          const first = result.rejected[0]!;
          throw new Error(
            `linksAnalyticsSink: ${result.rejected.length} event(s) rejected (${chunk[first.index]?.messageId}: ${first.reason})`,
          );
        }
      }
    },

    async query(q) {
      if (q.interval === "hour") {
        throw new Error("linksAnalyticsSink: hourly buckets are not supported (intervals: day)");
      }
      const from = Date.parse(q.from);
      const to = Date.parse(q.to);
      const totals = emptyMetrics();
      const buckets = new Map<number, LinksMetricsLike>();
      if (q.interval === "day") {
        for (let t = Math.floor(from / DAY) * DAY; t < to; t += DAY) buckets.set(t, emptyMetrics());
      }
      const rows = new Map<string, LinksMetricsLike>();
      const alternatives = to > from ? plan(q.tenant, q.linkIds, q.filters) : null;

      for (const where of alternatives ?? []) {
        const r = await aggregate(q, where, q.interval === "day" ? "day" : "week");
        for (const line of r.additive.lines) {
          const metric = ADDITIVE[line.series];
          if (!metric) continue;
          totals[metric] += line.total;
          for (const b of line.buckets) {
            const bucket = buckets.get(Date.parse(b.at));
            if (bucket) bucket[metric] += b.value;
          }
          if (q.groupBy && line.breakdown !== undefined && line.breakdown !== OTHER) {
            let row = rows.get(line.breakdown);
            if (!row) rows.set(line.breakdown, (row = emptyMetrics()));
            row[metric] += line.total;
          }
        }
        for (const line of r.uniques.lines) {
          totals.uniques! += line.total;
          for (const b of line.buckets) {
            const bucket = buckets.get(Date.parse(b.at));
            if (bucket) bucket.uniques! += b.value;
          }
        }
        for (const line of r.uniquesByKey?.lines ?? []) {
          const row = line.breakdown !== undefined ? rows.get(line.breakdown) : undefined;
          if (row) row.uniques! += line.total;
        }
      }

      const result: LinksAnalyticsResultLike = { totals };
      if (q.interval === "day") {
        result.timeseries = [...buckets].map(([t, m]) => ({ at: new Date(t).toISOString(), ...m }));
      }
      if (q.groupBy) {
        result.breakdown = sortRows([...rows].map(([key, m]) => ({ key, ...m }))).slice(
          0,
          Math.max(0, q.limit ?? 10),
        );
      }
      return result;
    },

    async events(q) {
      const limit = Math.min(500, Math.max(1, q.limit ?? 50));
      const types = q.types ?? ["click", "lead", "sale"];
      const linkFilters = plan(q.tenant, q.linkIds, undefined);
      if (!linkFilters || types.length === 0) return [];
      // Bot clicks are excluded with a filter only clicks carry: clicks and conversions are queried apart.
      const groups: { events: string[]; where: Where }[] = [];
      if (types.includes("click")) {
        groups.push({ events: [names.click], where: q.includeBots ? [] : [bot(false)] });
      }
      const conversions = types.filter((t) => t !== "click").map((t) => names[t]);
      if (conversions.length) groups.push({ events: conversions, where: [] });

      const found: StoredEvent[] = [];
      for (const group of groups) {
        for (const base of linkFilters) {
          const page = await events.query.events({
            project,
            events: group.events,
            types: ["track"],
            where: [...base, ...group.where],
            ...(q.before !== undefined ? { to: q.before } : {}),
            limit,
          });
          found.push(...page.items);
        }
      }
      found.sort((a, b) => b.timestamp - a.timestamp || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
      return found
        .slice(0, limit)
        .map((e) => fromLinksStoredEvent(e, names))
        .filter((e): e is LinksAnalyticsEventLike => e !== null);
    },
  };
}

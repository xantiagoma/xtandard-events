/**
 * A stand-in for the events HTTP API (ADR 0007) until the real handler lands: the `/config`
 * bootstrap and every `/api/*` route the SPA, the embeds and the hooks call, over a deterministic
 * seeded dataset (PRNG seed 42), typed by the contract (`src/schema.ts`, `src/store/contract.ts`).
 * Reports are computed over the dataset with small straightforward implementations, so the UI shows
 * consistent numbers (breakdowns, filters, funnels, cohorts); they are not the reference
 * implementation (`src/reports/reference.ts` is).
 *
 * Isolated on purpose: `createMockApi()` returns a kit-panel `api(request, path)` function, so the
 * e2e server can swap it for the real `createFetchHandler` without touching the specs.
 *
 * Auth model of the mock: no header = the admin principal; `Authorization: Bearer evt_…` = a viewer
 * token minted by `POST viewer-tokens` (base64url JSON scope, not signed — mock only).
 *
 * @module
 */

import type { ColumnFilter } from "@xtandard/lib/filters";
import type {
  EventType,
  Group,
  JsonObject,
  Person,
  Project,
  StoredEvent,
  WriteKey,
} from "../src/schema.ts";
import type {
  EventNameStat,
  FunnelLine,
  FunnelQuery,
  FunnelResult,
  Page,
  RetentionQuery,
  RetentionResult,
  TrendsLine,
  TrendsQuery,
  TrendsResult,
} from "../src/store/contract.ts";
import { DEFAULT_CAPABILITIES } from "../src/store/contract.ts";

const DAY = 86_400_000;
const WEEK = 7 * DAY;

/* ─── Seeded data ───────────────────────────────────────────────────────────── */

/** mulberry32: a tiny deterministic PRNG. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FIRST = [
  "Ada",
  "Grace",
  "Alan",
  "Edsger",
  "Barbara",
  "Ken",
  "Margaret",
  "Linus",
  "Radia",
  "Donald",
  "Frances",
  "John",
  "Hedy",
  "Dennis",
  "Katherine",
];
const LAST = [
  "Lovelace",
  "Hopper",
  "Turing",
  "Dijkstra",
  "Liskov",
  "Thompson",
  "Hamilton",
  "Torvalds",
  "Perlman",
  "Knuth",
  "Allen",
  "Backus",
  "Lamarr",
  "Ritchie",
  "Johnson",
];
export const MOCK_GROUPS: { id: string; name: string; plan: string; employees: number }[] = [
  { id: "acme", name: "Acme Corp", plan: "enterprise", employees: 1200 },
  { id: "globex", name: "Globex", plan: "pro", employees: 340 },
  { id: "initech", name: "Initech", plan: "pro", employees: 120 },
  { id: "umbrella", name: "Umbrella", plan: "free", employees: 45 },
  { id: "hooli", name: "Hooli", plan: "enterprise", employees: 5000 },
  { id: "stark", name: "Stark Industries", plan: "pro", employees: 800 },
];
const COUNTRIES = ["US", "US", "US", "DE", "GB", "FR", "CO", "BR", "IN", "JP"];
const PAGES = ["Home", "Pricing", "Docs", "Dashboard", "Dashboard", "Settings"];
const PLANS = ["free", "free", "pro", "pro", "enterprise"];
const SOURCES = ["google", "newsletter", "twitter", "direct", "direct"];

interface MockProject {
  project: Project;
  keys: WriteKey[];
}

/** Everything the mock serves; shared by every panel variant of one server. */
export interface MockData {
  now: number;
  projects: Map<string, MockProject>;
  events: StoredEvent[];
  /** Insertion sequence per event id (the live cursor). */
  seq: Map<string, number>;
  nextSeq: number;
  persons: Map<string, Person>;
  /** `${project}\u0000${distinctId}` → person id. */
  identities: Map<string, string>;
  groups: Map<string, Group>;
  /** Live events appended on polls. */
  liveTick: number;
}

const iso = (t: number) => new Date(t).toISOString();
const idKey = (project: string, distinctId: string) => `${project}\u0000${distinctId}`;

/** Build the seeded dataset (`now` anchors every timestamp). */
export function createMockData(now = Date.now()): MockData {
  const rand = prng(42);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
  const data: MockData = {
    now,
    projects: new Map(),
    events: [],
    seq: new Map(),
    nextSeq: 1,
    persons: new Map(),
    identities: new Map(),
    groups: new Map(),
    liveTick: 0,
  };
  const created = iso(now - 140 * DAY);
  data.projects.set("default", {
    project: {
      id: "default",
      name: "Acme App",
      ipMode: "hash",
      botMode: "drop",
      timezone: "UTC",
      createdAt: created,
      updatedAt: created,
    },
    keys: [
      {
        key: "wk_demo_web_3f9a1c2b7d4e5f60718293a4b5c6d7e8",
        project: "default",
        label: "Web app",
        createdAt: created,
        revokedAt: null,
      },
      {
        key: "wk_demo_api_0a1b2c3d4e5f60718293a4b5c6d7e8f9",
        project: "default",
        label: "Backend",
        createdAt: created,
        revokedAt: null,
      },
      {
        key: "wk_demo_old_99887766554433221100aabbccddeeff",
        project: "default",
        label: "Old mobile",
        createdAt: created,
        revokedAt: iso(now - 30 * DAY),
      },
    ],
  });
  const mCreated = iso(now - 3 * DAY);
  data.projects.set("marketing", {
    project: {
      id: "marketing",
      name: "Marketing site",
      ipMode: "drop",
      botMode: "drop",
      timezone: "UTC",
      createdAt: mCreated,
      updatedAt: mCreated,
    },
    keys: [
      {
        key: "wk_marketing_5566778899aabbccddeeff0011223344",
        project: "marketing",
        label: "Website",
        createdAt: mCreated,
        revokedAt: null,
      },
    ],
  });

  const raw: Omit<StoredEvent, "id">[] = [];
  let msg = 0;
  const emit = (e: {
    type: EventType;
    event: string;
    t: number;
    userId: string | null;
    anonymousId: string | null;
    groupId: string | null;
    properties?: JsonObject;
    traits?: JsonObject | null;
    country: string;
    page?: string;
  }) => {
    const distinctId = e.userId ?? e.anonymousId!;
    raw.push({
      project: "default",
      messageId: `msg_${(++msg).toString(36)}`,
      type: e.type,
      event: e.event,
      distinctId,
      userId: e.userId,
      anonymousId: e.anonymousId,
      groupId: e.groupId,
      timestamp: Math.round(e.t),
      receivedAt: Math.round(e.t) + 120,
      sentAt: Math.round(e.t) + 80,
      properties: e.properties ?? {},
      traits: e.traits ?? null,
      context: {
        library: { name: "analytics.js", version: "next-1.84.4" },
        userAgent: "Mozilla/5.0",
        ...(e.page ? { page: { path: `/${e.page.toLowerCase()}`, title: e.page } } : {}),
      },
      ip: null,
      country: e.country,
      region: null,
      city: null,
      bot: false,
    });
  };

  for (let i = 0; i < 64; i++) {
    const personId = `prs_${(1000 + i).toString(36)}`;
    const anon = `anon_${Math.floor(rand() * 0xffffffff)
      .toString(16)
      .padStart(8, "0")}`;
    const identified = i < 46;
    const first = pick(FIRST);
    const last = LAST[(i * 7) % LAST.length]!;
    const userId = identified ? `user_${100 + i}` : null;
    const group = identified ? MOCK_GROUPS[i % MOCK_GROUPS.length]! : null;
    const plan = pick(PLANS);
    const country = pick(COUNTRIES);
    const traits: JsonObject = identified
      ? { name: `${first} ${last}`, email: `${first}.${last}@example.com`.toLowerCase(), plan }
      : {};
    const firstSeen = now - Math.floor(rand() * 115 * DAY) - Math.floor(rand() * DAY);
    const engagement = 0.25 + rand() * 0.75; // sessions per day-ish
    const churnAfter = rand() < 0.45 ? Math.floor(rand() * 6) + 1 : 1000;

    let t = firstSeen;
    let sessions = 0;
    let lastSeen = firstSeen;
    while (t < now - 60_000 && sessions < churnAfter) {
      const uid = sessions === 0 ? null : userId;
      const gid = sessions === 0 ? null : (group?.id ?? null);
      const base = { userId: uid, anonymousId: anon, groupId: gid, country };
      let s = t;
      const step = () => (s += 20_000 + rand() * 240_000);
      if (sessions === 0) {
        emit({
          ...base,
          type: "page",
          event: "$page",
          t: s,
          properties: { name: "Home", path: "/", referrer: pick(SOURCES) },
          page: "Home",
        });
        step();
        emit({
          ...base,
          type: "page",
          event: "$page",
          t: s,
          properties: { name: "Pricing", path: "/pricing" },
          page: "Pricing",
        });
        if (identified) {
          step();
          emit({
            ...base,
            type: "track",
            event: "Signed Up",
            t: s,
            properties: { plan, source: pick(SOURCES) },
          });
          step();
          emit({ ...base, userId, type: "identify", event: "$identify", t: s, traits });
          if (group) {
            step();
            emit({
              ...base,
              userId,
              groupId: group.id,
              type: "group",
              event: "$group",
              t: s,
              traits: { name: group.name, plan: group.plan, employees: group.employees },
            });
          }
          if (rand() < 0.7) {
            step();
            emit({
              ...base,
              userId,
              groupId: group?.id ?? null,
              type: "track",
              event: "Project Created",
              t: s,
              properties: { template: pick(["blank", "saas", "shop"]) },
            });
          }
        }
      } else {
        const n = 1 + Math.floor(rand() * 4);
        for (let k = 0; k < n; k++) {
          const page = pick(PAGES);
          emit({
            ...base,
            type: "page",
            event: "$page",
            t: step(),
            properties: { name: page, path: `/${page.toLowerCase()}` },
            page,
          });
        }
        if (rand() < 0.6)
          emit({
            ...base,
            type: "track",
            event: "Report Viewed",
            t: step(),
            properties: { report: pick(["trends", "funnel", "retention"]) },
          });
        if (rand() < 0.25)
          emit({
            ...base,
            type: "track",
            event: "Project Created",
            t: step(),
            properties: { template: pick(["blank", "saas", "shop"]) },
          });
        if (rand() < 0.15)
          emit({
            ...base,
            type: "track",
            event: "Invite Sent",
            t: step(),
            properties: { role: pick(["member", "admin"]) },
          });
        if (rand() < 0.12)
          emit({
            ...base,
            type: "track",
            event: "Order Completed",
            t: step(),
            properties: {
              total: Math.round((19 + rand() * 280) * 100) / 100,
              currency: "USD",
              plan: pick(["pro", "enterprise"]),
            },
          });
        if (rand() < 0.05)
          emit({
            ...base,
            type: "track",
            event: "Plan Upgraded",
            t: step(),
            properties: { from: "free", to: pick(["pro", "enterprise"]) },
          });
      }
      lastSeen = Math.max(lastSeen, Math.round(s));
      sessions++;
      t += (0.5 + rand() * 2.5) * (DAY / engagement);
    }

    const distinctIds = userId && sessions > 0 ? [anon, userId] : [anon];
    for (const d of distinctIds) data.identities.set(idKey("default", d), personId);
    data.persons.set(personId, {
      id: personId,
      project: "default",
      distinctIds,
      traits: userId && sessions > 0 ? traits : {},
      identified: !!userId && sessions > 0,
      firstSeen,
      lastSeen,
      groups: group && userId ? [group.id] : [],
    });
  }

  raw.sort((a, b) => a.timestamp - b.timestamp);
  raw.forEach((e, i) => {
    const id = `01MOCK${String(i).padStart(8, "0")}`;
    data.events.push({ ...e, id });
    data.seq.set(id, data.nextSeq++);
  });

  for (const g of MOCK_GROUPS) {
    const members = [...data.persons.values()].filter((p) => p.groups.includes(g.id));
    if (members.length === 0) continue;
    data.groups.set(g.id, {
      id: g.id,
      project: "default",
      traits: { name: g.name, plan: g.plan, employees: g.employees },
      firstSeen: Math.min(...members.map((m) => m.firstSeen)),
      lastSeen: Math.max(...members.map((m) => m.lastSeen)),
      memberCount: members.length,
    });
  }
  return data;
}

/** Append one deterministic "live" event (the stream has something to show). */
function appendLiveEvent(data: MockData, project: string): void {
  if (project !== "default") return;
  const persons = [...data.persons.values()].filter((p) => p.identified);
  const p = persons[data.liveTick % persons.length]!;
  const names = ["$page", "Report Viewed", "$page", "Project Created", "$page", "Invite Sent"];
  const event = names[data.liveTick % names.length]!;
  data.liveTick++;
  const t = Date.now();
  const userId = p.distinctIds.find((d) => d.startsWith("user_")) ?? p.distinctIds[0]!;
  const e: StoredEvent = {
    id: `01LIVE${String(data.liveTick).padStart(8, "0")}`,
    project,
    messageId: `live_${data.liveTick}`,
    type: event === "$page" ? "page" : "track",
    event,
    distinctId: userId,
    userId,
    anonymousId: p.distinctIds[0] ?? null,
    groupId: p.groups[0] ?? null,
    timestamp: t,
    receivedAt: t,
    sentAt: t,
    properties: event === "$page" ? { name: "Dashboard", path: "/dashboard" } : { source: "live" },
    traits: null,
    context: { library: { name: "analytics.js" } },
    ip: null,
    country: "US",
    region: null,
    city: null,
    bot: false,
  };
  data.events.push(e);
  data.seq.set(e.id, data.nextSeq++);
  p.lastSeen = t;
}

/* ─── Field access and filters ──────────────────────────────────────────────── */

const ACTIVITY = new Set<EventType>(["track", "page", "screen"]);

function fieldValue(e: StoredEvent, field: string): unknown {
  const [head, ...rest] = field.split(".");
  if (rest.length === 0) return (e as unknown as Record<string, unknown>)[field];
  let cur: unknown =
    head === "properties"
      ? e.properties
      : head === "context"
        ? e.context
        : head === "traits"
          ? e.traits
          : undefined;
  for (const seg of rest) {
    if (!cur || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

function matchFilter(e: StoredEvent, cf: ColumnFilter): boolean {
  const v = fieldValue(e, cf.field);
  const f = cf.filter as {
    operator: string;
    value?: unknown;
    values?: unknown[];
    from?: number;
    to?: number;
  };
  const s = v === undefined || v === null ? null : String(v);
  const num = typeof v === "number" ? v : Number(v);
  switch (f.operator) {
    case "isNull":
      return v === undefined || v === null;
    case "isNotNull":
      return v !== undefined && v !== null;
    case "eq":
      return typeof f.value === "number" ? num === f.value : s === String(f.value);
    case "ne":
      return typeof f.value === "number" ? num !== f.value : s !== String(f.value);
    case "contains":
    case "ilike":
      return (
        s !== null && s.toLowerCase().includes(String(f.value).toLowerCase().replaceAll("%", ""))
      );
    case "startsWith":
      return s !== null && s.startsWith(String(f.value));
    case "endsWith":
      return s !== null && s.endsWith(String(f.value));
    case "inArray":
      return s !== null && (f.values ?? []).map(String).includes(s);
    case "notInArray":
      return s === null || !(f.values ?? []).map(String).includes(s);
    case "gt":
      return Number.isFinite(num) && num > Number(f.value);
    case "gte":
      return Number.isFinite(num) && num >= Number(f.value);
    case "lt":
      return Number.isFinite(num) && num < Number(f.value);
    case "lte":
      return Number.isFinite(num) && num <= Number(f.value);
    case "between":
      return Number.isFinite(num) && num >= Number(f.from) && num <= Number(f.to);
    default:
      return true;
  }
}

const matchAll = (e: StoredEvent, where: ColumnFilter[] | undefined) =>
  !where || where.every((cf) => matchFilter(e, cf));

const matchEvent = (e: StoredEvent, event: string) =>
  event === "$any" ? ACTIVITY.has(e.type) : e.event === event;

const toMs = (t: number | string) => (typeof t === "number" ? t : Date.parse(t));

function bucketStart(t: number, interval: "day" | "week"): number {
  const day = Math.floor(t / DAY) * DAY;
  if (interval === "day") return day;
  const dow = (new Date(day).getUTCDay() + 6) % 7; // Monday = 0
  return day - dow * DAY;
}

/* ─── Reports ───────────────────────────────────────────────────────────────── */

interface Scope {
  project: string;
  group?: string;
}

function scoped(data: MockData, scope: Scope): StoredEvent[] {
  return data.events.filter(
    (e) => e.project === scope.project && !e.bot && (!scope.group || e.groupId === scope.group),
  );
}

const personOf = (data: MockData, e: StoredEvent) =>
  data.identities.get(idKey(e.project, e.distinctId)) ?? `d:${e.distinctId}`;

const breakdownValue = (e: StoredEvent, field: string): string => {
  const v = fieldValue(e, field);
  return v === undefined || v === null || v === "" ? "(none)" : String(v);
};

export function mockTrends(
  data: MockData,
  scope: Scope,
  q: Omit<TrendsQuery, "project">,
): TrendsResult {
  const from = toMs(q.from);
  const to = toMs(q.to);
  const step = q.interval === "week" ? WEEK : DAY;
  const starts: number[] = [];
  for (let b = bucketStart(from, q.interval); b < to; b += step) starts.push(b);
  const events = scoped(data, scope).filter(
    (e) => e.timestamp >= from && e.timestamp < to && matchAll(e, q.where),
  );
  const lines: TrendsLine[] = [];
  q.series.forEach((s, si) => {
    const matching = events.filter((e) => matchEvent(e, s.event) && matchAll(e, s.where));
    const groups = new Map<string, StoredEvent[]>();
    for (const e of matching) {
      const key = q.breakdown ? breakdownValue(e, q.breakdown.field) : "";
      let list = groups.get(key);
      if (!list) groups.set(key, (list = []));
      list.push(e);
    }
    const measure = (list: StoredEvent[]): number => {
      if (s.math === "total") return list.length;
      if (s.math === "sum") {
        const path = s.property ?? "";
        return list.reduce((acc, e) => {
          const v = fieldValue(e, path);
          return typeof v === "number" ? acc + v : acc;
        }, 0);
      }
      const ids = new Set(
        list.map((e) => (s.unit === "group" ? e.groupId : personOf(data, e))).filter(Boolean),
      );
      return ids.size;
    };
    const lineOf = (key: string | undefined, list: StoredEvent[]): TrendsLine => ({
      series: si,
      label: s.label ?? s.event,
      ...(key !== undefined ? { breakdown: key } : {}),
      buckets: starts.map((b) => ({
        at: iso(b),
        value: measure(list.filter((e) => bucketStart(e.timestamp, q.interval) === b)),
      })),
      total: measure(list),
    });
    if (!q.breakdown) {
      lines.push(lineOf(undefined, matching));
      return;
    }
    const limit = Math.min(50, q.breakdown.limit ?? 10);
    const ranked = [...groups.entries()]
      .map(([k, list]) => ({ k, list, total: measure(list) }))
      .sort((a, b) => b.total - a.total || a.k.localeCompare(b.k));
    const kept = ranked.slice(0, limit).map((r) => lineOf(r.k, r.list));
    const rest = ranked.slice(limit).flatMap((r) => r.list);
    if (rest.length) kept.push(lineOf("$other", rest));
    lines.push(...kept);
  });
  return {
    lines,
    fromRollups: q.series.every((s) => s.math === "total") && !q.where && !q.breakdown,
  };
}

export function mockFunnel(
  data: MockData,
  scope: Scope,
  q: Omit<FunnelQuery, "project">,
): FunnelResult {
  const from = toMs(q.from);
  const to = toMs(q.to);
  const windowMs = q.windowMs ?? 14 * DAY;
  const events = scoped(data, scope).filter((e) => matchAll(e, q.where));
  const unitOf = (e: StoredEvent) => (q.unit === "group" ? e.groupId : personOf(data, e));
  const byUnit = new Map<string, StoredEvent[]>();
  for (const e of events) {
    const u = unitOf(e);
    if (!u) continue;
    let list = byUnit.get(u);
    if (!list) byUnit.set(u, (list = []));
    list.push(e);
  }
  const n = q.steps.length;
  // Per unit: the best chain (depth, times) and its first-step event.
  const results: { depth: number; times: number[]; first: StoredEvent }[] = [];
  for (const list of byUnit.values()) {
    list.sort((a, b) => a.timestamp - b.timestamp);
    let best: { depth: number; times: number[]; first: StoredEvent } | null = null;
    for (const e of list) {
      if (
        e.timestamp < from ||
        e.timestamp >= to ||
        !matchEvent(e, q.steps[0]!.event) ||
        !matchAll(e, q.steps[0]!.where)
      )
        continue;
      const times = [e.timestamp];
      let k = 1;
      for (const next of list) {
        if (k >= n) break;
        if (next.timestamp <= times[k - 1]! || next.timestamp > e.timestamp + windowMs) continue;
        if (matchEvent(next, q.steps[k]!.event) && matchAll(next, q.steps[k]!.where)) {
          times.push(next.timestamp);
          k++;
        }
      }
      if (!best || k > best.depth) best = { depth: k, times, first: e };
    }
    if (best) results.push(best);
  }
  const lineOf = (rs: typeof results, breakdown?: string): FunnelLine => {
    const counts = q.steps.map((_, k) => rs.filter((r) => r.depth > k).length);
    return {
      ...(breakdown !== undefined ? { breakdown } : {}),
      steps: q.steps.map((s, k) => {
        const reached = rs.filter((r) => r.depth > k);
        const avg =
          k === 0 || reached.length === 0
            ? null
            : reached.reduce((a, r) => a + (r.times[k]! - r.times[k - 1]!), 0) /
              reached.length /
              1000;
        return {
          label: s.label ?? s.event,
          event: s.event,
          count: counts[k]!,
          conversion: counts[0] ? counts[k]! / counts[0] : 0,
          stepConversion: k === 0 ? 1 : counts[k - 1] ? counts[k]! / counts[k - 1]! : 0,
          avgSecondsFromPrevious: avg,
        };
      }),
    };
  };
  const result: FunnelResult = { overall: lineOf(results) };
  if (q.breakdown) {
    const field = q.breakdown.field;
    const groups = new Map<string, typeof results>();
    for (const r of results) {
      const k = breakdownValue(r.first, field);
      let list = groups.get(k);
      if (!list) groups.set(k, (list = []));
      list.push(r);
    }
    result.breakdown = [...groups.entries()]
      .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
      .slice(0, q.breakdown.limit ?? 10)
      .map(([k, rs]) => lineOf(rs, k));
  }
  return result;
}

export function mockRetention(
  data: MockData,
  scope: Scope,
  q: Omit<RetentionQuery, "project">,
): RetentionResult {
  const from = toMs(q.from);
  const to = toMs(q.to);
  const periods = Math.min(26, Math.max(1, q.periods ?? 8));
  const step = q.interval === "week" ? WEEK : DAY;
  const returnEvent = q.returnEvent ?? "$any";
  const events = scoped(data, scope).filter((e) => matchAll(e, q.where));
  const byPerson = new Map<string, StoredEvent[]>();
  for (const e of events) {
    const p = personOf(data, e);
    let list = byPerson.get(p);
    if (!list) byPerson.set(p, (list = []));
    list.push(e);
  }
  const cohorts = new Map<number, { size: number; counts: number[] }>();
  for (let b = bucketStart(from, q.interval); b < to; b += step)
    cohorts.set(b, { size: 0, counts: Array.from({ length: periods }, () => 0) });
  for (const [pid, list] of byPerson) {
    const start = q.startEvent
      ? list
          .filter((e) => e.event === q.startEvent)
          .reduce<number | null>(
            (m, e) => (m === null ? e.timestamp : Math.min(m, e.timestamp)),
            null,
          )
      : (data.persons.get(pid)?.firstSeen ?? Math.min(...list.map((e) => e.timestamp)));
    if (start === null || start < from || start >= to) continue;
    const c = cohorts.get(bucketStart(start, q.interval));
    if (!c) continue;
    c.size++;
    const cohortStart = bucketStart(start, q.interval);
    for (let k = 0; k < periods; k++) {
      const lo = cohortStart + k * step;
      const hi = lo + step;
      if (list.some((e) => e.timestamp >= lo && e.timestamp < hi && matchEvent(e, returnEvent)))
        c.counts[k]!++;
    }
  }
  return {
    interval: q.interval,
    periods,
    cohorts: [...cohorts.entries()].map(([at, c]) => ({
      at: iso(at),
      size: c.size,
      counts: c.counts,
    })),
  };
}

/* ─── Lists ─────────────────────────────────────────────────────────────────── */

const encodeCursor = (offset: number) => `o${offset}`;
const decodeCursor = (cursor: string | null) =>
  cursor && /^o\d+$/.test(cursor) ? Number(cursor.slice(1)) : 0;

function paginate<T>(items: T[], cursor: string | null, limit: number): Page<T> {
  const start = decodeCursor(cursor);
  const page = items.slice(start, start + limit);
  return { items: page, next: start + limit < items.length ? encodeCursor(start + limit) : null };
}

const newestFirst = (a: StoredEvent, b: StoredEvent) =>
  b.timestamp - a.timestamp || (a.id < b.id ? 1 : -1);

/* ─── HTTP ──────────────────────────────────────────────────────────────────── */

/** The actions of the mock's admin principal. */
export const ALL_ACTIONS = [
  "events:read",
  "persons:read",
  "persons:write",
  "persons:export",
  "export:run",
  "projects:read",
  "projects:write",
  "keys:read",
  "keys:write",
  "viewer-token:create",
] as const;
const WRITES = new Set(["persons:write", "projects:write", "keys:write", "viewer-token:create"]);

/** Options for {@link createMockApi}. */
export interface MockApiOptions {
  /** The shared dataset (one per server). */
  data: MockData;
  title?: string;
  basePath?: string;
  readonly?: boolean;
  /** The admin principal's actions (default: all). */
  allowed?: readonly string[];
}

interface ViewerClaims {
  project: string;
  group?: string;
  allow?: string[];
  exp: number;
}

const b64url = (s: string) => Buffer.from(s).toString("base64url");

/** A mock viewer token (unsigned; the real one is an HMAC'd kit scoped token). */
export function mockViewerToken(claims: Omit<ViewerClaims, "exp"> & { exp?: number }): string {
  return `evt_${b64url(JSON.stringify({ exp: Date.now() + 3_600_000, ...claims }))}`;
}

function readViewer(request: Request): ViewerClaims | null | "invalid" {
  const auth = request.headers.get("authorization");
  if (!auth?.startsWith("Bearer evt_")) return null;
  try {
    const claims = JSON.parse(
      Buffer.from(auth.slice("Bearer evt_".length), "base64url").toString(),
    ) as ViewerClaims;
    if (typeof claims.project !== "string" || claims.exp < Date.now()) return "invalid";
    return claims;
  } catch {
    return "invalid";
  }
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fail = (status: number, error: string, code?: string) =>
  json({ error, ...(code ? { code } : {}) }, status);

const DURATIONS: Record<string, number> = { "1h": 3_600_000, "1d": DAY, "7d": 7 * DAY };

/**
 * The mock API as a kit panel `api(request, path)`: answers `/config` and `/api/*`, `null` for
 * anything else (the panel serves the SPA).
 */
export function createMockApi(
  options: MockApiOptions,
): (request: Request, path: string) => Promise<Response | null> {
  const { data } = options;
  const allowedAdmin = (options.allowed ?? ALL_ACTIONS).filter(
    (a) => !(options.readonly && WRITES.has(a)),
  );

  return async (request, path) => {
    if (path !== "/config" && !path.startsWith("/api/")) return null;
    const url = new URL(request.url);
    const method = request.method;
    const viewer = readViewer(request);
    if (viewer === "invalid") return fail(401, "Invalid or expired viewer token", "TOKEN");
    const allowed = viewer ? (viewer.allow ?? ["events:read"]) : allowedAdmin;
    const can = (a: string) => allowed.includes(a);
    const visibleProjects = [...data.projects.values()]
      .map((p) => p.project)
      .filter((p) => !viewer || p.id === viewer.project);

    if (path === "/config") {
      return json({
        title: options.title ?? "Acme Analytics",
        basePath: options.basePath ?? "",
        readonly: !!options.readonly,
        authenticated: true,
        principal: viewer ? { id: `viewer:${viewer.project}` } : { id: "usr_admin", name: "Admin" },
        allowed,
        viewer: viewer
          ? { project: viewer.project, ...(viewer.group ? { group: viewer.group } : {}) }
          : null,
        projects: visibleProjects.map((p) => ({ id: p.id, name: p.name })),
        capabilities: DEFAULT_CAPABILITIES,
      });
    }

    const body = async <T>() => (await request.json()) as T;
    const guard = (action: string): Response | null => {
      if (options.readonly && WRITES.has(action))
        return fail(423, "The panel is read-only", "READONLY");
      return can(action) ? null : fail(403, `Not allowed: ${action}`, "FORBIDDEN");
    };

    // Projects
    if (path === "/api/projects") {
      if (method === "GET") return guard("projects:read") ?? json({ projects: visibleProjects });
      if (method === "POST") {
        const denied = guard("projects:write");
        if (denied) return denied;
        const b = await body<{
          id: string;
          name: string;
          ipMode?: Project["ipMode"];
          botMode?: Project["botMode"];
        }>();
        if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(b.id ?? ""))
          return fail(400, "Invalid project id", "VALIDATION");
        if (data.projects.has(b.id)) return fail(409, `Project ${b.id} exists`, "CONFLICT");
        const now = iso(Date.now());
        const project: Project = {
          id: b.id,
          name: b.name || b.id,
          ipMode: b.ipMode ?? "hash",
          botMode: b.botMode ?? "drop",
          timezone: "UTC",
          createdAt: now,
          updatedAt: now,
        };
        data.projects.set(b.id, { project, keys: [] });
        return json(project, 201);
      }
    }

    const m = /^\/api\/projects\/([^/]+)(\/.*)?$/.exec(path);
    if (!m) return fail(404, "Not found", "NOT_FOUND");
    const pid = decodeURIComponent(m[1]!);
    const rest = m[2] ?? "";
    const entry = data.projects.get(pid);
    if (viewer && viewer.project !== pid)
      return fail(403, "Outside the token's project", "FORBIDDEN");
    if (!entry) return fail(404, `Unknown project ${pid}`, "NOT_FOUND");
    const scope: Scope = { project: pid, ...(viewer?.group ? { group: viewer.group } : {}) };
    const q = url.searchParams;
    const limit = Math.min(500, Math.max(1, Number(q.get("limit") ?? 50) || 50));

    if (rest === "") {
      if (method === "GET") return guard("projects:read") ?? json(entry.project);
      if (method === "PATCH") {
        const denied = guard("projects:write");
        if (denied) return denied;
        const b = await body<Partial<Project>>();
        entry.project = {
          ...entry.project,
          ...(b.name ? { name: b.name } : {}),
          ...(b.ipMode ? { ipMode: b.ipMode } : {}),
          ...(b.botMode ? { botMode: b.botMode } : {}),
          updatedAt: iso(Date.now()),
        };
        return json(entry.project);
      }
      if (method === "DELETE") {
        const denied = guard("projects:write");
        if (denied) return denied;
        data.projects.delete(pid);
        data.events = data.events.filter((e) => e.project !== pid);
        return new Response(null, { status: 204 });
      }
    }

    if (rest === "/keys") {
      if (method === "GET") return guard("keys:read") ?? json({ keys: entry.keys });
      if (method === "POST") {
        const denied = guard("keys:write");
        if (denied) return denied;
        const b = await body<{ label?: string }>();
        const key: WriteKey = {
          key: `wk_${Array.from({ length: 32 }, (_, i) => "abcdefghijklmnopqrstuvwxyz0123456789"[(i * 7 + entry.keys.length * 13 + Date.now()) % 36]).join("")}`,
          project: pid,
          label: b.label ?? "",
          createdAt: iso(Date.now()),
          revokedAt: null,
        };
        entry.keys.unshift(key);
        return json(key, 201);
      }
    }
    const keyMatch = /^\/keys\/([^/]+)$/.exec(rest);
    if (keyMatch && method === "DELETE") {
      const denied = guard("keys:write");
      if (denied) return denied;
      const k = entry.keys.find((x) => x.key === decodeURIComponent(keyMatch[1]!));
      if (!k) return fail(404, "Unknown key", "NOT_FOUND");
      k.revokedAt ??= iso(Date.now());
      return json(k);
    }

    if (rest === "/viewer-tokens" && method === "POST") {
      const denied = guard("viewer-token:create");
      if (denied) return denied;
      const b = await body<{ group?: string; allow?: string[]; expiresIn?: string }>();
      const exp = Date.now() + (DURATIONS[b.expiresIn ?? "1h"] ?? 3_600_000);
      return json(
        {
          token: mockViewerToken({
            project: pid,
            ...(b.group ? { group: b.group } : {}),
            ...(b.allow ? { allow: b.allow } : {}),
            exp,
          }),
          expiresAt: iso(exp),
        },
        201,
      );
    }

    // Reports
    if (method === "POST" && (rest === "/trends" || rest === "/funnel" || rest === "/retention")) {
      const denied = guard("events:read");
      if (denied) return denied;
      const b = await body<Record<string, unknown>>();
      if (typeof b.from !== "string" && typeof b.from !== "number")
        return fail(400, "from is required", "VALIDATION");
      if (rest === "/trends") {
        const t = b as unknown as Omit<TrendsQuery, "project">;
        if (!Array.isArray(t.series) || t.series.length < 1 || t.series.length > 5)
          return fail(400, "1–5 series", "VALIDATION");
        return json(mockTrends(data, scope, t));
      }
      if (rest === "/funnel") {
        const f = b as unknown as Omit<FunnelQuery, "project">;
        if (!Array.isArray(f.steps) || f.steps.length < 2 || f.steps.length > 6)
          return fail(400, "2–6 steps", "REPORT_LIMIT");
        return json(mockFunnel(data, scope, f));
      }
      return json(mockRetention(data, scope, b as unknown as Omit<RetentionQuery, "project">));
    }

    const del = /^\/persons\/([^/]+)$/.exec(rest);
    if (del && method === "DELETE") {
      const denied = guard("persons:write");
      if (denied) return denied;
      const id = decodeURIComponent(del[1]!);
      const person = data.persons.get(id);
      if (!person || person.project !== pid) return fail(404, "Unknown person", "NOT_FOUND");
      const before = data.events.length;
      data.events = data.events.filter((e) => !(e.project === pid && personOf(data, e) === id));
      for (const d of person.distinctIds) data.identities.delete(idKey(pid, d));
      data.persons.delete(id);
      for (const g of data.groups.values())
        if (person.groups.includes(g.id)) g.memberCount = Math.max(0, g.memberCount - 1);
      return json({ events: before - data.events.length, identities: person.distinctIds.length });
    }

    if (method !== "GET") return fail(405, "Method not allowed");

    if (rest === "/events") {
      const denied = guard("events:read");
      if (denied) return denied;
      const event = q.get("event");
      const filter = (e: StoredEvent) =>
        (!event || e.event === event) &&
        (!q.get("groupId") || e.groupId === q.get("groupId")) &&
        (!q.get("distinctId") || e.distinctId === q.get("distinctId")) &&
        (!q.get("personId") || personOf(data, e) === q.get("personId"));
      const after = q.get("after");
      if (after !== null) {
        if (after !== "") appendLiveEvent(data, pid);
        const since = after === "" ? data.nextSeq - 1 : Number(after.replace(/^s/, "")) || 0;
        const items = scoped(data, scope)
          .filter((e) => (data.seq.get(e.id) ?? 0) > since && filter(e))
          .sort((a, b) => (data.seq.get(a.id) ?? 0) - (data.seq.get(b.id) ?? 0))
          .slice(0, limit);
        const last = items.length ? data.seq.get(items[items.length - 1]!.id)! : since;
        return json({ items, next: `s${last}` } satisfies Page<StoredEvent>);
      }
      return json(
        paginate(scoped(data, scope).filter(filter).sort(newestFirst), q.get("cursor"), limit),
      );
    }
    if (rest === "/event-names") {
      const denied = guard("events:read");
      if (denied) return denied;
      const stats = new Map<string, EventNameStat>();
      for (const e of scoped(data, scope)) {
        const s = stats.get(e.event) ?? { event: e.event, type: e.type, count: 0, lastSeen: 0 };
        s.count++;
        s.lastSeen = Math.max(s.lastSeen, e.timestamp);
        stats.set(e.event, s);
      }
      return json({ events: [...stats.values()].sort((a, b) => b.count - a.count) });
    }
    if (rest === "/property-keys") {
      const denied = guard("events:read");
      if (denied) return denied;
      const event = q.get("event");
      const keys = new Set<string>();
      for (const e of scoped(data, scope))
        if (!event || e.event === event)
          for (const k of Object.keys(e.properties)) keys.add(`properties.${k}`);
      return json({ keys: [...keys].sort() });
    }
    if (rest === "/catalog") return json({ events: [], unknown: "allow" });
    if (rest === "/export") {
      const denied = guard("export:run");
      if (denied) return denied;
      const from = q.get("from") ? Date.parse(q.get("from")!) : -Infinity;
      const to = q.get("to") ? Date.parse(q.get("to")!) : Infinity;
      const lines = data.events
        .filter((e) => e.project === pid && e.timestamp >= from && e.timestamp < to)
        .map((e) => JSON.stringify(e));
      return new Response(lines.join("\n") + (lines.length ? "\n" : ""), {
        headers: { "content-type": "application/x-ndjson" },
      });
    }

    // Persons
    const persons = () =>
      [...data.persons.values()].filter(
        (p) => p.project === pid && (!scope.group || p.groups.includes(scope.group)),
      );
    if (rest === "/persons") {
      const denied = guard("persons:read");
      if (denied) return denied;
      const search = q.get("search")?.toLowerCase();
      const groupId = q.get("groupId");
      const items = persons()
        .filter((p) => !groupId || p.groups.includes(groupId))
        .filter(
          (p) =>
            !search ||
            p.distinctIds.some((d) => d.toLowerCase().includes(search)) ||
            String(p.traits.email ?? "")
              .toLowerCase()
              .includes(search) ||
            String(p.traits.name ?? "")
              .toLowerCase()
              .includes(search),
        )
        .sort((a, b) => b.lastSeen - a.lastSeen);
      return json(paginate(items, q.get("cursor"), Math.min(200, limit)));
    }
    const personMatch = /^\/persons\/([^/]+)(\/events|\/export)?$/.exec(rest);
    if (personMatch) {
      const denied = guard("persons:read");
      if (denied) return denied;
      const person = persons().find((p) => p.id === decodeURIComponent(personMatch[1]!));
      if (!person) return fail(404, "Unknown person", "NOT_FOUND");
      const theirs = () =>
        data.events
          .filter((e) => e.project === pid && personOf(data, e) === person.id)
          .sort(newestFirst);
      if (personMatch[2] === "/events") return json(paginate(theirs(), q.get("cursor"), limit));
      if (personMatch[2] === "/export") {
        return guard("persons:export") ?? json({ person, events: theirs() });
      }
      return json(person);
    }

    // Groups
    if (rest === "/groups") {
      const denied = guard("persons:read");
      if (denied) return denied;
      const search = q.get("search")?.toLowerCase();
      const items = [...data.groups.values()]
        .filter((g) => g.project === pid && (!scope.group || g.id === scope.group))
        .filter(
          (g) =>
            !search ||
            g.id.includes(search) ||
            String(g.traits.name ?? "")
              .toLowerCase()
              .includes(search),
        )
        .sort((a, b) => b.lastSeen - a.lastSeen);
      return json(paginate(items, q.get("cursor"), limit));
    }
    const groupMatch = /^\/groups\/([^/]+)(\/events)?$/.exec(rest);
    if (groupMatch) {
      const denied = guard("persons:read");
      if (denied) return denied;
      const gid = decodeURIComponent(groupMatch[1]!);
      const group = data.groups.get(gid);
      if (!group || group.project !== pid || (scope.group && scope.group !== gid))
        return fail(404, "Unknown account", "NOT_FOUND");
      if (groupMatch[2]) {
        return json(
          paginate(
            data.events.filter((e) => e.project === pid && e.groupId === gid).sort(newestFirst),
            q.get("cursor"),
            limit,
          ),
        );
      }
      return json(group);
    }
    return fail(404, "Not found", "NOT_FOUND");
  };
}

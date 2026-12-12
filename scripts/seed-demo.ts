/**
 * The deterministic demo dataset, seeded through `events.ingest()` (the same path as `/v1/batch`):
 * project `default` "Acme App" (64 people over ~115 days: 46 identified in six accounts, 18
 * anonymous; page views, sign-ups, projects, reports, orders…, and an A/B test: `new-onboarding`
 * exposures with `Onboarding Completed` conversions, {@link DEMO_EXPERIMENT}) with three write keys
 * (one revoked), and an empty project `marketing` "Marketing site" with one key.
 *
 * Fixed points the e2e specs and screenshots rely on: person `prs_rs` is "Margaret Lovelace",
 * `prs_sk` is "Ada Hopper" (`user_128`), accounts `acme` "Acme Corp" and `globex` "Globex". Person
 * ids are pinned only when the store was built with {@link pinnedPersonIds} (the e2e server does);
 * elsewhere they are the store's own.
 *
 *   bun scripts/seed-demo.ts --store sqlite:./demo.db   # seed a store for `xtandard-events serve`
 *
 * Countries come from documentation IPs (`context.ip`) through {@link demoGeo}: pass it as the
 * engine's `geo` to get the per-country breakdowns.
 *
 * @module
 */

import type { Events } from "../src/engine.ts";
import type { GeoLookup } from "../src/ingest/geo.ts";

type AnyEvents = Events<any>; // oxlint-disable-line no-explicit-any -- any catalog
type Message = Record<string, unknown>;

const DAY = 86_400_000;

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

/** The demo accounts (`group` traits). */
export const DEMO_GROUPS = [
  { id: "acme", name: "Acme Corp", plan: "enterprise", employees: 1200 },
  { id: "globex", name: "Globex", plan: "pro", employees: 340 },
  { id: "initech", name: "Initech", plan: "pro", employees: 120 },
  { id: "umbrella", name: "Umbrella", plan: "free", employees: 45 },
  { id: "hooli", name: "Hooli", plan: "enterprise", employees: 5000 },
  { id: "stark", name: "Stark Industries", plan: "pro", employees: 800 },
] as const;

const COUNTRIES = ["US", "US", "US", "DE", "GB", "FR", "CO", "BR", "IN", "JP"];
const PAGES = ["Home", "Pricing", "Docs", "Dashboard", "Dashboard", "Settings"];
const PLANS = ["free", "free", "pro", "pro", "enterprise"];
const SOURCES = ["google", "newsletter", "twitter", "direct", "direct"];
const COUNTRY_CODES = [...new Set(COUNTRIES)];

/** The documentation IP (RFC 5737) standing for `country`. */
const ipOf = (country: string): string => `203.0.113.${COUNTRY_CODES.indexOf(country) + 1}`;

/** Geo lookup for the demo IPs (`203.0.113.n` → its country). Pass as the engine's `geo`. */
export const demoGeo: GeoLookup = (_request, ip) => {
  const m = ip ? /^203\.0\.113\.(\d+)$/.exec(ip) : null;
  const country = m ? COUNTRY_CODES[Number(m[1]) - 1] : undefined;
  return country ? { country } : null;
};

/** The person id the demo pins for person `index` (`prs_rs` = 0, `prs_sk` = 28). */
export const demoPersonId = (index: number): string => `prs_${(1000 + index).toString(36)}`;

/** One demo person: its messages (oldest first) and who they are. */
export interface DemoPerson {
  index: number;
  /** The pinned person id ({@link demoPersonId}). */
  personId: string;
  name: string | null;
  userId: string | null;
  anonymousId: string;
  group: string | null;
  messages: Message[];
}

/** Generate the 64 demo people of project `default`, anchored at `now`. Pure and deterministic. */
export function demoPeople(now: number): DemoPerson[] {
  const rand = prng(42);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
  const people: DemoPerson[] = [];
  let msg = 0;

  for (let i = 0; i < 64; i++) {
    const anon = `anon_${Math.floor(rand() * 0xffffffff)
      .toString(16)
      .padStart(8, "0")}`;
    const identified = i < 46;
    const first = pick(FIRST);
    const last = LAST[(i * 7) % LAST.length]!;
    const userId = identified ? `user_${100 + i}` : null;
    const group = identified ? DEMO_GROUPS[i % DEMO_GROUPS.length]! : null;
    const plan = pick(PLANS);
    const country = pick(COUNTRIES);
    const traits = identified
      ? { name: `${first} ${last}`, email: `${first}.${last}@example.com`.toLowerCase(), plan }
      : {};
    const firstSeen = now - Math.floor(rand() * 115 * DAY) - Math.floor(rand() * DAY);
    const engagement = 0.25 + rand() * 0.75; // sessions per day-ish
    const churnAfter = rand() < 0.45 ? Math.floor(rand() * 6) + 1 : 1000;
    const messages: Message[] = [];
    const emit = (m: {
      type: string;
      t: number;
      userId: string | null;
      event?: string;
      name?: string;
      groupId?: string;
      properties?: Record<string, unknown>;
      traits?: Record<string, unknown>;
    }) => {
      const t = Math.round(m.t);
      messages.push({
        type: m.type,
        messageId: `demo_${(++msg).toString(36)}`,
        anonymousId: anon,
        ...(m.userId ? { userId: m.userId } : {}),
        ...(m.event ? { event: m.event } : {}),
        ...(m.name ? { name: m.name } : {}),
        ...(m.groupId ? { groupId: m.groupId } : {}),
        ...(m.properties ? { properties: m.properties } : {}),
        ...(m.traits ? { traits: m.traits } : {}),
        // No `sentAt`: it would skew-correct these historical timestamps to "now".
        timestamp: new Date(t).toISOString(),
        context: {
          ip: ipOf(country),
          library: { name: "analytics.js", version: "next-1.84.4" },
          userAgent:
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
          ...(m.type === "page" && m.name
            ? { page: { path: `/${m.name.toLowerCase()}`, title: m.name } }
            : {}),
        },
      });
    };

    let t = firstSeen;
    let sessions = 0;
    while (t < now - 60_000 && sessions < churnAfter) {
      const uid = sessions === 0 ? null : userId;
      let s = t;
      const step = () => (s += 20_000 + rand() * 240_000);
      if (sessions === 0) {
        emit({
          type: "page",
          userId: uid,
          t: s,
          name: "Home",
          properties: { name: "Home", path: "/", referrer: pick(SOURCES) },
        });
        step();
        emit({
          type: "page",
          userId: uid,
          t: s,
          name: "Pricing",
          properties: { name: "Pricing", path: "/pricing" },
        });
        if (identified) {
          step();
          emit({
            type: "track",
            userId: uid,
            event: "Signed Up",
            t: s,
            properties: { plan, source: pick(SOURCES) },
          });
          step();
          emit({ type: "identify", userId, t: s, traits });
          if (group) {
            step();
            emit({
              type: "group",
              userId,
              groupId: group.id,
              t: s,
              traits: { name: group.name, plan: group.plan, employees: group.employees },
            });
          }
          if (rand() < 0.7) {
            step();
            emit({
              type: "track",
              userId,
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
            type: "page",
            userId: uid,
            t: step(),
            name: page,
            properties: { name: page, path: `/${page.toLowerCase()}` },
          });
        }
        if (rand() < 0.6)
          emit({
            type: "track",
            userId: uid,
            event: "Report Viewed",
            t: step(),
            properties: { report: pick(["trends", "funnel", "retention"]) },
          });
        if (rand() < 0.25)
          emit({
            type: "track",
            userId: uid,
            event: "Project Created",
            t: step(),
            properties: { template: pick(["blank", "saas", "shop"]) },
          });
        if (rand() < 0.15)
          emit({
            type: "track",
            userId: uid,
            event: "Invite Sent",
            t: step(),
            properties: { role: pick(["member", "admin"]) },
          });
        if (rand() < 0.12)
          emit({
            type: "track",
            userId: uid,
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
            type: "track",
            userId: uid,
            event: "Plan Upgraded",
            t: step(),
            properties: { from: "free", to: pick(["pro", "enterprise"]) },
          });
      }
      sessions++;
      t += (0.5 + rand() * 2.5) * (DAY / engagement);
    }
    people.push({
      index: i,
      personId: demoPersonId(i),
      name: identified ? `${first} ${last}` : null,
      userId,
      anonymousId: anon,
      group: group?.id ?? null,
      messages,
    });
  }
  return people;
}

/** The demo A/B test: flag, variants, and the conversion event. */
export const DEMO_EXPERIMENT = {
  flag: "new-onboarding",
  control: "control",
  treatment: "checklist",
  conversion: "Onboarding Completed",
} as const;

/**
 * The demo experiment's messages for `people` (the identified ones): one `Experiment Viewed`
 * exposure each within the last three weeks — even indices see `control`, odd ones `checklist` —
 * and an `Onboarding Completed` an hour later for a third of control and two thirds of checklist.
 * Deterministic and outside {@link demoPeople}'s random stream, so the rest of the demo is unchanged.
 */
export function demoExperimentMessages(people: DemoPerson[], now: number): Message[] {
  const messages: Message[] = [];
  for (const person of people) {
    if (!person.userId) continue;
    const treated = person.index % 2 === 1;
    const at = now - (1 + (person.index % 20)) * DAY - 3_600_000;
    const base = {
      anonymousId: person.anonymousId,
      userId: person.userId,
      context: { ip: "203.0.113.1", library: { name: "analytics.js" } },
    };
    messages.push({
      ...base,
      type: "track",
      messageId: `demo_exp_${person.index}`,
      event: "Experiment Viewed",
      properties: {
        flag: DEMO_EXPERIMENT.flag,
        variant: treated ? DEMO_EXPERIMENT.treatment : DEMO_EXPERIMENT.control,
      },
      timestamp: new Date(at).toISOString(),
    });
    if (treated ? person.index % 6 !== 5 : person.index % 6 === 0) {
      messages.push({
        ...base,
        type: "track",
        messageId: `demo_conv_${person.index}`,
        event: DEMO_EXPERIMENT.conversion,
        properties: { steps: 4 },
        timestamp: new Date(at + 3_600_000).toISOString(),
      });
    }
  }
  return messages;
}

/**
 * A store `generateId` that hands out pinned ids first: call `pin(id)` before ingesting a person's
 * first message and the person the store creates for it gets `id`. Unpinned creations fall back to
 * `fallback` (the store default when omitted).
 */
export function pinnedPersonIds(fallback?: () => string): {
  generateId: () => string;
  pin(id: string | null): void;
} {
  let pinned: string | null = null;
  let n = 0;
  return {
    generateId: () => {
      if (pinned) {
        const id = pinned;
        pinned = null;
        return id;
      }
      return fallback ? fallback() : `prs_x${(n++).toString(36)}`;
    },
    pin: (id) => void (pinned = id),
  };
}

/** What {@link seedDemo} created. */
export interface SeededDemo {
  people: DemoPerson[];
  /** Write keys by project (the revoked one excluded). */
  keys: Record<string, string[]>;
  /** Events accepted. */
  accepted: number;
}

/**
 * Seed the demo into `events` (stored projects `default` + `marketing`, keys, then every person's
 * messages through `ingest`). With `pin` (from {@link pinnedPersonIds}), person ids are pinned.
 */
export async function seedDemo(
  events: AnyEvents,
  options: { now?: number; pin?: (id: string | null) => void } = {},
): Promise<SeededDemo> {
  const now = options.now ?? Date.now();
  const actor = { id: "seed-demo", type: "system" as const };
  await events.projects.update("default", { name: "Acme App", ipMode: "hash" }, { actor });
  if (!(await events.projects.get("marketing"))) {
    await events.projects.create(
      { id: "marketing", name: "Marketing site", ipMode: "drop" },
      { actor },
    );
  }
  const web = await events.keys.create("default", { label: "Web app" }, { actor });
  const api = await events.keys.create("default", { label: "Backend" }, { actor });
  const old = await events.keys.create("default", { label: "Old mobile" }, { actor });
  await events.keys.revoke(old.key, { actor });
  const site = await events.keys.create("marketing", { label: "Website" }, { actor });

  const people = demoPeople(now);
  let accepted = 0;
  for (const person of people) {
    options.pin?.(person.personId);
    for (let i = 0; i < person.messages.length; i += 200) {
      const result = await events.ingest(person.messages.slice(i, i + 200), {
        project: "default",
        writeKey: web.key,
      });
      accepted += result.accepted;
      if (result.rejected.length) {
        throw new Error(`seed-demo: rejected ${JSON.stringify(result.rejected[0])}`);
      }
    }
    options.pin?.(null);
  }
  // The A/B test (the Experiments view): known people only, so no person is created.
  const experiment = await events.ingest(demoExperimentMessages(people, now), {
    project: "default",
    writeKey: web.key,
  });
  accepted += experiment.accepted;
  if (experiment.rejected.length) {
    throw new Error(`seed-demo: rejected ${JSON.stringify(experiment.rejected[0])}`);
  }
  return { people, keys: { default: [web.key, api.key], marketing: [site.key] }, accepted };
}

/** One "live" event for the e2e server's live views: an identified person's page view or action. */
export function liveMessage(person: DemoPerson, tick: number): Message {
  const names = ["$page", "Report Viewed", "$page", "Project Created", "$page", "Invite Sent"];
  const event = names[tick % names.length]!;
  return {
    type: event === "$page" ? "page" : "track",
    messageId: `live_${person.index}_${tick}_${Date.now()}`,
    userId: person.userId,
    anonymousId: person.anonymousId,
    ...(event === "$page"
      ? { name: "Dashboard", properties: { name: "Dashboard", path: "/dashboard" } }
      : { event, properties: { source: "live" } }),
    context: { ip: "203.0.113.1", library: { name: "analytics.js" } },
  };
}

if (import.meta.main) {
  const { openStore, resolveStoreSpec } = await import("../src/cli.ts");
  const { createEvents } = await import("../src/engine.ts");
  const flag = process.argv.indexOf("--store");
  const opened = await openStore(
    resolveStoreSpec(flag > 0 ? process.argv[flag + 1] : undefined, process.env as never),
  );
  await opened.store.migrate();
  const storage = opened.store.kv?.();
  const events = createEvents({
    store: opened.store,
    ...(storage ? { storage } : {}),
    geo: demoGeo,
  });
  const seeded = await seedDemo(events);
  console.log(
    `seeded ${seeded.accepted} events, ${seeded.people.length} people into ${opened.description}`,
  );
  console.log(`write keys: ${JSON.stringify(seeded.keys)}`);
  await events.close();
  await opened.close();
}

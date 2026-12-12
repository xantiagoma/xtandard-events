/**
 * Test helper for the multi-writer suites (ADR 0015): N real processes (Bun subprocesses running
 * `test/fixtures/multiwriter-worker.ts`) ingest into one project of one database at the same
 * time, each through its own engine and connections, with interleaved identify / alias / track
 * and `persons.delete`. Then the parent checks the identity invariants through the store API.
 *
 * Two scenarios:
 * - `determined`: users `u<k>` and their anonymous ids `a<k>_<j>`, every message once, shuffled
 *   over the writers. Whatever the interleaving, the sequential outcome is one identified person
 *   per user holding exactly `u<k>` and its `a<k>_*`.
 * - `chaos`: a small id pool, random tracks / identifies / aliases / erases. Only the invariants
 *   are checked (no dangling identity, no empty person, no orphan event, rollups == recount).
 *
 * @module
 */

import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { EventStore } from "../src/store/contract.ts";

/** Stores the harness can open. */
export type StoreKind = "postgres" | "timescale" | "mysql" | "mariadb" | "sqlite" | "mongodb";

/** One writer's job. */
export interface WriterSpec {
  kind: StoreKind;
  /** Connection URL, or the SQLite file. */
  url: string;
  project: string;
  scenario: "determined" | "chaos";
  writer: number;
  writers: number;
  seed: number;
  /** Override `identityLocks: false` (shows what the locks prevent). */
  unlocked?: boolean;
}

const DAY = 86_400_000;
/** Event times: within the last few days (UTC midnight anchored), inside the checked range. */
export const BASE = Math.floor(Date.now() / DAY) * DAY - 3 * DAY;

/** A small deterministic PRNG (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle<T>(list: T[], random: () => number): T[] {
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [list[i], list[j]] = [list[j]!, list[i]!];
  }
  return list;
}

/** A writer step: an ingest batch, or an erase of whoever `distinctId` maps to. */
export type Step =
  | { kind: "ingest"; messages: Record<string, unknown>[] }
  | { kind: "erase"; distinctId: string };

const USERS = 5;
const ANON_PER_USER = 6;

/** Every distinct id the scenario uses. */
export function scenarioIds(scenario: WriterSpec["scenario"]): string[] {
  if (scenario === "determined") {
    const ids: string[] = [];
    for (let k = 0; k < USERS; k++) {
      ids.push(`u${k}`);
      for (let j = 0; j < ANON_PER_USER; j++) ids.push(`a${k}_${j}`);
    }
    return ids;
  }
  return [
    ...Array.from({ length: 12 }, (_, i) => `c${i}`),
    ...Array.from({ length: 6 }, (_, i) => `v${i}`),
  ];
}

/** The expected partition of the `determined` scenario: user → its distinct ids (sorted). */
export function determinedPartition(): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (let k = 0; k < USERS; k++) {
    out.set(
      `u${k}`,
      [`u${k}`, ...Array.from({ length: ANON_PER_USER }, (_, j) => `a${k}_${j}`)].sort(),
    );
  }
  return out;
}

/** The steps of one writer (deterministic in `seed`; message ids unique across writers). */
export function planSteps(
  spec: Pick<WriterSpec, "scenario" | "writer" | "writers" | "seed">,
): Step[] {
  const random = rng(spec.seed);
  const all: (Record<string, unknown> | { erase: string })[] = [];
  if (spec.scenario === "determined") {
    for (let k = 0; k < USERS; k++) {
      all.push({ type: "track", event: "Logged In", userId: `u${k}` });
      for (let j = 0; j < ANON_PER_USER; j++) {
        const a = `a${k}_${j}`;
        all.push({ type: "page", name: "Home", anonymousId: a });
        all.push({ type: "track", event: "Viewed", anonymousId: a });
        all.push({ type: "identify", userId: `u${k}`, anonymousId: a, traits: { plan: `p${k}` } });
      }
    }
  } else {
    const anon = scenarioIds("chaos").filter((d) => d.startsWith("c"));
    const users = scenarioIds("chaos").filter((d) => d.startsWith("v"));
    const pick = <T>(l: T[]) => l[Math.floor(random() * l.length)]!;
    for (let i = 0; i < 240; i++) {
      const r = random();
      if (r < 0.35) all.push({ type: "track", event: "Clicked", anonymousId: pick(anon) });
      else if (r < 0.5) all.push({ type: "track", event: "Bought", userId: pick(users) });
      else if (r < 0.75)
        all.push({ type: "identify", userId: pick(users), anonymousId: pick(anon) });
      else if (r < 0.85) {
        const [a, b] = [pick(users), pick(users)];
        if (a !== b) all.push({ type: "alias", previousId: a, userId: b });
      } else if (r < 0.9) {
        all.push({ type: "group", groupId: `g${Math.floor(random() * 3)}`, userId: pick(users) });
      } else all.push({ erase: pick([...anon, ...users]) });
    }
  }
  // Same shuffle in every writer (the seed is shared); writer w takes every w-th message.
  const order = shuffle(
    all.map((m, i) => ({ m, i })),
    random,
  );
  const mine = order.filter((_, idx) => idx % spec.writers === spec.writer);
  const steps: Step[] = [];
  let batch: Record<string, unknown>[] = [];
  const flush = () => {
    if (batch.length) steps.push({ kind: "ingest", messages: batch });
    batch = [];
  };
  for (const { m, i } of mine) {
    if ("erase" in m) {
      flush();
      steps.push({ kind: "erase", distinctId: String(m.erase) });
      continue;
    }
    batch.push({
      ...m,
      messageId: `mw-${spec.scenario}-${spec.seed}-${i}`,
      timestamp: new Date(BASE + i * 60_000).toISOString(),
    });
    if (batch.length >= 3) flush();
  }
  flush();
  return steps;
}

/** Open a store of `kind` on its own connections. */
export async function openStore(
  kind: StoreKind,
  url: string,
  extra: { unlocked?: boolean } = {},
): Promise<{ store: EventStore; close(): Promise<void> }> {
  const capabilities = extra.unlocked ? { identityLocks: false } : {};
  if (kind === "postgres" || kind === "timescale") {
    const pg = await import("pg");
    const { drizzle } = await import("drizzle-orm/node-postgres");
    const pool = new pg.default.Pool({ connectionString: url, max: 4 });
    const db = drizzle(pool);
    const store =
      kind === "postgres"
        ? (await import("../src/store/postgres.ts")).createPostgresEventStore({ db, capabilities })
        : (await import("../src/store/timescale.ts")).createTimescaleEventStore({
            db,
            capabilities,
          });
    return { store, close: () => pool.end() };
  }
  if (kind === "mysql" || kind === "mariadb") {
    const mysql = await import("mysql2/promise");
    const { drizzle } = await import("drizzle-orm/mysql2");
    const pool = mysql.createPool({ uri: url, allowPublicKeyRetrieval: true, connectionLimit: 4 });
    const { createMysqlEventStore } = await import("../src/store/mysql.ts");
    const store = createMysqlEventStore({ db: drizzle({ client: pool }), capabilities });
    return { store, close: () => pool.end() };
  }
  if (kind === "mongodb") {
    const { createMongoEventStore } = await import("../src/store/mongodb.ts");
    const u = new URL(url.replace(/^mongodb:/, "http:"));
    const store = createMongoEventStore({ url, dbName: u.pathname.slice(1) || "mw", capabilities });
    return { store, close: () => store.close() };
  }
  const { Database } = await import("bun:sqlite" as string);
  const { drizzle } = await import("drizzle-orm/bun-sqlite" as string);
  const sqlite = new Database(url, { create: true });
  sqlite.exec("PRAGMA journal_mode = WAL;");
  const { createSqliteEventStore } = await import("../src/store/sqlite.ts");
  const store = createSqliteEventStore({ db: drizzle(sqlite), capabilities });
  return { store, close: async () => sqlite.close() };
}

const WORKER = fileURLToPath(new URL("./fixtures/multiwriter-worker.ts", import.meta.url));

/** Run `writers` worker processes of `spec` at once; rejects with a worker's stderr on failure. */
export async function runWriters(
  spec: Omit<WriterSpec, "writer" | "writers">,
  writers: number,
): Promise<void> {
  const runs = Array.from({ length: writers }, (_, writer) => {
    const job: WriterSpec = { ...spec, writer, writers };
    return new Promise<void>((resolve, reject) => {
      const child = spawn("bun", [WORKER, JSON.stringify(job)], {
        stdio: ["ignore", "ignore", "pipe"],
      });
      let stderr = "";
      child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
      child.on("error", reject);
      child.on("exit", (code) =>
        code === 0 ? resolve() : reject(new Error(`writer ${writer} exited ${code}: ${stderr}`)),
      );
    });
  });
  await Promise.all(runs);
}

async function collect<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
}

/** What the invariant check found. */
export interface InvariantReport {
  /** Broken invariants, human readable (empty when all hold). */
  violations: string[];
  /** Each person's distinct ids (sorted), keyed by person id. */
  persons: Map<string, { distinctIds: string[]; identified: boolean }>;
}

/**
 * Check the multi-writer invariants of `project`: every distinct id maps to exactly one existing
 * person; no person without identities; no non-bot event whose distinct id maps to no person (an
 * erase racing an insert); daily rollups equal a recount of the events.
 */
export async function checkInvariants(
  store: EventStore,
  project: string,
  ids: readonly string[],
): Promise<InvariantReport> {
  const violations: string[] = [];
  const resolved = await store.resolve(project, ids);
  const persons = new Map<string, { distinctIds: string[]; identified: boolean }>();
  let cursor: string | undefined;
  do {
    const page = await store.listPersons({ project, limit: 200, ...(cursor ? { cursor } : {}) });
    for (const p of page.items) {
      persons.set(p.id, { distinctIds: [...p.distinctIds].sort(), identified: p.identified });
    }
    cursor = page.next ?? undefined;
  } while (cursor);

  for (const [d, p] of resolved) {
    if (!persons.has(p)) violations.push(`identity ${d} → missing person ${p}`);
  }
  const owner = new Map<string, string>();
  for (const [id, p] of persons) {
    if (p.distinctIds.length === 0) violations.push(`person ${id} has no identity`);
    for (const d of p.distinctIds) {
      if (owner.has(d)) violations.push(`distinct id ${d} in persons ${owner.get(d)} and ${id}`);
      owner.set(d, id);
      if (resolved.get(d) !== id) violations.push(`distinct id ${d} resolves elsewhere`);
    }
  }
  const events = await collect(store.exportEvents({ project }));
  for (const e of events) {
    if (!e.bot && !resolved.has(e.distinctId)) {
      violations.push(`event ${e.messageId} of ${e.distinctId}: no person (orphan)`);
    }
  }
  if (store.capabilities.rollups) {
    const range = { project, from: BASE - DAY, to: BASE + 4 * DAY, interval: "day" as const };
    const scan = [
      { field: "event", filter: { kind: "text" as const, operator: "isNotNull" as const } },
    ];
    const fast = await store.trends({ ...range, series: [{ event: "$any", math: "total" }] });
    const slow = await store.trends({
      ...range,
      series: [{ event: "$any", math: "total", where: scan }],
    });
    if (fast.fromRollups !== true) violations.push("trends did not answer from rollups");
    if (JSON.stringify(fast.lines[0]?.buckets) !== JSON.stringify(slow.lines[0]?.buckets)) {
      violations.push(
        `rollups ${JSON.stringify(fast.lines[0]?.buckets.map((b) => b.value))} != recount ${JSON.stringify(slow.lines[0]?.buckets.map((b) => b.value))}`,
      );
    }
  }
  return { violations, persons };
}

/** Violations of the `determined` scenario's sequential outcome (on top of the invariants). */
export function determinedViolations(report: InvariantReport): string[] {
  const out: string[] = [];
  const expected = determinedPartition();
  const actual = [...report.persons.values()];
  if (actual.length !== expected.size) {
    out.push(`expected ${expected.size} persons, found ${actual.length}`);
  }
  for (const [user, ids] of expected) {
    const p = actual.find((x) => x.distinctIds.includes(user));
    if (!p) out.push(`no person for ${user}`);
    else {
      if (JSON.stringify(p.distinctIds) !== JSON.stringify(ids)) {
        out.push(`${user}: ${JSON.stringify(p.distinctIds)} != ${JSON.stringify(ids)}`);
      }
      if (!p.identified) out.push(`${user}: not identified`);
    }
  }
  return out;
}

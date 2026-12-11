/**
 * Perf sanity: 50k events on bun:sqlite, a 3-step funnel, trends with a breakdown and a weekly
 * retention each well under 2 s. Skipped in CI (shared runners make timings noisy) and when
 * `SKIP_PERF` is set.
 */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { createSqliteEventStore } from "../src/entry-store-sqlite.ts";
import type { StoredEvent } from "../src/schema.ts";

const skip = Boolean(process.env.CI || process.env.SKIP_PERF);
const DAY = 86_400_000;
const T0 = Date.UTC(2026, 0, 5);
const NAMES = ["Viewed", "Signed Up", "Created Project", "Purchased"];

test.skipIf(skip)(
  "50k events: funnel, trends and retention under 2 s each",
  async () => {
    const store = createSqliteEventStore({ db: drizzle(new Database(":memory:")) });
    await store.migrate();
    let seed = 42;
    const rand = () => (seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31;
    const events: StoredEvent[] = [];
    for (let n = 0; n < 50_000; n++) {
      const user = Math.floor(rand() * 5000);
      const step = Math.min(3, Math.floor(-Math.log(1 - rand()) * 1.2));
      events.push({
        id: `e${String(n).padStart(6, "0")}`,
        project: "perf",
        messageId: `m${n}`,
        type: "track",
        event: NAMES[step]!,
        distinctId: `u${user}`,
        userId: `u${user}`,
        anonymousId: null,
        groupId: `g${user % 300}`,
        timestamp: T0 + Math.floor(rand() * 60 * DAY),
        receivedAt: T0 + n,
        sentAt: null,
        properties: { plan: user % 3 === 0 ? "pro" : "free", amount: step * 10 },
        traits: null,
        context: {},
        ip: null,
        country: user % 2 ? "US" : "DE",
        region: null,
        city: null,
        bot: false,
      });
    }
    for (let i = 0; i < events.length; i += 5000)
      await store.insertEvents(events.slice(i, i + 5000));
    for (let u = 0; u < 5000; u += 1) await store.ensurePerson("perf", `u${u}`, T0);

    const timed = async <T>(fn: () => Promise<T>): Promise<[T, number]> => {
      const start = performance.now();
      const r = await fn();
      return [r, performance.now() - start];
    };
    const range = { project: "perf", from: T0, to: T0 + 60 * DAY };
    const [funnel, fMs] = await timed(() =>
      store.funnel({
        ...range,
        steps: [{ event: "Viewed" }, { event: "Signed Up" }, { event: "Purchased" }],
        breakdown: { field: "properties.plan" },
      }),
    );
    const [trends, tMs] = await timed(() =>
      store.trends({
        ...range,
        interval: "day",
        series: [
          { event: "$any", math: "uniques" },
          { event: "Purchased", math: "sum", property: "properties.amount" },
        ],
        breakdown: { field: "country" },
      }),
    );
    const [retention, rMs] = await timed(() =>
      store.retention({ ...range, interval: "week", startEvent: "Signed Up", periods: 8 }),
    );
    console.log(
      `funnel ${fMs.toFixed(0)} ms, trends ${tMs.toFixed(0)} ms, retention ${rMs.toFixed(0)} ms`,
    );
    expect(funnel.overall.steps[0]!.count).toBeGreaterThan(0);
    expect(trends.lines.length).toBe(4);
    expect(retention.cohorts.length).toBeGreaterThan(0);
    expect(fMs).toBeLessThan(2000);
    expect(tMs).toBeLessThan(2000);
    expect(rMs).toBeLessThan(2000);
  },
  120_000,
);

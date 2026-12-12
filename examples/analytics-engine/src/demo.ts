/**
 * Workers Analytics Engine × @xtandard/events — events as data points (`writeDataPoint` on the
 * dataset binding), read through the Analytics Engine SQL API, persons and identities in a
 * companion store. Analytics Engine only exists on Cloudflare, so the demo has two modes:
 *
 * - **Emulated** (CLICKHOUSE_URL set): the binding and the SQL API are faked on ClickHouse — a
 *   table shaped like a dataset, the store's SQL run as is — and the whole scenario runs:
 *     docker run -d --name clickhouse -p 8123:8123 -e CLICKHOUSE_PASSWORD=clickhouse \
 *       clickhouse/clickhouse-server:24
 *     CLICKHOUSE_URL=http://localhost:8123 CLICKHOUSE_PASSWORD=clickhouse bun run demo
 * - **Live, read-only** (CF_ACCOUNT_ID, CF_API_TOKEN and AE_DATASET set): reads the event names
 *   and a 30-day trend of an existing dataset written by your Worker (project AE_PROJECT,
 *   default "default").
 *
 * Without either, the demo says so and exits 0.
 */
import { createEvents } from "@xtandard/events";
import {
  createAnalyticsEngineEventStore,
  type AnalyticsEngineDataset,
} from "@xtandard/events/store/analytics-engine";
import { createMemoryEventStore } from "@xtandard/events/store/memory";
import { equal, info, runDemo, step } from "../../shared/demo-kit.ts";
import { EXPECTED, PROJECT, RANGE, WRITE_KEY } from "../../shared/data.ts";
import { ingestDataset } from "../../shared/reports.ts";

async function live(accountId: string, apiToken: string, datasetName: string) {
  const store = createAnalyticsEngineEventStore({
    datasetName,
    accountId,
    apiToken,
    companion: createMemoryEventStore(),
  });
  const project = process.env.AE_PROJECT ?? "default";
  step(`Event names in ${datasetName} (project ${project})`);
  const names = await store.eventNames(project);
  info("names", names.slice(0, 10));
  step("Daily events, last 30 days (each row weighted by _sample_interval)");
  const to = Date.now();
  const trends = await store.trends({
    project,
    from: to - 30 * 86_400_000,
    to,
    interval: "day",
    series: [{ event: "$any", math: "total" }],
  });
  info("total", trends.lines[0]!.total);
}

async function emulated(url: string) {
  const auth = {
    "X-ClickHouse-User": process.env.CLICKHOUSE_USER ?? "default",
    ...(process.env.CLICKHOUSE_PASSWORD
      ? { "X-ClickHouse-Key": process.env.CLICKHOUSE_PASSWORD }
      : {}),
  };
  const run = async (sql: string, body?: string) => {
    const u = new URL(url);
    if (body !== undefined) u.searchParams.set("query", sql);
    const response = await fetch(u, { method: "POST", headers: auth, body: body ?? sql });
    if (!response.ok) throw new Error(`ClickHouse ${response.status}: ${await response.text()}`);
    return response;
  };
  const table = `xe_demo_ae_${Date.now().toString(36)}`;
  const blobs = Array.from({ length: 20 }, (_, i) => `blob${i + 1} String`).join(", ");
  const doubles = Array.from({ length: 20 }, (_, i) => `double${i + 1} Float64`).join(", ");
  await run(
    `CREATE TABLE ${table} (index1 String, ${blobs}, ${doubles}, _sample_interval UInt32 DEFAULT 1) ENGINE = MergeTree ORDER BY (index1, double1)`,
  );

  // The binding: data points queue up, as Analytics Engine buffers them for a few seconds.
  const pending: string[] = [];
  const dataset: AnalyticsEngineDataset = {
    writeDataPoint(point) {
      const row: Record<string, unknown> = { index1: point?.indexes?.[0] };
      point?.blobs?.forEach((b, i) => (row[`blob${i + 1}`] = b));
      point?.doubles?.forEach((d, i) => (row[`double${i + 1}`] = d));
      pending.push(JSON.stringify(row));
    },
  };
  // The SQL API: the store's statement runs as is.
  const sqlApi = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (pending.length)
      await run(`INSERT INTO ${table} FORMAT JSONEachRow`, pending.splice(0).join("\n"));
    return fetch(new URL(url), { method: "POST", headers: auth, body: String(init?.body) });
  }) as typeof fetch;

  try {
    const store = createAnalyticsEngineEventStore({
      dataset,
      datasetName: table,
      accountId: "emulated",
      apiToken: "emulated",
      fetch: sqlApi,
      companion: createMemoryEventStore(),
    });
    info("capabilities", {
      sampled: store.capabilities.sampled,
      funnels: store.capabilities.funnels,
      retention: store.capabilities.retention,
      dedupe: store.capabilities.dedupe,
      deletes: store.capabilities.deletes,
    });
    const events = createEvents({ store, projects: [{ id: PROJECT, writeKeys: [WRITE_KEY] }] });
    await ingestDataset(events);

    step("Trends: sign-ups (in SQL) and revenue (JSON: rows read, the reference sums them)");
    const trends = await events.query.trends({
      project: PROJECT,
      ...RANGE,
      interval: "week",
      series: [
        { event: "Signed Up", math: "total" },
        { event: "Order Completed", math: "sum", property: "properties.total" },
        { event: "$any", math: "uniques" },
      ],
    });
    equal(trends.lines[0]!.total, EXPECTED.signUps, "sign-ups");
    equal(trends.lines[1]!.total, EXPECTED.revenue, "revenue");
    equal(trends.lines[2]!.total, 3, "active persons (Ana's anonymous id counts as Ana)");

    step("Funnels need every step of a person: not on a sampled store");
    const funnel = await events.query
      .funnel({
        project: PROJECT,
        ...RANGE,
        steps: [{ event: "Signed Up" }, { event: "Order Completed" }],
      })
      .catch((e: Error) => e.name);
    equal(funnel, "UnsupportedError", "funnel");

    step("Accounts and a person's timeline");
    const accounts = await events.groups.list({ project: PROJECT });
    equal(accounts.items.map((g) => g.id).sort(), EXPECTED.accounts, "accounts");
    const ana = await events.persons.byDistinctId(PROJECT, "ana");
    const timeline = await events.persons.timeline({ project: PROJECT, personId: ana!.id });
    equal(timeline.items.at(-1)?.distinctId, "anon-ana", "Ana's timeline starts anonymous");

    step("The same numbers in Analytics Engine SQL (one table, blobs and doubles)");
    const rows = await store.sql(
      `SELECT blob4 AS event, SUM(_sample_interval) AS n FROM ${table} WHERE index1 = '${PROJECT}' AND double4 = 0 AND blob4 = 'Signed Up' GROUP BY event`,
    );
    equal(Number(rows[0]?.n), EXPECTED.signUps, "sign-ups, by hand");
    await events.close();
  } finally {
    await run(`DROP TABLE IF EXISTS ${table}`);
  }
}

runDemo("Workers Analytics Engine × @xtandard/events", async () => {
  const { CF_ACCOUNT_ID, CF_API_TOKEN, AE_DATASET, CLICKHOUSE_URL } = process.env;
  if (CF_ACCOUNT_ID && CF_API_TOKEN && AE_DATASET)
    return live(CF_ACCOUNT_ID, CF_API_TOKEN, AE_DATASET);
  if (CLICKHOUSE_URL) return emulated(CLICKHOUSE_URL);
  info(
    "neither CLICKHOUSE_URL (emulated) nor CF_ACCOUNT_ID + CF_API_TOKEN + AE_DATASET (live) is set — skipping (see the README)",
  );
});

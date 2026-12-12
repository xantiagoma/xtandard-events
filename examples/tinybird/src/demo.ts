/**
 * Tinybird × @xtandard/events — events in a Tinybird data source (Events API writes, Query API
 * reads), persons and identities in a companion store (here: memory). Needs a workspace: set
 * TINYBIRD_URL (and TINYBIRD_TOKEN; on tinybird-local the demo fetches the workspace token);
 * without it the demo explains how to start one and exits 0.
 *
 *   docker run -d --name tinybird-local -p 7181:7181 tinybirdco/tinybird-local:latest
 *   TINYBIRD_URL=http://localhost:7181 bun run demo
 *
 * The demo writes to the data source `xtandard_events` (TINYBIRD_DATASOURCE to change it)
 * and deletes its project's events at the end. On tinybird-local it deploys the data source when
 * missing — a deployment replaces the workspace's project, so only point it at a throwaway
 * local container. On Tinybird Cloud, deploy `tinybirdDatasource()` yourself first.
 */
import { createEvents } from "@xtandard/events";
import { createMemoryEventStore } from "@xtandard/events/store/memory";
import {
  createTinybirdEventStore,
  DEFAULT_TINYBIRD_DATASOURCE,
  tinybirdDatasource,
} from "@xtandard/events/store/tinybird";
import { equal, info, runDemo, step } from "../../shared/demo-kit.ts";
import { PROJECT, WRITE_KEY } from "../../shared/data.ts";
import { checkReports, ingestDataset } from "../../shared/reports.ts";

const LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/?$/;

/** tinybird-local only: its workspace token, and a deployment of the data source file. */
async function prepareLocal(url: string, name: string): Promise<string> {
  const tokens = (await (await fetch(new URL("/tokens", url))).json()) as Record<string, string>;
  const token = tokens.workspace_admin_token!;
  const auth = { Authorization: `Bearer ${token}` };
  // The API answers 502 for a while after the container starts.
  for (let i = 0; ; i++) {
    const ping = await fetch(new URL("/v0/sql?q=SELECT%201%20FORMAT%20JSON", url), {
      headers: auth,
    });
    await ping.body?.cancel();
    if (ping.ok) break;
    if (i === 60) throw new Error(`tinybird-local is not ready (${ping.status})`);
    await new Promise((r) => setTimeout(r, 2000));
  }
  const exists = await fetch(new URL(`/v0/datasources/${name}`, url), { headers: auth });
  await exists.body?.cancel();
  if (exists.ok) return token;
  info("deploying the data source", name);
  const body = new FormData();
  body.append("data_project://", new Blob([tinybirdDatasource()]), `${name}.datasource`);
  const created = (await (
    await fetch(new URL("/v1/deploy", url), { method: "POST", headers: auth, body })
  ).json()) as { result?: string; deployment: { id: string; feedback?: { message: string }[] } };
  if (created.result === "failed") {
    throw new Error(
      `deploy failed: ${created.deployment.feedback?.map((f) => f.message).join("; ")}`,
    );
  }
  const id = created.deployment.id;
  for (let i = 0; i < 120; i++) {
    const got = (await (
      await fetch(new URL(`/v1/deployments/${id}`, url), { headers: auth })
    ).json()) as { deployment: { status: string } };
    if (got.deployment.status === "data_ready") break;
    if (got.deployment.status === "failed") throw new Error(`deployment ${id} failed`);
    await new Promise((r) => setTimeout(r, 500));
  }
  const live = await fetch(new URL(`/v1/deployments/${id}/set-live`, url), {
    method: "POST",
    headers: auth,
  });
  await live.body?.cancel();
  return token;
}

runDemo("Tinybird × @xtandard/events", async () => {
  const url = process.env.TINYBIRD_URL;
  if (!url) {
    info("TINYBIRD_URL is not set — skipping (see the README to start tinybird-local)");
    return;
  }
  const datasource = process.env.TINYBIRD_DATASOURCE ?? DEFAULT_TINYBIRD_DATASOURCE;
  const token =
    process.env.TINYBIRD_TOKEN ?? (LOCAL.test(url) ? await prepareLocal(url, datasource) : "");
  if (!token) throw new Error("TINYBIRD_TOKEN is required for a Tinybird Cloud workspace");

  const store = createTinybirdEventStore({
    token,
    host: url,
    datasource,
    companion: createMemoryEventStore(), // in production: Postgres, SQLite / D1…
  });

  step("Check the data source");
  await store.migrate(); // exists? (Classic workspaces: created)
  info("data source", store.datasource);
  info("identity", store.capabilities.identity);

  const events = createEvents({ store, projects: [{ id: PROJECT, writeKeys: [WRITE_KEY] }] });
  try {
    await ingestDataset(events);
    await checkReports(events);

    step("Plain SQL through the Query API: the same numbers, for a pipe or an agent");
    const rows = await store.client.sql(
      `SELECT if(JSONType(properties, 'plan') = 'String', JSONExtractString(properties, 'plan'), '(none)') AS plan, toInt32(count()) AS n
         FROM ${store.datasource}
        WHERE project = '${PROJECT}' AND event = 'Signed Up' AND bot = 0
        GROUP BY plan ORDER BY n DESC, plan`,
    );
    equal(
      rows,
      [
        { plan: "free", n: 2 },
        { plan: "pro", n: 1 },
      ],
      "sign-ups by plan",
    );

    step("GDPR erase (a Data Source delete job)");
    const ana = await events.persons.byDistinctId(PROJECT, "ana");
    const erased = await events.persons.delete(PROJECT, ana!.id);
    info("erased", erased);
    equal(
      await events.persons.byDistinctId(PROJECT, "anon-ana"),
      null,
      "Ana's anonymous id is gone",
    );
  } finally {
    await store.deleteProject(PROJECT); // the demo's events only
    await events.close();
  }
});

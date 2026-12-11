/**
 * The HTTP scenario every server example runs against its own handler: Segment ingest with a
 * write key, the query API as an operator, roles, and a viewer token scoped to one account.
 */
import { call, equal, ok, step, type FetchHandler } from "./demo-kit.ts";
import { ADMIN, BASE_PATH, VIEWER, basic } from "./app.ts";
import { EXPECTED, MESSAGES, PROJECT, RANGE, WRITE_KEY } from "./data.ts";

const api = (path: string) => `${BASE_PATH}/api/projects/${PROJECT}${path}`;

export async function runAdapterScenario(fetch: FetchHandler): Promise<void> {
  step("Health");
  equal((await call(fetch, "GET", `${BASE_PATH}/healthcheck`)).status, 200, "GET /healthcheck");

  step("Segment ingest: POST /v1/batch with the write key");
  const bad = await call(fetch, "POST", `${BASE_PATH}/v1/batch`, {
    body: { batch: MESSAGES },
    headers: basic("wk_wrong"),
  });
  equal(bad.status, 401, "an unknown write key → 401");
  const sent = await call<{ success: boolean }>(fetch, "POST", `${BASE_PATH}/v1/batch`, {
    body: { batch: MESSAGES },
    headers: basic(WRITE_KEY),
  });
  equal([sent.status, sent.body.success], [200, true], "batch accepted");
  const settings = await call<{ integrations: Record<string, { apiHost: string }> }>(
    fetch,
    "GET",
    `${BASE_PATH}/v1/projects/${WRITE_KEY}/settings`,
  );
  ok(
    settings.body.integrations["Segment.io"]!.apiHost.endsWith(`${BASE_PATH}/v1`),
    "analytics.js settings point back at this mount",
  );

  step("Query API as an operator");
  equal((await call(fetch, "POST", api("/funnel"), { body: {} })).status, 401, "no login → 401");
  const funnel = await call<{ overall: { steps: { count: number }[] } }>(
    fetch,
    "POST",
    api("/funnel"),
    {
      body: { ...RANGE, steps: [{ event: "Signed Up" }, { event: "Order Completed" }] },
      headers: basic(ADMIN.username, ADMIN.password),
    },
  );
  equal(
    funnel.body.overall.steps.map((s) => s.count),
    EXPECTED.funnel,
    "funnel Signed Up → Order Completed",
  );
  const viewerDelete = await call(fetch, "DELETE", api("/persons/whoever"), {
    headers: basic(VIEWER.username, VIEWER.password),
  });
  equal(viewerDelete.status, 403, "a viewer can't erase people → 403");

  step("A widget token for the Acme account");
  const minted = await call<{ token: string }>(fetch, "POST", api("/viewer-tokens"), {
    body: { group: "acme", expiresIn: "1h" },
    headers: basic(ADMIN.username, ADMIN.password),
  });
  equal(minted.status, 201, "admin mints a viewer token");
  const bearer = { authorization: `Bearer ${minted.body.token}` };
  const trends = await call<{ lines: { total: number }[] }>(fetch, "POST", api("/trends"), {
    body: { ...RANGE, interval: "week", series: [{ event: "Signed Up", math: "total" }] },
    headers: bearer,
  });
  equal(trends.body.lines[0]!.total, 2, "the token sees Acme's sign-ups only (Ana, Ben)");
  equal(
    (await call(fetch, "GET", `${BASE_PATH}/api/projects/other/events`, { headers: bearer }))
      .status,
    403,
    "…and no other project",
  );
}

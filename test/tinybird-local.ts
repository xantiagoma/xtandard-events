/**
 * Test helpers for `tinybird-local` (`tinybirdco/tinybird-local`, port 7181): its workspace
 * token, and a data source created through a deployment (Tinybird Forward workspaces create
 * data sources only that way). A deployment replaces the workspace's whole project, so only run
 * this against a throwaway local container.
 *
 * @module
 */

const json = async (response: Response, what: string): Promise<Record<string, unknown>> => {
  const text = await response.text();
  if (!response.ok) throw new Error(`${what} failed (${response.status}): ${text.slice(0, 500)}`);
  return JSON.parse(text) as Record<string, unknown>;
};

/** The workspace admin token tinybird-local hands out at `GET /tokens`. */
export async function tinybirdLocalToken(url: string): Promise<string> {
  const body = await json(await fetch(new URL("/tokens", url)), "tinybird-local /tokens");
  return String(body.workspace_admin_token);
}

/** Deploy `file` as data source `name` (and promote it) unless it already exists. */
export async function deployTinybirdDatasource(
  url: string,
  token: string,
  name: string,
  file: string,
): Promise<void> {
  const auth = { Authorization: `Bearer ${token}` };
  // The API answers 502 for a while after the container starts.
  for (let i = 0; ; i++) {
    const ping = await fetch(new URL("/v0/sql?q=SELECT%201%20FORMAT%20JSON", url), {
      headers: auth,
    });
    await ping.text();
    if (ping.ok) break;
    if (i === 60) throw new Error(`tinybird-local is not ready (${ping.status})`);
    await new Promise((r) => setTimeout(r, 2000));
  }
  const head = await fetch(new URL(`/v0/datasources/${name}`, url), { headers: auth });
  await head.text();
  if (head.ok) return;
  const body = new FormData();
  body.append("data_project://", new Blob([file]), `${name}.datasource`);
  const created = await json(
    await fetch(new URL("/v1/deploy", url), { method: "POST", headers: auth, body }),
    "tinybird deploy",
  );
  const deployment = created.deployment as { id: string; feedback?: { message: string }[] };
  if (created.result === "failed") {
    throw new Error(`deploy failed: ${deployment.feedback?.map((f) => f.message).join("; ")}`);
  }
  for (let i = 0; ; i++) {
    const got = await json(
      await fetch(new URL(`/v1/deployments/${deployment.id}`, url), { headers: auth }),
      "tinybird deployment",
    );
    const status = (got.deployment as { status: string }).status;
    if (status === "data_ready") break;
    if (status === "failed" || i > 120) throw new Error(`deployment ${deployment.id}: ${status}`);
    await new Promise((r) => setTimeout(r, 500));
  }
  await json(
    await fetch(new URL(`/v1/deployments/${deployment.id}/set-live`, url), {
      method: "POST",
      headers: auth,
    }),
    "tinybird set-live",
  );
}

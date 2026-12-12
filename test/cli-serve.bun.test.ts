/**
 * The CLI `serve` command end to end under Bun: SQLite event store (bun:sqlite), a static
 * `WRITE_KEY` project, basic auth from env, viewer tokens. Boots in-process with port 0
 * (`returnServer`), then probes ingest, the API and the config.
 *
 *   bun test test/cli-serve.bun.test.ts
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunningServer } from "@xtandard/kit/cli";
import { run } from "../src/cli.ts";

const dir = mkdtempSync(join(tmpdir(), "xtandard-events-serve-"));
let server: RunningServer;
let base: string;
let output = "";
const admin = { authorization: `Basic ${btoa("admin:secret")}` };
const writer = { authorization: `Basic ${btoa("wk_static:")}`, "content-type": "application/json" };

beforeAll(async () => {
  const code = await run(["serve", "--store", `sqlite:${join(dir, "events.db")}`], {
    env: {
      PORT: "0",
      BASE_PATH: "/events",
      TITLE: "Serve test",
      AUTH_MODE: "basic",
      AUTH_USERNAME: "admin",
      AUTH_PASSWORD: "secret",
      WRITE_KEY: "wk_static",
      PROJECT: "web",
      VIEWER_SECRET: "s3cret",
    },
    stdout: (t) => void (output += t),
    stderr: (t) => void (output += t),
    returnServer: true,
    onServe: (s) => (server = s),
  });
  expect(code).toBe(0);
  base = `http://localhost:${server.port}/events`;
});

afterAll(async () => {
  await server?.stop();
  rmSync(dir, { recursive: true, force: true });
});

test("banner names the stores and ingest routes", () => {
  expect(output).toContain("event store: sqlite:");
  expect(output).toContain("config storage: the event store's KV table");
  expect(output).toContain("viewer tokens: on");
});

test("healthcheck open; API behind basic auth", async () => {
  expect((await fetch(`${base}/healthcheck`)).status).toBe(200);
  expect((await fetch(`${base}/api/projects`)).status).toBe(401);
  const projects = (await (await fetch(`${base}/api/projects`, { headers: admin })).json()) as {
    projects: { id: string }[];
  };
  expect(projects.projects.map((p) => p.id)).toContain("web");
});

test("ingest with the static write key lands in the SQLite store", async () => {
  const r = await fetch(`${base}/v1/batch`, {
    method: "POST",
    headers: writer,
    body: JSON.stringify({
      batch: [
        { type: "identify", userId: "u1", anonymousId: "a1", traits: { email: "a@x.test" } },
        { type: "track", userId: "u1", event: "Signed Up" },
      ],
    }),
  });
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual({ success: true });
  const page = (await (
    await fetch(`${base}/api/projects/web/events`, { headers: admin })
  ).json()) as { items: { event: string; ip: string | null }[] };
  expect(page.items.map((e) => e.event).sort()).toEqual(["$identify", "Signed Up"]);
  // The kit's startServer passes the socket address (info.ip): hashed without TRUST_PROXY.
  for (const e of page.items) expect(e.ip).toMatch(/^[0-9a-f]{32}$/);
  const settings = (await (await fetch(`${base}/v1/projects/wk_static/settings`)).json()) as {
    integrations: Record<string, { apiHost: string }>;
  };
  expect(settings.integrations["Segment.io"]!.apiHost).toBe(`localhost:${server.port}/events/v1`);
});

test("viewer tokens: minted by the admin, scoped to the project", async () => {
  const minted = await fetch(`${base}/api/projects/web/viewer-tokens`, {
    method: "POST",
    headers: { ...admin, "content-type": "application/json" },
    body: "{}",
  });
  expect(minted.status).toBe(201);
  const { token } = (await minted.json()) as { token: string };
  const viewer = { authorization: `Bearer ${token}` };
  expect((await fetch(`${base}/api/projects/web/events`, { headers: viewer })).status).toBe(200);
  expect((await fetch(`${base}/api/projects`, { headers: viewer })).status).toBe(403);
  const config = (await (await fetch(`${base}/config`, { headers: viewer })).json()) as {
    title: string;
    viewer: { project: string };
  };
  expect(config).toMatchObject({ title: "Serve test", viewer: { project: "web" } });
});

test("the standalone app: SQLite under DATA_DIR by default, ingest + API", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "xtandard-events-standalone-"));
  const port = 4600 + Math.floor(Math.random() * 300);
  const env: Record<string, string> = { ...(process.env as Record<string, string>) };
  for (const k of ["EVENTS_STORE", "DATABASE_URL", "POSTGRES_URL", "STORAGE_DRIVER", "AUTH_MODE"]) {
    delete env[k];
  }
  const proc = Bun.spawn(["bun", "run", "apps/standalone/src/index.ts"], {
    cwd: process.cwd(),
    env: { ...env, PORT: String(port), DATA_DIR: dataDir, WRITE_KEY: "wk_box" },
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    const url = `http://localhost:${port}`;
    let up = false;
    for (let i = 0; i < 100 && !up; i++) {
      up = await fetch(`${url}/healthcheck`).then(
        (r) => r.ok,
        () => false,
      );
      if (!up) await Bun.sleep(100);
    }
    expect(up).toBe(true);
    const r = await fetch(`${url}/v1/t`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Basic ${btoa("wk_box:")}` },
      body: JSON.stringify({ userId: "u", event: "Boxed" }),
    });
    expect(r.status).toBe(200);
    const page = (await (await fetch(`${url}/api/projects/default/events`)).json()) as {
      items: { event: string }[];
    };
    expect(page.items.map((e) => e.event)).toEqual(["Boxed"]);
    expect(await Bun.file(join(dataDir, "events.db")).exists()).toBe(true);
  } finally {
    proc.kill();
    await proc.exited;
    rmSync(dataDir, { recursive: true, force: true });
  }
}, 20_000);

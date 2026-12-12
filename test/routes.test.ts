import { describe, expect, test } from "vitest";
import { basicAuth } from "../src/auth/basic.ts";
import { delegatedAuthorization } from "../src/authorization/delegated.ts";
import { noAuthorization } from "../src/authorization/none.ts";
import { rolesAuthorization } from "../src/authorization/roles.ts";
import { noAuth } from "../src/auth/none.ts";
import { delegatedAuth } from "../src/auth/delegated.ts";
import { defineCatalog } from "../src/catalog.ts";
import { ALL_ACTIONS } from "../src/authorization/contract.ts";
import { mapError } from "../src/server/routes.ts";
import type { PanelConfig } from "../src/server/routes.ts";
import type { Page } from "../src/store/contract.ts";
import type { Group, Person, Project, StoredEvent, WriteKey } from "../src/schema.ts";
import { DAY, NOW, body, req, seed, setup } from "./server-helpers.ts";

const range = { from: NOW - 2 * DAY, to: NOW + DAY };
const users = [
  { username: "admin", password: "a", roles: ["admin"] },
  { username: "viewer", password: "v", roles: ["viewer"] },
  { username: "analyst", password: "n", roles: ["analyst"] },
];
const as = (user: string, password: string) => ({
  authorization: `Basic ${btoa(`${user}:${password}`)}`,
});

async function seeded(options: Parameters<typeof setup>[0] = {}) {
  const s = setup(options);
  await seed(s.events);
  return s;
}

describe("query + admin API", () => {
  test("/config: anonymous allow-all bootstrap with projects and capabilities", async () => {
    const { handler } = await seeded({ title: "Acme", logoUrl: "/logo.svg", basePath: "/ev" });
    for (const path of ["/ev/config", "/ev/api/config"]) {
      const config = await body<PanelConfig>(await handler.fetch(req(path)));
      expect(config).toMatchObject({
        title: "Acme",
        logoUrl: "/logo.svg",
        basePath: "/ev",
        readonly: false,
        authenticated: true,
        principal: { id: "anonymous" },
        viewer: null,
        viewerTokens: false,
        projects: [
          { id: "app", name: "App" },
          { id: "other", name: "Other" },
          { id: "default", name: "Default" },
        ],
        capabilities: { funnels: true, maxFunnelSteps: 6 },
      });
      expect(config.allowed).toEqual([...ALL_ACTIONS]);
    }
  });

  test("reports: trends / funnel / retention through the engine", async () => {
    const { handler } = await seeded();
    const trends = await handler.fetch(
      req("/api/projects/app/trends", {
        json: {
          ...range,
          interval: "day",
          series: [{ event: "Signed Up", math: "uniques" }],
          project: "ignored",
        },
      }),
    );
    expect(trends.status).toBe(200);
    const t = await body<{ lines: { total: number }[] }>(trends);
    expect(t.lines[0]!.total).toBe(3);
    const funnel = await handler.fetch(
      req("/api/projects/app/funnel", {
        json: { ...range, steps: [{ event: "Signed Up" }, { event: "Purchased" }] },
      }),
    );
    const f = await body<{ overall: { steps: { count: number }[] } }>(funnel);
    expect(f.overall.steps.map((s) => s.count)).toEqual([3, 2]);
    const retention = await handler.fetch(
      req("/api/projects/app/retention", { json: { ...range, interval: "day", periods: 2 } }),
    );
    expect(retention.status).toBe(200);
    expect((await body<{ periods: number }>(retention)).periods).toBe(2);
  });

  test("report errors: 400 validation / limit, 404 project, 501 capability", async () => {
    const { handler } = await seeded();
    const bad = await handler.fetch(
      req("/api/projects/app/trends", { json: { ...range, interval: "hour", series: [] } }),
    );
    expect(bad.status).toBe(400);
    const limit = await handler.fetch(
      req("/api/projects/app/funnel", {
        json: { ...range, steps: Array.from({ length: 7 }, () => ({ event: "x" })) },
      }),
    );
    expect(limit.status).toBe(400);
    expect(await body(limit)).toMatchObject({ code: "REPORT_LIMIT" });
    const missing = await handler.fetch(
      req("/api/projects/nope/trends", {
        json: { ...range, interval: "day", series: [{ event: "x", math: "total" }] },
      }),
    );
    expect(missing.status).toBe(404);
    expect(await body(missing)).toMatchObject({ code: "UNKNOWN_PROJECT" });
    const invalidJson = await handler.fetch(
      req("/api/projects/app/trends", { method: "POST", body: "{" }),
    );
    expect(invalidJson.status).toBe(400);
    const noFunnels = setup({}, {}, { capabilities: { funnels: false } }).handler;
    const unsupported = await noFunnels.fetch(
      req("/api/projects/app/funnel", {
        json: { ...range, steps: [{ event: "a" }, { event: "b" }] },
      }),
    );
    expect(unsupported.status).toBe(501);
    expect(await body(unsupported)).toMatchObject({ code: "UNSUPPORTED" });
  });

  test("events: list, filters, keyset paging, live stream, bad where", async () => {
    const { handler, events } = await seeded();
    const first = await body<Page<StoredEvent>>(
      await handler.fetch(req("/api/projects/app/events?limit=5")),
    );
    expect(first.items).toHaveLength(5);
    expect(first.next).not.toBeNull();
    const second = await body<Page<StoredEvent>>(
      await handler.fetch(req(`/api/projects/app/events?limit=5&cursor=${first.next}`)),
    );
    expect(second.items[0]!.timestamp).toBeLessThanOrEqual(first.items[4]!.timestamp);
    const filtered = await body<Page<StoredEvent>>(
      await handler.fetch(
        req("/api/projects/app/events?event=Signed%20Up&event=Purchased&type=track"),
      ),
    );
    expect(new Set(filtered.items.map((e) => e.event))).toEqual(
      new Set(["Signed Up", "Purchased"]),
    );
    const where = encodeURIComponent(
      JSON.stringify([
        { field: "properties.amount", filter: { kind: "number", operator: "gt", value: 20 } },
      ]),
    );
    const big = await body<Page<StoredEvent>>(
      await handler.fetch(req(`/api/projects/app/events?where=${where}`)),
    );
    expect(big.items.map((e) => e.properties.amount)).toEqual([30]);
    const ranged = await body<Page<StoredEvent>>(
      await handler.fetch(
        req(
          `/api/projects/app/events?from=${NOW - DAY + 9 * 3_600_000}&to=${new Date(NOW).toISOString()}`,
        ),
      ),
    );
    expect(ranged.items).toHaveLength(3);
    const badWhere = await handler.fetch(req("/api/projects/app/events?where=nope"));
    expect(badWhere.status).toBe(400);
    const badLimit = await handler.fetch(req("/api/projects/app/events?limit=-1"));
    expect(badLimit.status).toBe(400);

    const start = await body<Page<StoredEvent>>(
      await handler.fetch(req("/api/projects/app/events?after=")),
    );
    expect(start.items).toEqual([]);
    await events.ingest([{ type: "track", userId: "u9", event: "Live" }], { project: "app" });
    const live = await body<Page<StoredEvent>>(
      await handler.fetch(req(`/api/projects/app/events?after=${start.next}`)),
    );
    expect(live.items.map((e) => e.event)).toEqual(["Live"]);
  });

  test("pickers: event names, property paths, catalog", async () => {
    const catalog = defineCatalog({ events: {}, unknown: "allow" });
    const s = setup({}, { catalog });
    await seed(s.events);
    const names = await body<{ events: { event: string; count: number }[] }>(
      await s.handler.fetch(req("/api/projects/app/event-names")),
    );
    expect(names.events.find((e) => e.event === "Signed Up")).toMatchObject({ count: 3 });
    const keys = await body<{ keys: string[] }>(
      await s.handler.fetch(req("/api/projects/app/property-keys?event=Purchased")),
    );
    expect(keys.keys).toEqual(["properties.amount"]);
    const cat = await body(await s.handler.fetch(req("/api/projects/app/catalog")));
    expect(cat).toEqual({ events: [], unknown: "allow", onViolation: "allow" });
    const none = await body(await setup().handler.fetch(req("/api/projects/app/catalog")));
    expect(none).toEqual({ events: [], unknown: "allow", onViolation: "allow" });
  });

  test("persons: list / search / by account, detail, timeline, export, delete", async () => {
    const { handler } = await seeded();
    const list = await body<Page<Person>>(await handler.fetch(req("/api/projects/app/persons")));
    expect(list.items).toHaveLength(4);
    const acme = await body<Page<Person>>(
      await handler.fetch(req("/api/projects/app/persons?groupId=acme&limit=10")),
    );
    expect(acme.items.flatMap((p) => p.distinctIds).sort()).toEqual(["a1", "u1", "u2"]);
    const search = await body<Page<Person>>(
      await handler.fetch(req("/api/projects/app/persons?search=globex")),
    );
    expect(search.items).toHaveLength(1);
    const ana = list.items.find((p) => p.distinctIds.includes("u1"))!;
    const detail = await body<Person>(
      await handler.fetch(req(`/api/projects/app/persons/${ana.id}`)),
    );
    expect(detail).toMatchObject({ traits: { name: "Ana" }, groups: ["acme"] });
    const timeline = await body<Page<StoredEvent>>(
      await handler.fetch(req(`/api/projects/app/persons/${ana.id}/events?limit=2`)),
    );
    expect(timeline.items.map((e) => e.event)).toEqual(["Purchased", "Signed Up"]);
    const exported = await handler.fetch(req(`/api/projects/app/persons/${ana.id}/export`));
    expect(exported.headers.get("content-disposition")).toContain("attachment");
    expect(await body(exported)).toMatchObject({
      person: { id: ana.id },
      groups: [{ id: "acme" }],
    });
    const del = await handler.fetch(
      req(`/api/projects/app/persons/${ana.id}`, { method: "DELETE" }),
    );
    expect(await body(del)).toEqual({ events: 4, identities: 2 });
    const gone = await handler.fetch(req(`/api/projects/app/persons/${ana.id}`));
    expect(gone.status).toBe(404);
    expect(await body(gone)).toMatchObject({ code: "NOT_FOUND" });
    const delAgain = await handler.fetch(
      req(`/api/projects/app/persons/${ana.id}`, { method: "DELETE" }),
    );
    expect(delAgain.status).toBe(404);
  });

  test("accounts: list, detail, events", async () => {
    const { handler } = await seeded();
    const list = await body<Page<Group>>(await handler.fetch(req("/api/projects/app/groups")));
    expect(list.items.map((g) => g.id).sort()).toEqual(["acme", "globex"]);
    const found = await body<Page<Group>>(
      await handler.fetch(req("/api/projects/app/groups?search=glo&limit=1")),
    );
    expect(found.items.map((g) => g.id)).toEqual(["globex"]);
    const acme = await body<Group>(await handler.fetch(req("/api/projects/app/groups/acme")));
    expect(acme).toMatchObject({ id: "acme", memberCount: 2, traits: { name: "Acme" } });
    const evts = await body<Page<StoredEvent>>(
      await handler.fetch(req("/api/projects/app/groups/acme/events")),
    );
    expect(evts.items.every((e) => e.groupId === "acme")).toBe(true);
    expect((await handler.fetch(req("/api/projects/app/groups/nope"))).status).toBe(404);
  });

  test("export: NDJSON stream of the range", async () => {
    const { handler } = await seeded();
    const r = await handler.fetch(
      req(`/api/projects/app/export?from=${NOW - DAY + 5 * 3_600_000}&to=${NOW}`),
    );
    expect(r.headers.get("content-type")).toContain("application/x-ndjson");
    expect(r.headers.get("content-disposition")).toContain("app-events.ndjson");
    const lines = (await r.text())
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as StoredEvent);
    expect(lines).toHaveLength(7);
    expect(lines[0]!.timestamp).toBeLessThan(lines[6]!.timestamp);
    expect((await handler.fetch(req("/api/projects/nope/export"))).status).toBe(404);
    expect((await handler.fetch(req("/api/projects/app/export?from=garbage"))).status).toBe(400);
    expect((await handler.fetch(req("/api/projects/app/export?format=csv"))).status).toBe(400);
    // The memory store has no Parquet: 501.
    expect((await handler.fetch(req("/api/projects/app/export?format=parquet"))).status).toBe(501);
  });

  test("projects + write keys CRUD", async () => {
    const { handler } = setup();
    const created = await handler.fetch(
      req("/api/projects", { json: { id: "web", name: "Web", ipMode: "drop" } }),
    );
    expect(created.status).toBe(201);
    expect(await body<Project>(created)).toMatchObject({ id: "web", ipMode: "drop" });
    const dup = await handler.fetch(req("/api/projects", { json: { id: "web" } }));
    expect(dup.status).toBe(400);
    const badId = await handler.fetch(req("/api/projects", { json: { id: "Bad Id" } }));
    expect(badId.status).toBe(400);
    const badMode = await handler.fetch(req("/api/projects", { json: { id: "x", ipMode: "?" } }));
    expect(badMode.status).toBe(400);
    const list = await body<{ projects: Project[] }>(await handler.fetch(req("/api/projects")));
    expect(list.projects.map((p) => p.id)).toContain("web");
    const patched = await handler.fetch(
      req("/api/projects/web", { method: "PATCH", json: { name: "Website" } }),
    );
    expect(await body(patched)).toMatchObject({ name: "Website" });
    const zoned = await handler.fetch(
      req("/api/projects/web", { method: "PATCH", json: { timezone: "Asia/Kolkata" } }),
    );
    expect(await body(zoned)).toMatchObject({ timezone: "Asia/Kolkata" });
    const badZone = await handler.fetch(
      req("/api/projects/web", { method: "PATCH", json: { timezone: "Mars/Olympus" } }),
    );
    expect(badZone.status).toBe(400);
    const zonedReport = await body<{ lines: { buckets: { at: string }[] }[] }>(
      await handler.fetch(
        req("/api/projects/web/trends", {
          json: {
            from: "2026-03-08T00:00:00+05:30",
            to: "2026-03-09T00:00:00+05:30",
            interval: "day",
            series: [{ event: "$any", math: "total" }],
          },
        }),
      ),
    );
    expect(zonedReport.lines[0]!.buckets[0]!.at).toBe("2026-03-08T00:00:00.000+05:30");
    expect(await body(await handler.fetch(req("/api/projects/web")))).toMatchObject({
      name: "Website",
    });
    expect((await handler.fetch(req("/api/projects/nope"))).status).toBe(404);
    const staticEdit = await handler.fetch(
      req("/api/projects/app", { method: "PATCH", json: { name: "x" } }),
    );
    expect(staticEdit.status).toBe(423);

    const key = await body<WriteKey>(
      await handler.fetch(req("/api/projects/web/keys", { json: { label: "web" } })),
    );
    expect(key.key).toMatch(/^wk_/);
    const noBody = await handler.fetch(req("/api/projects/web/keys", { method: "POST" }));
    expect(noBody.status).toBe(201);
    const keys = await body<{ keys: WriteKey[] }>(
      await handler.fetch(req("/api/projects/web/keys")),
    );
    expect(keys.keys).toHaveLength(2);
    expect((await handler.fetch(req("/api/projects/nope/keys"))).status).toBe(404);
    const wrongProject = await handler.fetch(
      req(`/api/projects/other/keys/${key.key}`, { method: "DELETE" }),
    );
    expect(wrongProject.status).toBe(404);
    const revoked = await body<WriteKey>(
      await handler.fetch(req(`/api/projects/web/keys/${key.key}`, { method: "DELETE" })),
    );
    expect(revoked.revokedAt).not.toBeNull();
    const del = await handler.fetch(req("/api/projects/web", { method: "DELETE" }));
    expect(del.status).toBe(204);
    expect((await handler.fetch(req("/api/projects/web"))).status).toBe(404);
  });

  test("readonly panel: mutations 423, reads fine, config hides writes", async () => {
    const { handler } = await seeded({ readonly: true });
    const config = await body<PanelConfig>(await handler.fetch(req("/config")));
    expect(config.readonly).toBe(true);
    expect(config.allowed).not.toContain("projects:write");
    expect(config.allowed).toContain("persons:export");
    const create = await handler.fetch(req("/api/projects", { json: { id: "x" } }));
    expect(create.status).toBe(423);
    expect(await body(create)).toMatchObject({ code: "READONLY" });
    const read = await handler.fetch(req("/api/projects/app/events"));
    expect(read.status).toBe(200);
  });

  test("auth: basic + roles (viewer reads, analyst exports, admin writes); 401 challenge", async () => {
    const { handler } = await seeded({
      auth: basicAuth({ users }),
      authorization: rolesAuthorization(),
    });
    const anon = await handler.fetch(req("/api/projects/app/events"));
    expect(anon.status).toBe(401);
    expect(anon.headers.get("www-authenticate")).toContain('realm="xtandard-events"');
    const anonConfig = await body<PanelConfig>(await handler.fetch(req("/config")));
    expect(anonConfig).toMatchObject({
      authenticated: false,
      principal: null,
      allowed: [],
      projects: [],
    });

    const viewer = as("viewer", "v");
    expect((await handler.fetch(req("/api/projects/app/events", { headers: viewer }))).status).toBe(
      200,
    );
    const forbidden = await handler.fetch(req("/api/projects/app/export", { headers: viewer }));
    expect(forbidden.status).toBe(403);
    expect(await body(forbidden)).toMatchObject({ action: "export:run" });
    const viewerConfig = await body<PanelConfig>(
      await handler.fetch(req("/config", { headers: viewer })),
    );
    expect(viewerConfig.allowed).toEqual([
      "events:read",
      "persons:read",
      "projects:read",
      "keys:read",
    ]);
    expect(viewerConfig.principal).toMatchObject({ id: "viewer", roles: ["viewer"] });

    const analyst = as("analyst", "n");
    expect(
      (await handler.fetch(req("/api/projects/app/export", { headers: analyst }))).status,
    ).toBe(200);
    expect(
      (await handler.fetch(req("/api/projects", { json: { id: "x" }, headers: analyst }))).status,
    ).toBe(403);
    const admin = as("admin", "a");
    expect(
      (await handler.fetch(req("/api/projects", { json: { id: "x" }, headers: admin }))).status,
    ).toBe(201);
  });

  test("DELETE a project needs projects:delete, not projects:write", async () => {
    const users = [
      { username: "editor", password: "e", roles: ["editor"] },
      { username: "admin", password: "a", roles: ["admin"] },
    ];
    const { handler, events } = setup({
      auth: basicAuth({ users }),
      authorization: rolesAuthorization({
        policy: { admin: "*", editor: ["projects:read", "projects:write"] },
      }),
    });
    await events.projects.create({ id: "doomed" });
    const as = (u: string, p: string) => ({ authorization: `Basic ${btoa(`${u}:${p}`)}` });
    const renamed = await handler.fetch(
      req("/api/projects/doomed", {
        method: "PATCH",
        headers: as("editor", "e"),
        json: { name: "Doomed" },
      }),
    );
    expect(renamed.status).toBe(200);
    const denied = await handler.fetch(
      req("/api/projects/doomed", { method: "DELETE", headers: as("editor", "e") }),
    );
    expect(denied.status).toBe(403);
    const editorConfig = await body<PanelConfig>(
      await handler.fetch(req("/config", { headers: as("editor", "e") })),
    );
    expect(editorConfig.allowed).toContain("projects:write");
    expect(editorConfig.allowed).not.toContain("projects:delete");
    const deleted = await handler.fetch(
      req("/api/projects/doomed", { method: "DELETE", headers: as("admin", "a") }),
    );
    expect(deleted.status).toBe(204);
  });

  test("delegated auth + authorization see { type, project, id }", async () => {
    const seen: unknown[] = [];
    const { handler } = await seeded({
      auth: delegatedAuth({ authenticate: () => ({ id: "team-app" }) }),
      authorization: delegatedAuthorization({
        authorize: ({ action, resource }) => {
          seen.push({ action, resource });
          return resource.project === "app";
        },
      }),
    });
    const ok = await handler.fetch(req("/api/projects/app/persons/p1"));
    expect(ok.status).toBe(404); // allowed, then not found
    expect(seen).toContainEqual({
      action: "persons:read",
      resource: { type: "person", project: "app", id: "p1" },
    });
    expect((await handler.fetch(req("/api/projects/other/events"))).status).toBe(403);
    const config = await body<PanelConfig>(await handler.fetch(req("/config")));
    expect(config.projects.map((p) => p.id)).toEqual(["app"]);
  });

  test("none providers; OpenAPI served; unknown API path 404; method 405; errors map by name", async () => {
    const { handler } = setup({ auth: noAuth(), authorization: noAuthorization() });
    const doc = await body<{ paths: Record<string, unknown> }>(
      await handler.fetch(req("/api/openapi.json")),
    );
    expect(doc.paths["/api/projects/{project}/trends"]).toBeDefined();
    expect((await handler.fetch(req("/api/nope"))).status).toBe(404);
    const wrong = await handler.fetch(req("/api/projects/app/trends"));
    expect(wrong.status).toBe(405);
    expect((await handler.fetch(req("/healthcheck"))).status).toBe(200);
    const mapped = mapError(Object.assign(new Error("x"), { name: "UnsupportedError" }));
    expect(mapped.status).toBe(501);
    expect(() => setup({ viewer: { secret: "" } })).toThrow(/viewer.secret/);
  });

  test("createFetchHandler builds the engine from options (store) or throws", async () => {
    const { createFetchHandler } = await import("../src/server/create-fetch-handler.ts");
    const { createMemoryEventStore } = await import("../src/store/memory.ts");
    const built = createFetchHandler({
      store: createMemoryEventStore(),
      projects: [{ id: "x", writeKeys: ["wk_x"] }],
      readonly: true,
      uiDir: "/no/such/ui",
    });
    // The panel's readonly is not passed to the engine: ingest still works.
    expect(built.events.readonly).toBe(false);
    const r = await built.fetch(
      req("/v1/t", {
        method: "POST",
        body: JSON.stringify({ writeKey: "wk_x", userId: "u", event: "e" }),
      }),
    );
    expect(r.status).toBe(200);
    expect(() => createFetchHandler({})).toThrow(/store/);
    built.close();
  });
});

import { afterEach, describe, expect, test, vi } from "vitest";
import { basicAuth } from "../src/auth/basic.ts";
import { rolesAuthorization } from "../src/authorization/roles.ts";
import type { PanelConfig } from "../src/server/routes.ts";
import { viewerAllows } from "../src/server/routes.ts";
import type { Page } from "../src/store/contract.ts";
import type { Group, Person, StoredEvent } from "../src/schema.ts";
import {
  createViewerToken,
  verifyViewerToken,
  VIEWER_TOKEN_PREFIX,
  type ViewerTokenClaims,
} from "../src/viewer.ts";
import { DAY, NOW, body, req, seed, setup } from "./server-helpers.ts";

const SECRET = "viewer-secret";
const range = { from: NOW - 2 * DAY, to: NOW + DAY };
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

async function panel(options: Parameters<typeof setup>[0] = {}) {
  const s = setup({ viewer: { secret: SECRET }, ...options });
  await seed(s.events);
  return s;
}

afterEach(() => vi.useRealTimers());

describe("viewer tokens", () => {
  test("mint + verify: evt_ prefix, claims, default 1 h, rotation, tampering", async () => {
    const token = await createViewerToken(SECRET, { project: "app", group: "acme" });
    expect(token.startsWith(VIEWER_TOKEN_PREFIX)).toBe(true);
    const claims = await verifyViewerToken(SECRET, token);
    expect(claims).toMatchObject({ project: "app", group: "acme" });
    expect(claims.exp - Date.now()).toBeGreaterThan(3_590_000);
    expect(claims.exp - Date.now()).toBeLessThanOrEqual(3_600_000);
    expect(await verifyViewerToken(["new", SECRET], token)).toMatchObject({ project: "app" });
    await expect(verifyViewerToken("other", token)).rejects.toMatchObject({
      name: "ViewerTokenError",
    });
    await expect(verifyViewerToken(SECRET, `${token}x`)).rejects.toThrow(/viewer token/);
    await expect(verifyViewerToken(SECRET, "lvt_abc.def")).rejects.toThrow(/evt_/);
  });

  test("mint validates: project required, only events:read / persons:read grantable", async () => {
    await expect(createViewerToken(SECRET, { project: "" })).rejects.toMatchObject({
      name: "ViewerTokenError",
    });
    await expect(
      createViewerToken(SECRET, { project: "app", allow: ["projects:write"] }),
    ).rejects.toThrow(/cannot grant projects:write/);
    await expect(createViewerToken("", { project: "app" })).rejects.toThrow(/secret/);
    const t = await createViewerToken(SECRET, { project: "app", allow: ["persons:read"] });
    expect((await verifyViewerToken(SECRET, t)).allow).toEqual(["persons:read"]);
  });

  test("expired tokens → 401", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const token = await createViewerToken(SECRET, { project: "app", expiresIn: "1m" });
    const { handler } = await panel();
    expect(
      (await handler.fetch(req("/api/projects/app/events", { headers: bearer(token) }))).status,
    ).toBe(200);
    vi.setSystemTime(NOW + 61_000);
    await expect(verifyViewerToken(SECRET, token)).rejects.toThrow(/expired/);
    const r = await handler.fetch(req("/api/projects/app/events", { headers: bearer(token) }));
    expect(r.status).toBe(401);
    expect(await body(r)).toMatchObject({ code: "VIEWER_TOKEN" });
  });

  test("project scope: only its project, only its actions, host provider bypassed", async () => {
    const { handler } = await panel({
      auth: basicAuth({ users: [] }),
      authorization: { authorize: async () => false },
    });
    const token = await createViewerToken(SECRET, { project: "app" });
    const h = bearer(token);
    const own = await handler.fetch(req("/api/projects/app/events", { headers: h }));
    expect(own.status).toBe(200);
    expect((await body<Page<StoredEvent>>(own)).items.length).toBeGreaterThan(5);
    expect((await handler.fetch(req("/api/projects/other/events", { headers: h }))).status).toBe(
      403,
    );
    expect((await handler.fetch(req("/api/projects/app/persons", { headers: h }))).status).toBe(
      403,
    );
    expect((await handler.fetch(req("/api/projects", { headers: h }))).status).toBe(403);
    expect((await handler.fetch(req("/api/projects/app/export", { headers: h }))).status).toBe(403);
    const config = await body<PanelConfig>(await handler.fetch(req("/config", { headers: h })));
    expect(config).toMatchObject({
      authenticated: true,
      principal: { id: "viewer:app", roles: ["viewer"] },
      allowed: ["events:read"],
      viewer: { project: "app" },
      projects: [{ id: "app", name: "App" }],
      viewerTokens: true,
    });
    const bad = await handler.fetch(req("/config", { headers: bearer("evt_nope.nope") }));
    expect(bad.status).toBe(401);
  });

  test("group scope: reports, events, persons, accounts force-scoped to the account", async () => {
    const { handler } = await panel();
    const token = await createViewerToken(SECRET, {
      project: "app",
      group: "acme",
      allow: ["events:read", "persons:read"],
    });
    const h = bearer(token);

    const evts = await body<Page<StoredEvent>>(
      await handler.fetch(req("/api/projects/app/events?limit=100", { headers: h })),
    );
    expect(evts.items.length).toBeGreaterThan(0);
    expect(evts.items.every((e) => e.groupId === "acme")).toBe(true);
    // Asking for another account (by param or filter) yields nothing of it.
    const other = await body<Page<StoredEvent>>(
      await handler.fetch(req("/api/projects/app/events?groupId=globex", { headers: h })),
    );
    expect(other.items).toEqual([]);

    const trends = await body<{ lines: { total: number }[] }>(
      await handler.fetch(
        req("/api/projects/app/trends", {
          headers: h,
          json: { ...range, interval: "day", series: [{ event: "Signed Up", math: "uniques" }] },
        }),
      ),
    );
    expect(trends.lines[0]!.total).toBe(2); // u1 + u2 (acme), not u3 (globex)
    const funnel = await body<{ overall: { steps: { count: number }[] } }>(
      await handler.fetch(
        req("/api/projects/app/funnel", {
          headers: h,
          json: {
            ...range,
            steps: [{ event: "Signed Up" }, { event: "Purchased" }],
            where: [],
          },
        }),
      ),
    );
    expect(funnel.overall.steps.map((s) => s.count)).toEqual([2, 1]);
    const retention = await body<{ cohorts: { size: number }[] }>(
      await handler.fetch(
        req("/api/projects/app/retention", {
          headers: h,
          json: { ...range, interval: "week", periods: 1 },
        }),
      ),
    );
    expect(retention.cohorts.reduce((n, c) => n + c.size, 0)).toBe(2);
    const badWhere = await handler.fetch(
      req("/api/projects/app/trends", {
        headers: h,
        json: { ...range, interval: "day", series: [{ event: "x", math: "total" }], where: {} },
      }),
    );
    expect(badWhere.status).toBe(400);

    const persons = await body<Page<Person>>(
      await handler.fetch(req("/api/projects/app/persons", { headers: h })),
    );
    expect(persons.items).toHaveLength(2);
    expect(
      (
        await body<Page<Person>>(
          await handler.fetch(req("/api/projects/app/persons?groupId=globex", { headers: h })),
        )
      ).items,
    ).toEqual([]);
    const all = await body<Page<Person>>(await handler.fetch(req("/api/projects/app/persons")));
    const cy = all.items.find((p) => p.distinctIds.includes("u3"))!;
    const ana = all.items.find((p) => p.distinctIds.includes("u1"))!;
    expect(
      (await handler.fetch(req(`/api/projects/app/persons/${cy.id}`, { headers: h }))).status,
    ).toBe(404);
    expect(
      (await handler.fetch(req(`/api/projects/app/persons/${cy.id}/events`, { headers: h })))
        .status,
    ).toBe(404);
    const anaEvents = await body<Page<StoredEvent>>(
      await handler.fetch(req(`/api/projects/app/persons/${ana.id}/events`, { headers: h })),
    );
    expect(anaEvents.items.every((e) => e.groupId === "acme")).toBe(true);

    const groups = await body<Page<Group>>(
      await handler.fetch(req("/api/projects/app/groups", { headers: h })),
    );
    expect(groups.items.map((g) => g.id)).toEqual(["acme"]);
    const miss = await body<Page<Group>>(
      await handler.fetch(req("/api/projects/app/groups?search=zzz", { headers: h })),
    );
    expect(miss.items).toEqual([]);
    expect(
      (await handler.fetch(req("/api/projects/app/groups/globex", { headers: h }))).status,
    ).toBe(404);
    const acmeEvents = await handler.fetch(
      req("/api/projects/app/groups/acme/events", { headers: h }),
    );
    expect(acmeEvents.status).toBe(200);

    const names = await body<{ events: { event: string; count: number }[] }>(
      await handler.fetch(req("/api/projects/app/event-names", { headers: h })),
    );
    expect(names.events.map((e) => e.event)).toContain("Signed Up");
    expect(names.events.every((e) => e.count === 0)).toBe(true);
    const config = await body<PanelConfig>(await handler.fetch(req("/config", { headers: h })));
    expect(config.viewer).toMatchObject({ project: "app", group: "acme" });
    expect(config.principal?.id).toBe("viewer:app:acme");
  });

  test("group scope: a person's other accounts and other accounts' property keys stay hidden", async () => {
    const { handler, events } = await panel();
    // Ana also belongs to globex; globex has a property name of its own.
    await events.ingest(
      [
        { type: "group", userId: "u1", groupId: "globex", timestamp: NOW - 1000 },
        {
          type: "track",
          userId: "u3",
          event: "Purchased",
          properties: { globexSecret: 1 },
          timestamp: NOW - 500,
        },
      ],
      { project: "app" },
    );
    const token = await createViewerToken(SECRET, {
      project: "app",
      group: "acme",
      allow: ["events:read", "persons:read"],
    });
    const h = bearer(token);
    const all = await body<Page<Person>>(await handler.fetch(req("/api/projects/app/persons")));
    const ana = all.items.find((p) => p.distinctIds.includes("u1"))!;
    expect([...ana.groups].sort()).toEqual(["acme", "globex"]);
    const seen = await body<Person>(
      await handler.fetch(req(`/api/projects/app/persons/${ana.id}`, { headers: h })),
    );
    expect(seen.groups).toEqual(["acme"]);

    const keys = async (headers?: Record<string, string>, event?: string) =>
      (
        await body<{ keys: string[] }>(
          await handler.fetch(
            req(
              `/api/projects/app/property-keys${event ? `?event=${event}` : ""}`,
              headers ? { headers } : {},
            ),
          ),
        )
      ).keys;
    expect(await keys()).toContain("properties.globexSecret");
    expect(await keys(h)).not.toContain("properties.globexSecret");
    expect(await keys(h)).toContain("properties.plan");
    expect(await keys(h, "Purchased")).toEqual(["properties.amount"]);
  });

  test("panel default allow; grants outside the grantable set are dropped at verify", async () => {
    const { handler } = await panel({
      viewer: { secret: SECRET, allow: ["events:read", "persons:read"] },
    });
    const t = await createViewerToken(SECRET, { project: "app" });
    expect(
      (await handler.fetch(req("/api/projects/app/persons", { headers: bearer(t) }))).status,
    ).toBe(200);
    const grant = {
      project: "app",
      group: null,
      allow: new Set(["events:read" as const]),
      expiresAt: 0,
    };
    expect(viewerAllows(grant, "events:read", { type: "events", project: "app" })).toBe(true);
    expect(viewerAllows(grant, "events:read", { type: "events" })).toBe(false);
    expect(viewerAllows(grant, "persons:read", { type: "person", project: "app" })).toBe(false);
  });

  test("POST viewer-tokens: expiresIn is capped by viewer.maxExpiresIn (default 30 days)", async () => {
    const mint = async (
      handler: { fetch: (r: Request) => Promise<Response> },
      expiresIn: unknown,
    ) => handler.fetch(req("/api/projects/app/viewer-tokens", { json: { expiresIn } }));
    const { handler } = await panel();
    expect((await mint(handler, "30d")).status).toBe(201);
    const tooLong = await mint(handler, "31d");
    expect(tooLong.status).toBe(400);
    expect(await body(tooLong)).toMatchObject({ code: "VALIDATION" });
    expect((await mint(handler, 31 * DAY)).status).toBe(400);

    const strict = await panel({ viewer: { secret: SECRET, maxExpiresIn: "1h" } });
    expect((await mint(strict.handler, "1h")).status).toBe(201);
    expect((await mint(strict.handler, "2h")).status).toBe(400);
    const loose = await panel({ viewer: { secret: SECRET, maxExpiresIn: 365 * DAY } });
    expect((await mint(loose.handler, "90d")).status).toBe(201);
  });

  test("POST viewer-tokens: mint, delegation, validation, 501 when disabled", async () => {
    const users = [
      { username: "admin", password: "a", roles: ["admin"] },
      { username: "analyst", password: "n", roles: ["analyst"] },
      { username: "viewer", password: "v", roles: ["viewer"] },
      { username: "minter", password: "m", roles: ["minter"] },
    ];
    const { handler } = await panel({
      auth: basicAuth({ users }),
      authorization: rolesAuthorization({
        policy: {
          admin: "*",
          analyst: ["events:read", "persons:read", "viewer-token:create"],
          viewer: ["events:read"],
          minter: ["viewer-token:create", "events:read"],
        },
      }),
    });
    const as = (u: string, p: string) => ({ authorization: `Basic ${btoa(`${u}:${p}`)}` });

    const minted = await handler.fetch(
      req("/api/projects/app/viewer-tokens", {
        headers: as("analyst", "n"),
        json: { group: "acme", allow: ["events:read", "persons:read"], expiresIn: "2h" },
      }),
    );
    expect(minted.status).toBe(201);
    const out = await body<{ token: string; expiresAt: string; allow: string[] }>(minted);
    expect(out).toMatchObject({
      project: "app",
      group: "acme",
      allow: ["events:read", "persons:read"],
    });
    const claims: ViewerTokenClaims = await verifyViewerToken(SECRET, out.token);
    expect(claims).toMatchObject({ project: "app", group: "acme" });
    expect(Date.parse(out.expiresAt) - Date.now()).toBeGreaterThan(7_100_000);

    // Default allow and expiry; ms expiresIn.
    const plain = await body<{ allow: string[] }>(
      await handler.fetch(
        req("/api/projects/app/viewer-tokens", { method: "POST", headers: as("admin", "a") }),
      ),
    );
    expect(plain.allow).toEqual(["events:read"]);
    expect(
      (
        await handler.fetch(
          req("/api/projects/app/viewer-tokens", {
            headers: as("admin", "a"),
            json: { expiresIn: 60_000 },
          }),
        )
      ).status,
    ).toBe(201);

    // A minter can't delegate what it doesn't hold.
    const delegated = await handler.fetch(
      req("/api/projects/app/viewer-tokens", {
        headers: as("minter", "m"),
        json: { allow: ["persons:read"] },
      }),
    );
    expect(delegated.status).toBe(403);
    expect(await body(delegated)).toMatchObject({ action: "persons:read" });
    // No viewer-token:create at all.
    expect(
      (
        await handler.fetch(
          req("/api/projects/app/viewer-tokens", { headers: as("viewer", "v"), json: {} }),
        )
      ).status,
    ).toBe(403);
    // Not grantable / bad duration / unknown project.
    const notGrantable = await handler.fetch(
      req("/api/projects/app/viewer-tokens", {
        headers: as("admin", "a"),
        json: { allow: ["export:run"] },
      }),
    );
    expect(notGrantable.status).toBe(400);
    const badDuration = await handler.fetch(
      req("/api/projects/app/viewer-tokens", {
        headers: as("admin", "a"),
        json: { expiresIn: "soon" },
      }),
    );
    expect(badDuration.status).toBe(400);
    expect(
      (
        await handler.fetch(
          req("/api/projects/nope/viewer-tokens", { headers: as("admin", "a"), json: {} }),
        )
      ).status,
    ).toBe(404);

    // Disabled → 501; a viewer token is then just an unknown bearer (host auth → 401).
    const off = setup();
    const r = await off.handler.fetch(req("/api/projects/app/viewer-tokens", { json: {} }));
    expect(r.status).toBe(501);
    // Readonly panels refuse minting (423).
    const ro = setup({ viewer: { secret: SECRET }, readonly: true });
    expect(
      (await ro.handler.fetch(req("/api/projects/app/viewer-tokens", { json: {} }))).status,
    ).toBe(423);
  });
});

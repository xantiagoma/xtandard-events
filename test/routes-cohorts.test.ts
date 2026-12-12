import { describe, expect, test } from "vitest";
import { basicAuth } from "../src/auth/basic.ts";
import { rolesAuthorization } from "../src/authorization/roles.ts";
import type { Cohort } from "../src/cohorts.ts";
import { buildOpenApiDocument } from "../src/server/openapi.ts";
import type { PathsResult } from "../src/store/contract.ts";
import { createViewerToken } from "../src/viewer.ts";
import { DAY, NOW, body, req, seed, setup } from "./server-helpers.ts";

const SECRET = "viewer-secret";
const users = [
  { username: "viewer", password: "v", roles: ["viewer"] },
  { username: "analyst", password: "n", roles: ["analyst"] },
];
const as = (user: string, password: string) => ({
  authorization: `Basic ${btoa(`${user}:${password}`)}`,
});

const buyers = { type: "did", event: "Purchased" };
const range = { from: NOW - 2 * DAY, to: NOW + 1 };

async function seeded(options: Parameters<typeof setup>[0] = {}) {
  const s = setup({ viewer: { secret: SECRET }, ...options });
  await seed(s.events);
  return s;
}

describe("cohort routes (ADR 0016)", () => {
  test("CRUD, members with size, preview; reports name a saved cohort", async () => {
    const { handler, events } = await seeded();
    const created = await handler.fetch(
      req("/api/projects/app/cohorts", { json: { name: "Buyers", filter: buyers } }),
    );
    expect(created.status).toBe(201);
    const cohort = await body<Cohort>(created);
    expect(cohort).toMatchObject({ project: "app", name: "Buyers", filter: buyers });

    const list = await body<{ cohorts: Cohort[] }>(
      await handler.fetch(req("/api/projects/app/cohorts")),
    );
    expect(list.cohorts.map((c) => c.id)).toEqual([cohort.id]);
    expect((await handler.fetch(req(`/api/projects/app/cohorts/${cohort.id}`))).status).toBe(200);
    expect((await handler.fetch(req("/api/projects/app/cohorts/coh_nope"))).status).toBe(404);

    const u1 = (await events.persons.byDistinctId("app", "u1"))!.id;
    const u3 = (await events.persons.byDistinctId("app", "u3"))!.id;
    const members = await body(
      await handler.fetch(req(`/api/projects/app/cohorts/${cohort.id}/members?limit=1`)),
    );
    const sorted = [u1, u3].sort();
    expect(members).toMatchObject({ items: [sorted[0]], size: 2 });
    expect(members.next).toEqual(expect.any(String));

    const preview = await body(
      await handler.fetch(
        req("/api/projects/app/cohorts/preview", {
          json: { filter: { type: "didNot", event: "Purchased" } },
        }),
      ),
    );
    expect(preview.size).toBe(2); // u2 and the anonymous visitor

    const trends = await body<{ lines: { total: number }[] }>(
      await handler.fetch(
        req("/api/projects/app/trends", {
          json: {
            ...range,
            interval: "day",
            series: [{ event: "Signed Up", math: "total" }],
            cohort: cohort.id,
          },
        }),
      ),
    );
    expect(trends.lines[0]!.total).toBe(2);

    const paths = await handler.fetch(
      req("/api/projects/app/paths", { json: { ...range, start: "Signed Up", steps: 2 } }),
    );
    expect(paths.status).toBe(200);
    expect((await body<PathsResult>(paths)).units).toBe(3);

    const patched = await handler.fetch(
      req(`/api/projects/app/cohorts/${cohort.id}`, { method: "PATCH", json: { name: "B" } }),
    );
    expect(await body(patched)).toMatchObject({ name: "B" });
    const bad = await handler.fetch(
      req("/api/projects/app/cohorts", { json: { name: "x", filter: { type: "nope" } } }),
    );
    expect(bad.status).toBe(400);
    expect(
      (await handler.fetch(req(`/api/projects/app/cohorts/${cohort.id}`, { method: "DELETE" })))
        .status,
    ).toBe(204);
    const gone = await handler.fetch(
      req("/api/projects/app/trends", {
        json: {
          ...range,
          interval: "day",
          series: [{ event: "Signed Up", math: "total" }],
          cohort: cohort.id,
        },
      }),
    );
    expect(gone.status).toBe(404);
  });

  test("roles: viewers read, analysts write; members need persons:read", async () => {
    const { handler, events } = await seeded({
      auth: basicAuth({ users }),
      authorization: rolesAuthorization(),
    });
    const viewer = as("viewer", "v");
    const analyst = as("analyst", "n");
    const denied = await handler.fetch(
      req("/api/projects/app/cohorts", { json: { name: "x", filter: buyers }, headers: viewer }),
    );
    expect(denied.status).toBe(403);
    expect(await body(denied)).toMatchObject({ action: "cohorts:write" });
    const ok = await handler.fetch(
      req("/api/projects/app/cohorts", { json: { name: "x", filter: buyers }, headers: analyst }),
    );
    expect(ok.status).toBe(201);
    const { id } = await body<Cohort>(ok);
    expect(
      (await handler.fetch(req(`/api/projects/app/cohorts/${id}/members`, { headers: viewer })))
        .status,
    ).toBe(200);
    expect(await events.cohorts.count("app", id)).toBe(2);
  });

  test("viewer tokens: an events:read token sees sizes only; a group token its account", async () => {
    const { handler, events } = await seeded();
    const c = await events.cohorts.create("app", { name: "Buyers", filter: buyers as never });
    const readOnly = await createViewerToken(SECRET, { project: "app", allow: ["events:read"] });
    const auth = (t: string) => ({ authorization: `Bearer ${t}` });
    expect(
      (
        await handler.fetch(
          req(`/api/projects/app/cohorts/${c.id}/members`, { headers: auth(readOnly) }),
        )
      ).status,
    ).toBe(403);
    const preview = await body(
      await handler.fetch(
        req("/api/projects/app/cohorts/preview", {
          json: { filter: buyers },
          headers: auth(readOnly),
        }),
      ),
    );
    expect(preview).toEqual({ items: [], next: null, size: 2 });
    expect(
      (
        await handler.fetch(
          req("/api/projects/app/cohorts", {
            json: { name: "x", filter: buyers },
            headers: auth(readOnly),
          }),
        )
      ).status,
    ).toBe(403);

    const globex = await createViewerToken(SECRET, {
      project: "app",
      group: "globex",
      allow: ["events:read", "persons:read"],
    });
    const u3 = (await events.persons.byDistinctId("app", "u3"))!.id;
    const members = await body(
      await handler.fetch(
        req(`/api/projects/app/cohorts/${c.id}/members`, { headers: auth(globex) }),
      ),
    );
    expect(members).toEqual({ items: [u3], next: null, size: 1 });
  });

  test("documented in OpenAPI", () => {
    const doc = buildOpenApiDocument() as {
      paths: Record<string, Record<string, { operationId: string }>>;
      components: { schemas: Record<string, unknown> };
    };
    expect(doc.paths["/api/projects/{project}/paths"]?.post?.operationId).toBe("paths");
    expect(doc.paths["/api/projects/{project}/cohorts"]?.post?.operationId).toBe("createCohort");
    expect(doc.paths["/api/projects/{project}/cohorts/{id}/members"]?.get?.operationId).toBe(
      "cohortMembers",
    );
    for (const s of ["PathsQuery", "PathsResult", "Cohort", "CohortFilter", "CohortMembers"]) {
      expect(doc.components.schemas[s]).toBeDefined();
    }
  });
});

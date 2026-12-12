import { describe, expect, test } from "vitest";
import type { ExperimentReport } from "../src/bridges/flags.ts";
import { buildOpenApiDocument } from "../src/server/openapi.ts";
import { createViewerToken } from "../src/viewer.ts";
import { DAY, NOW, body, req, setup } from "./server-helpers.ts";

const SECRET = "viewer-secret";

/** Exposures to `new-checkout` in two accounts, then conversions. */
async function seeded() {
  const s = setup({ viewer: { secret: SECRET } });
  const at = NOW - DAY;
  const expose = (userId: string, variant: string, groupId: string) =>
    s.events.track({
      project: "app",
      userId,
      event: "Experiment Viewed",
      properties: { flag: "new-checkout", variant },
      context: { groupId },
      timestamp: at,
    });
  const buy = (userId: string, groupId: string) =>
    s.events.track({
      project: "app",
      userId,
      event: "Order Completed",
      context: { groupId },
      timestamp: at + 60_000,
    });
  // acme: off 1/2, on 2/2. globex: off 0/2, on 1/2.
  await expose("a1", "off", "acme");
  await expose("a2", "off", "acme");
  await expose("a3", "on", "acme");
  await expose("a4", "on", "acme");
  await expose("g1", "off", "globex");
  await expose("g2", "off", "globex");
  await expose("g3", "on", "globex");
  await expose("g4", "on", "globex");
  for (const [u, g] of [
    ["a1", "acme"],
    ["a3", "acme"],
    ["a4", "acme"],
    ["g3", "globex"],
  ] as const) {
    await buy(u, g);
  }
  return s;
}

const query = { flag: "new-checkout", from: NOW - 2 * DAY, to: NOW };

describe("POST /api/projects/:project/experiments", () => {
  test("the report, through the engine", async () => {
    const { handler } = await seeded();
    const r = await handler.fetch(
      req("/api/projects/app/experiments", { json: { ...query, conversion: "Order Completed" } }),
    );
    expect(r.status).toBe(200);
    const report = await body<ExperimentReport>(r);
    expect(report.control).toBe("off");
    expect(report.variants.map((v) => [v.variant, v.exposed, v.converted])).toEqual([
      ["off", 4, 1],
      ["on", 4, 3],
    ]);
    expect(report.variants[1]!.comparison).toMatchObject({ absoluteLift: 0.5, relativeLift: 2 });
  });

  test("a funnel step as conversion; validation errors are 400", async () => {
    const { handler } = await seeded();
    const step = await handler.fetch(
      req("/api/projects/app/experiments", {
        json: {
          ...query,
          conversion: {
            event: "Order Completed",
            where: [{ field: "groupId", filter: { kind: "text", operator: "eq", value: "acme" } }],
          },
          control: "on",
        },
      }),
    );
    const report = await body<ExperimentReport>(step);
    expect(report.variants.map((v) => [v.variant, v.converted])).toEqual([
      ["off", 1],
      ["on", 2],
    ]);
    for (const json of [
      { ...query },
      { ...query, conversion: "" },
      { ...query, conversion: "x", alpha: 2 },
      { ...query, conversion: { event: "x", where: [{ field: "nope" }] } },
    ]) {
      const bad = await handler.fetch(req("/api/projects/app/experiments", { json }));
      expect(bad.status, JSON.stringify(json)).toBe(400);
    }
  });

  test("a group-scoped viewer reads its account's experiment only", async () => {
    const { handler } = await seeded();
    const token = await createViewerToken(SECRET, { project: "app", group: "globex" });
    const r = await handler.fetch(
      req("/api/projects/app/experiments", {
        json: { ...query, conversion: "Order Completed" },
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    const report = await body<ExperimentReport>(r);
    expect(report.variants.map((v) => [v.variant, v.exposed, v.converted])).toEqual([
      ["off", 2, 0],
      ["on", 2, 1],
    ]);
  });

  test("documented in OpenAPI", () => {
    const doc = buildOpenApiDocument() as {
      paths: Record<string, { post?: { operationId: string } }>;
      components: { schemas: Record<string, unknown> };
    };
    expect(doc.paths["/api/projects/{project}/experiments"]?.post?.operationId).toBe(
      "experimentReport",
    );
    expect(doc.components.schemas.ExperimentReport).toBeDefined();
    expect(doc.components.schemas.ExperimentQuery).toBeDefined();
  });
});

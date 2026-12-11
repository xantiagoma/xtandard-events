import * as v from "valibot";
import { describe, expect, test } from "vitest";
import { defineCatalog, type StandardSchemaV1 } from "../src/catalog.ts";

const catalog = defineCatalog({
  events: {
    "Signed Up": v.object({ plan: v.picklist(["free", "pro"]) }),
    "Order Completed": v.object({
      total: v.number(),
      items: v.array(v.object({ sku: v.string() })),
    }),
  },
  unknown: "reject",
  onViolation: "reject",
});

describe("defineCatalog", () => {
  test("defaults and names", () => {
    const c = defineCatalog({ events: { b: v.object({}), a: v.object({}) } });
    expect(c.unknown).toBe("allow");
    expect(c.onViolation).toBe("allow");
    expect(c.names).toEqual(["a", "b"]);
    expect(c.has("a")).toBe(true);
    expect(c.has("toString")).toBe(false);
    expect(catalog.unknown).toBe("reject");
  });

  test("check: ok / unknown / invalid with dotted paths", async () => {
    expect(await catalog.check("Signed Up", { plan: "pro" })).toEqual({ status: "ok" });
    expect(await catalog.check("Nope", {})).toEqual({ status: "unknown" });
    const bad = await catalog.check("Order Completed", { total: "x", items: [{ sku: 1 }] });
    expect(bad.status).toBe("invalid");
    expect(bad.status === "invalid" && bad.issues.map((i) => i.path)).toEqual([
      "total",
      "items.0.sku",
    ]);
  });

  test("any Standard Schema works, async and pathless issues too", async () => {
    const custom: StandardSchemaV1<{ n: number }> = {
      "~standard": {
        version: 1,
        vendor: "custom",
        validate: async (value) =>
          typeof (value as { n?: unknown }).n === "number"
            ? { value: value as { n: number } }
            : { issues: [{ message: "n must be a number" }] },
      },
    };
    const c = defineCatalog({ events: { E: custom } });
    expect(await c.check("E", { n: 1 })).toEqual({ status: "ok" });
    expect(await c.check("E", {})).toEqual({
      status: "invalid",
      issues: [{ message: "n must be a number" }],
    });
  });

  test("rejects malformed definitions", () => {
    expect(() => defineCatalog({ events: { E: {} as never } })).toThrow(/Standard Schema/);
    expect(() => defineCatalog({ events: null as never })).toThrow(/events/);
    expect(() => defineCatalog({ events: {}, unknown: "maybe" as never })).toThrow(/unknown/);
    expect(() => defineCatalog({ events: {}, onViolation: "x" as never })).toThrow(/onViolation/);
  });
});

import * as v from "valibot";
import { describe, expectTypeOf, test } from "vitest";
import {
  defineCatalog,
  type CatalogEventName,
  type CatalogProperties,
  type InferSchemaInput,
} from "../src/catalog.ts";
import {
  createEvents,
  type AfterEvent,
  type EventsHooks,
  type IngestResult,
} from "../src/index.ts";
import { createMemoryEventStore } from "../src/store/memory.ts";

const allow = defineCatalog({
  events: {
    "Signed Up": v.object({ plan: v.picklist(["free", "pro"]) }),
    "Order Completed": v.object({ total: v.number(), coupon: v.optional(v.string()) }),
    Pinged: v.object({ note: v.optional(v.string()) }),
  },
});

const reject = defineCatalog({
  events: { "Signed Up": v.object({ plan: v.picklist(["free", "pro"]) }) },
  unknown: "reject",
});

describe("catalog types", () => {
  test("event names and properties", () => {
    expectTypeOf<CatalogEventName<typeof reject>>().toEqualTypeOf<"Signed Up">();
    expectTypeOf<"Anything">().toMatchTypeOf<CatalogEventName<typeof allow>>();
    expectTypeOf<CatalogProperties<typeof allow, "Signed Up">>().toEqualTypeOf<{
      plan: "free" | "pro";
    }>();
    expectTypeOf<CatalogProperties<typeof allow, "Unknown">>().toEqualTypeOf<
      Record<string, unknown>
    >();
    expectTypeOf<CatalogEventName<undefined>>().toEqualTypeOf<string>();
    expectTypeOf<InferSchemaInput<(typeof allow)["events"]["Pinged"]>>().toEqualTypeOf<{
      note?: string | undefined;
    }>();
  });
});

describe("typed track()", () => {
  const store = createMemoryEventStore();

  test("with unknown: allow", () => {
    const events = createEvents({ store, catalog: allow });
    void events.track({ userId: "u", event: "Signed Up", properties: { plan: "pro" } });
    void events.track({ userId: "u", event: "Order Completed", properties: { total: 3 } });
    // All-optional schemas make `properties` optional.
    void events.track({ userId: "u", event: "Pinged" });
    // Untyped names are allowed, with any JSON properties.
    void events.track({ userId: "u", event: "Something Else", properties: { x: 1 } });
    // @ts-expect-error wrong property type for a typed event
    void events.track({ userId: "u", event: "Signed Up", properties: { plan: "gold" } });
    // @ts-expect-error properties are required when the schema needs them
    void events.track({ userId: "u", event: "Order Completed" });
  });

  test("with unknown: reject", () => {
    const events = createEvents({ store, catalog: reject });
    void events.track({ userId: "u", event: "Signed Up", properties: { plan: "free" } });
    // @ts-expect-error unknown names are a type error
    void events.track({ userId: "u", event: "Other", properties: {} });
  });

  test("without a catalog: any name, any properties", () => {
    const events = createEvents({ store });
    void events.track({ anonymousId: "a", event: "Anything", properties: { a: [1] } });
    void events.track({ anonymousId: "a", event: "No Props" });
    expectTypeOf(events.ingest).returns.resolves.toEqualTypeOf<IngestResult>();
    expectTypeOf(events.catalog).toEqualTypeOf<undefined>();
  });
});

describe("hooks", () => {
  test("after events narrow by type", () => {
    const hook: EventsHooks = {
      after(event) {
        if (event.type === "person.merge_refused") {
          expectTypeOf(event.reason).toEqualTypeOf<"identified" | "denied">();
        }
        if (event.type === "ingest") {
          expectTypeOf(event.duplicates).toEqualTypeOf<number>();
        }
      },
    };
    expectTypeOf(hook).toMatchTypeOf<EventsHooks>();
    expectTypeOf<
      Extract<AfterEvent, { type: "key.revoke" }>["key"]["key"]
    >().toEqualTypeOf<string>();
  });
});

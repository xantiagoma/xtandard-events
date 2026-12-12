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

describe("bridges accept the engine structurally", () => {
  test("flags tracker and experiment funnel take createEvents()", async () => {
    const { flagsExposureTracker, experimentFunnel } = await import("../src/bridges/flags.ts");
    const plain = createEvents({ store: createMemoryEventStore() });
    expectTypeOf(flagsExposureTracker(plain)).toBeFunction();
    expectTypeOf(
      experimentFunnel(plain, { flag: "f", conversionEvent: "Paid", from: 0, to: 1 }),
    ).resolves.toHaveProperty("variants");
    // A catalog that allows unknown events still accepts exposures.
    flagsExposureTracker(createEvents({ store: createMemoryEventStore(), catalog: allow }));
  });

  test("audit / webhooks hooks are EventsHooks", async () => {
    const { auditHooks } = await import("../src/bridges/audit.ts");
    const { webhooksHooks } = await import("../src/bridges/webhooks.ts");
    expectTypeOf(auditHooks({ record: () => {} })).toEqualTypeOf<EventsHooks>();
    expectTypeOf(
      webhooksHooks({ publish: async () => {} }, { application: "app" }),
    ).toEqualTypeOf<EventsHooks>();
    // @ts-expect-error — ingest is never audited
    auditHooks({ record: () => {} }, { events: ["ingest"] });
  });
});

// The audit bridge accepts a typed audit core (its `record` only takes catalog actions).
import { auditHooks as auditHooksForTypes } from "../src/bridges/audit.ts";
{
  type TypedInput = { action: "invoice.paid" | "events.person_deleted"; actor: { id: string } };
  const typedCore = { record: async (_input: TypedInput) => ({ id: "aud_1" }) };
  expectTypeOf(auditHooksForTypes(typedCore)).toHaveProperty("after");
}

// The bridge's catalog fits @xtandard/audit's shared bridge-catalog type, and a typed core built
// from a catalog that includes it is accepted by auditHooks (test-only dependency on audit 0.3).
import type { AuditActionSpecs, AuditCore } from "@xtandard/audit";
import { createRecorder, defineActions } from "@xtandard/audit";
import { EVENTS_AUDIT_ACTIONS } from "../src/bridges/audit.ts";
{
  const specs: AuditActionSpecs = EVENTS_AUDIT_ACTIONS;
  void specs;
  const actions = defineActions({
    "invoice.paid": { targets: ["invoice"] },
    ...EVENTS_AUDIT_ACTIONS,
  });
  const core = {} as AuditCore<typeof actions>;
  expectTypeOf(auditHooksForTypes(core)).toHaveProperty("after");
  // A buffered recorder: record() returns void synchronously; accepted with no cast.
  const recorder = createRecorder(core);
  expectTypeOf(auditHooksForTypes(recorder)).toHaveProperty("after");
  const untypedRecorder = createRecorder({} as AuditCore);
  expectTypeOf(auditHooksForTypes(untypedRecorder)).toHaveProperty("after");
}

// The links sink plugs into the real @xtandard/links core with no cast (test-only dependency).
import { createLinksCore } from "@xtandard/links";
import { linksAnalyticsSink } from "../src/bridges/links.ts";
{
  const engine = {} as Parameters<typeof linksAnalyticsSink>[0];
  const storage = {} as Parameters<typeof createLinksCore>[0]["storage"];
  const core = createLinksCore({ storage, analytics: linksAnalyticsSink(engine) });
  expectTypeOf(core).not.toBeNever();
}

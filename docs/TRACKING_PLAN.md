# Tracking plan

A tracking plan lists the events your product sends and the shape of their properties (ADR 0011).
`@xtandard/events/catalog` describes each event with any
[Standard Schema](https://standardschema.dev) — valibot, zod (≥ 3.24), arktype, effect… — so no
validator is bundled, and the module has no runtime dependency (browsers can import the same plan).

```ts
import * as v from "valibot";
import { defineCatalog } from "@xtandard/events/catalog";

export const catalog = defineCatalog({
  events: {
    "Signed Up": v.object({ plan: v.picklist(["free", "pro"]) }),
    "Order Completed": v.object({ total: v.number(), currency: v.string() }),
    "Docs Searched": v.object({ query: v.optional(v.string()) }),
  },
  unknown: "allow", // or "reject": names not listed above
  onViolation: "allow", // or "reject": properties that fail their schema
});
```

## Typed `track()`

```ts
import { createEvents } from "@xtandard/events";

const events = createEvents({ store, catalog });

await events.track({ userId, event: "Signed Up", properties: { plan: "pro" } }); // ✓
await events.track({ userId, event: "Docs Searched" }); // ✓ all-optional schema: properties optional
await events.track({ userId, event: "Signed Up", properties: { plan: "gold" } }); // ✗ type error
await events.track({ userId, event: "Anything Else", properties: { x: 1 } }); // ✓ under unknown: "allow"
```

The event name is a union of the declared names (plus any string under `unknown: "allow"`), and
`properties` is the schema's **input** type — required unless every field is optional. Without a
catalog, `track()` takes any name and any JSON properties.

## At ingest

Only `track` messages are checked (page / screen / identify / group / alias never are), from every
entry point — HTTP, importer and in-process calls:

| Case                         | `"allow"`                                              | `"reject"`                                        |
| ---------------------------- | ------------------------------------------------------ | ------------------------------------------------- |
| name not in the plan         | stored (`unknown: "allow"`)                            | rejected, code `unknown_event`                    |
| properties fail their schema | stored, issues in `context.violations` (`onViolation`) | rejected, code `catalog_violation`, with `issues` |

A rejection is listed in the ingest result's `rejected` (and the `ingest` hooks) — the rest of the
batch is stored. An in-process `track()` that is rejected throws `CatalogViolationError` (`event`,
`issues`). Issues are `{ message, path? }` with a dotted path into `properties` (`items.0.sku`).

The stored properties are the ones sent, not the schema's output: events are immutable records of
what arrived.

## API

- `defineCatalog({ events, unknown?, onViolation? })` → `Catalog` with `names`, `has(name)` and
  `check(name, properties)` → `{ status: "ok" | "unknown" } | { status: "invalid", issues }`.
- Types: `StandardSchemaV1`, `InferSchemaInput`, `CatalogEventName<C>`, `CatalogProperties<C, N>`.

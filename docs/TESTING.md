# Testing

## Testing your app

The memory store is the real thing — the reference every other store is checked against — so an
engine on it, with a fixed clock, is the test double:

```ts
import { createEvents } from "@xtandard/events";
import { createMemoryEventStore } from "@xtandard/events/store/memory";
import { expect, test } from "vitest";

test("a sign-up reaches the funnel", async () => {
  let now = Date.parse("2026-12-01T10:00:00Z");
  const events = createEvents({ store: createMemoryEventStore(), now: () => now });

  await events.track({ userId: "u1", event: "Signed Up" });
  now += 60_000;
  await events.track({ userId: "u1", event: "Order Completed" });

  const funnel = await events.query.funnel({
    project: "default",
    from: "2026-12-01",
    to: "2026-12-02",
    steps: [{ event: "Signed Up" }, { event: "Order Completed" }],
  });
  expect(funnel.overall.steps.map((s) => s.count)).toEqual([1, 1]);
});
```

- **No config storage needed**: without `storage`, projects and write keys live in memory (the
  engine warns once when one is written — pass `createMemoryStorage()` from
  `@xtandard/events/storage/memory` to silence it). The `default` project always exists.
- **Time.** `now` is the server clock: `receivedAt`, clock-skew correction and the "not in the
  future" clamp read it. Pass `timestamp` on a call to place an event in the past.
- **Assert on hooks.** A recording hook (`{ after: (e) => seen.push(e) }`) sees every ingest batch,
  merge and erase — the same events the bridges consume.
- **Batching off** (the default) means a call has been stored when it resolves, and throws on a
  rejected message: tests stay synchronous-looking.
- **HTTP.** `eventsPanel({ events }).fetch(new Request(…))` exercises ingest and the API without a
  server; the real Segment SDKs can point at an in-process `Bun.serve` on port 0.

## Testing a store

`@xtandard/events/testing` exports the event-store conformance suite with the kit's injected-test-API
pattern, so it runs under vitest, `bun:test` or jest:

```ts
import { describe, expect, test } from "vitest";
import { runEventStoreConformance } from "@xtandard/events/testing";
import { createMyEventStore } from "../src/my-store";

const store = createMyEventStore({ url: process.env.DATABASE_URL! });
await store.migrate();

runEventStoreConformance({ describe, test, expect }, async () => store, { name: "my store" });
```

It covers idempotent inserts, the identity primitives under concurrency, timelines and keyset
paging, the live stream, data-rights deletes (rollups included), exports, and every report against
`reportFixtures` — a fixed dataset whose expected results were **computed by hand**, never by the
reference. `loadReportFixtures(store, project)` loads the dataset for ad-hoc checks. How to write a
store: [Event stores](./STORE.md#writing-a-store).

## Testing this repository

```sh
bun run check       # lint + format check + typecheck (src, tests and the doc snippets)
bun run test        # vitest: unit, conformance, type tests (test/*.test-d.ts), React (happy-dom)
bun run test:bun    # bun:sqlite store and config driver, perf sanity (test/*.bun.test.ts)
bun run test:e2e    # playwright: the admin SPA, the embed and the widget
bun run typecheck:examples && bun run examples:demos  # the examples compile and run
bun run docs:build  # the docs site, with the broken-link check
```

- **Report fixtures** — `test/reports-reference.test.ts` checks the reference against the
  hand-computed fixtures; `test/store-memory.test.ts`, `test/store-postgres.test.ts` (PGlite
  in-process; live Postgres when `POSTGRES_URL` is set), `test/store-libsql.test.ts` and
  `test/store-sqlite.bun.test.ts` run the full conformance suite on every store.
- **Engine** — `test/engine.test.ts`, `test/identity.test.ts`, `test/ingest.test.ts`: a realistic
  Segment session, every merge rule, clock skew, bots, IP modes, geo, the tracking plan, hooks,
  batching, readonly, data rights.
- **Config storage** — every wrapped KV driver runs the kit's storage conformance
  (`test/storage-*.test.ts`); Redis runs offline on the kit's fake; live Redis / MongoDB / MySQL
  when `REDIS_URL`, `MONGO_URL`, `MYSQL_URL` are set.
- **HTTP and SDKs** — the ingest routes, the query and admin API, viewer tokens, every framework
  adapter, and the real `@segment/analytics-node` SDK against a live server; the CLI end to end.
- **Bridges** — `test/bridges.test.ts`: audit and webhooks events, filters, masking, idempotency
  keys and failure isolation; exposures, dedupe and the experiment funnel on the real engine.
- **UI** — `test/ui-lib.test.ts` (chart math, formatting), `test/react.test.tsx` (hooks), and
  playwright in `e2e/` against a mock API.
- **Docs** — `bun run typecheck` compiles every sample in
  [`examples/docs-snippets/`](../examples/docs-snippets/); `test/examples.test.ts` keeps the
  examples' import map complete and runs each example's smoke test.

# Hooks

Hooks run around ingest, identity merges, data-rights operations and config writes, with the
family's `before` / `after` contract (`@xtandard/kit/hooks`). Reports and reads never go through
hooks.

- **`before`** runs sequentially before the write. **Throw to deny**: the error propagates to the
  caller and nothing is written. `HookDeniedError` carries an HTTP status (default 403) for the API
  layer. One exception: a denied `person.merge` during ingest skips the merge and is reported as
  `person.merge_refused` (`reason: "denied"`) — the batch is still stored.
- **`after`** runs once the write is committed, for side effects: audit, webhooks, metering,
  destinations. Errors are isolated and reported to `onHookError` (default: a prefixed
  `console.warn`); they never undo the write.

Both phases use the same `type` strings; `after` events add `at` (ISO-8601) and the outcome.

```ts
import { createEvents, HookDeniedError, type EventsHooks } from "@xtandard/events";
import { createLogHook } from "@xtandard/events/hooks/log";

const policy: EventsHooks = {
  before(event) {
    if (event.type === "ingest" && overQuota(event.project, event.events.length)) {
      throw new HookDeniedError("Monthly event quota reached", { status: 429 });
    }
    if (event.type === "person.delete" && !event.actor) {
      throw new HookDeniedError("Erasure needs an actor");
    }
  },
  async after(event) {
    if (event.type === "ingest") {
      for (const e of event.events) await forward(e); // a destination
    }
    if (event.type === "person.merge_refused") {
      console.info("two known users share a device", event.distinctIds);
    }
  },
};

export const events = createEvents({
  store,
  hooks: [policy, createLogHook({ json: true })],
  onHookError: (error, event) => console.error("after hook failed", event.type, error),
});
```

`hooks` takes one hook or an array; each implements `before`, `after` or both.

## Events

| `type`                 | Phases         | Fields                                                                                                                                                                  |
| ---------------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ingest`               | before / after | `project`, `events`; before: `meta` (without `request`); after: stored `events`, `duplicates`, `dropped`, `rejected`, `source` (`"server"` / `"write-key"`), `writeKey` |
| `person.merge`         | before / after | `project`, `from`, `into`, `reason` (`"identify"` / `"alias"`), `distinctIds`                                                                                           |
| `person.merge_refused` | after          | `project`, `from`, `into`, `reason` (`"identified"` / `"denied"`), `distinctIds`                                                                                        |
| `person.delete`        | before / after | `project`, `personId`, `actor`; after: `result` (`{ events, identities }`)                                                                                              |
| `person.export`        | before / after | `project`, `personId`, `actor`; after: `person`, `events` (count)                                                                                                       |
| `project.create`       | before / after | `project`, `actor`                                                                                                                                                      |
| `project.update`       | before / after | `project` (next), `previous`, `actor`                                                                                                                                   |
| `project.delete`       | before / after | `project`, `actor`                                                                                                                                                      |
| `key.create`           | before / after | `key` (the full `WriteKey`), `actor`                                                                                                                                    |
| `key.revoke`           | before / after | `key`, `actor`                                                                                                                                                          |
| `cohort.create`        | before / after | `project`, `cohort` (the saved `Cohort`), `actor` (ADR 0016)                                                                                                            |
| `cohort.update`        | before / after | `project`, `cohort` (next), `previous`, `actor`                                                                                                                         |
| `cohort.delete`        | before / after | `project`, `cohort`, `actor`                                                                                                                                            |

Notes:

- `before("ingest")` fires once per batch that has something to store (after validation, bots,
  geo and the IP mode; duplicates are not known yet). `after("ingest")` fires when something was
  stored or rejected; its `events` exclude duplicates and dropped bots.
- Input is validated **before** `before` hooks run: a malformed project id or an unknown key never
  reaches a hook.
- Revoking an already-revoked key fires nothing. Re-ingesting stored messages fires
  `before("ingest")` (duplicates are found at insert) but no `after("ingest")`.
- `before("person.merge")` never runs inside the store's project lock or transaction (ADR 0015
  amendment): it may write to other projects, on SQLite, PGlite and single-connection MySQL too,
  and it runs once per merge even when the transaction is retried. Before it is asked, the batch's
  identity steps so far are committed (its events are not), so the persons it names exist. It must
  not write to the **same** project: that waits for the project's in-process lock it runs under.
- Admin operations take `{ actor }` (`projects.create(input, { actor })`, `persons.delete(project,
id, { actor })`, …); it is `null` when absent.

## The log hook

`createLogHook()` (`@xtandard/events/hooks/log`) logs each `after` event as a text line or, with
`json: true`, one JSON object per line; `includeBefore: true` logs `before` events too. `ingest`
events are summarized (`count` and event `names` instead of the whole batch) and never include the
client IP or user agent (`meta.ip`, `meta.userAgent` and `meta.context.ip` are dropped), whatever
the project's `ipMode`. It never throws, so it never denies anything. Your own hooks do receive
`meta.ip` on `before("ingest")`: treat it as personal data.

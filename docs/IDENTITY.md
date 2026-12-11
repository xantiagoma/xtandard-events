# Identity

Segment traffic carries an `anonymousId` before sign-up and a `userId` after; `identify` ties them,
`alias` ties two ids explicitly, `group` ties a user to an account. Reports count **people** and
**accounts**, not ids (ADR 0004).

## The model

- **Events never change.** Each stored event keeps `distinctId = userId ?? anonymousId` (alias:
  `userId`) plus both raw ids.
- **`identities(project, distinctId) → personId`** is the merge table. Reports resolve every event
  through it at query time, so a merge shows up in every past report at once, and a merge costs
  O(identities of the person), never O(events).
- **Persons** carry `traits`, `identified`, `firstSeen`, `lastSeen` and their accounts.
- **Groups are accounts** (`traits`, `firstSeen`, `lastSeen`, members).

The engine owns the rules below (`src/identity.ts`); event stores only provide the primitives
(`ensurePerson`, `linkIdentity`, `mergePersons`, `updatePerson`, `upsertGroup`, `addGroupMember`,
`currentGroup`).

## Merge rules

For every stored event (kept bot events are skipped):

| The message carries                           | What happens                                                               |
| --------------------------------------------- | -------------------------------------------------------------------------- |
| one id D                                      | first sight of D creates a person; later events reuse it                   |
| `anonymousId` A and `userId` U, neither known | one person for both                                                        |
| only U known                                  | A is linked to U's person                                                  |
| only A known, A's person anonymous            | U is linked to A's person, which becomes identified                        |
| only A known, A's person already identified   | U gets its own person; A stays where it is (a shared device)               |
| both known, same person                       | nothing                                                                    |
| both known, A's person **anonymous**          | A's person **merges into** U's (`person.merge`, reason `"identify"`)       |
| both known, **both identified**               | nothing; `person.merge_refused` (reason `"identified"`)                    |
| `alias(previousId P, userId U)`               | as above, but two known persons **always** merge (P's into U's), `"alias"` |

Any message with both ids applies these rules, not only `identify`. Two identified users are never
merged implicitly (PostHog's rule); `alias` is the explicit way to do it.

A merge re-points every identity and account membership of the merged person, merges traits (the
surviving person's win), widens `firstSeen` / `lastSeen`, ORs `identified`, then deletes the merged
person. Merges are idempotent.

## Traits

- `identify` traits are `$set` on the person; so are `context.traits` on any message (identify's
  win on conflicts).
- `traits.$set` (an object) is `$set` too; `traits.$set_once` only fills keys the person lacks.
- `group` traits are `$set` on the **account**, not the person.
- On merge the surviving person's traits win.

## Seen range and `identified`

Every event widens its person's `firstSeen` / `lastSeen` to the event `timestamp` (retention
cohorts read `firstSeen`). A message with a `userId` marks the person `identified`.

## Accounts

`group({ userId, groupId, traits })` upserts the account and adds the person as a member (the
membership's seen range widens with each `group` call). Each event's `groupId` column is:

1. `context.groupId`, when the message has one;
2. else, for a `group` call, the call's `groupId`;
3. else the person's **most recent** account at ingest time (denormalized on the row, like
   PostHog's `$group_0`), or `null`.

Activity events (track / page / screen) widen their account's `lastSeen`. Account timelines and
`unit: "group"` reports read the `groupId` column.

### Who may name an account

Segment's trust model: whoever holds a write key can send `group` calls and `context.groupId`. A
browser write key is public, so any visitor can put events into another account's reports or join
its member list — which matters when accounts are your tenants (the [widget](./WIDGET.md)).
Send `group` calls and `context.groupId` **server-side** (in-process calls, or a server-only
write key), and set the project's `clientGroups: "ignore"`:

```ts
await events.projects.update("app", { clientGroups: "ignore" });
```

With `"ignore"`, messages ingested **with a write key** (the HTTP routes) can't name an account:
`context.groupId` is ignored (the event takes the person's current account) and `group` calls are
dropped (counted in `dropped`). In-process calls (`events.group()`, `events.track({ context })`,
`events.ingest(…, { project })`) are always trusted. Server SDKs that post over HTTP with a write
key are treated like browsers, so call `group` in-process when you use `"ignore"`. The default is
`"trust"`.

## Hooks

| Hook                   | Phase          | Fields                                                    |
| ---------------------- | -------------- | --------------------------------------------------------- |
| `person.merge`         | before / after | `project`, `from`, `into`, `reason`, `distinctIds`        |
| `person.merge_refused` | after          | same, `reason: "identified" \| "denied"`                  |
| `person.delete`        | before / after | `project`, `personId`, `actor`; after: `result`           |
| `person.export`        | before / after | `project`, `personId`, `actor`; after: `person`, `events` |

A `before("person.merge")` hook that throws does **not** fail the ingest batch: the merge is
skipped and reported as `person.merge_refused` with `reason: "denied"`.

## Data rights (GDPR)

```ts
const dump = await events.persons.export("web", personId, { actor });
// { exportedAt, person (with distinctIds and groups), groups: Group[], events: AsyncIterable<StoredEvent> }
for await (const event of dump.events) archive(event); // streamed from the store, oldest first

// Or as one JSON document, streamed: { exportedAt, person, groups, events: [...] }
return new Response(personExportJson(await events.persons.export("web", personId)));

const { events: erased, identities } = await events.persons.delete("web", personId, { actor });
```

`export` never buffers the events (a person behind a shared id can have millions): read
`dump.events` once; the `after("person.export")` hook fires when it has been read to the end, with
the count. `delete` removes the person's events (every distinct id mapped to it), identities, memberships and
person row, and decrements the rollups. Both throw `NotFoundError` for an unknown person and emit
hooks (the audit bridge records them). Look a person up by any of its ids with
`events.persons.byDistinctId(project, id)`.

## Concurrency

Within one process, identity steps and the insert of a batch's events are serialized **per
project** with a small async mutex, together with merges, person erases and project deletes: a
batch can't race a merge, and an erase can't slip between a batch's identity step and its insert
(which would leave an event of the erased person behind).

**Run one ingest writer per project.** The lock is per process: two processes ingesting into the
same project can interleave identity steps. The store keeps that safe but not exact —
`ensurePerson` is an insert-if-absent on the `(project, distinctId)` key, merges are idempotent
re-points, last writer wins on traits, and when a race re-points a person's last distinct id
`linkIdentity` deletes the emptied person in the same transaction — but an erase in one process can
still race an insert in another and leave that event behind. Route a project's ingest to a single
instance (or a queue with one consumer) when you need exact GDPR erasure and merges; see
[DEPLOYMENT.md](./DEPLOYMENT.md#before-production).

Identity runs before the events are inserted (each event's `groupId` depends on it), so a retried
batch re-applies identity for its duplicates; every step is idempotent (same links, same traits,
same seen range).

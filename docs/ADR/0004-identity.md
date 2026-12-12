# ADR 0004 — Identity: immutable events, a merge table, persons and accounts

**Status:** Accepted

## Context

Segment traffic carries an `anonymousId` before sign-up and a `userId` after; `identify` ties them,
`alias` ties two ids explicitly, `group` ties a user to an account. Reports count _people_ and
_accounts_, not ids. Rewriting events on every merge is slow and loses history.

## Decision

1. **Events never change.** Each row keeps `distinctId = userId ?? anonymousId` plus both raw ids.
2. **`identities(project, distinct_id) → person_id`** is the merge table; reports join it, so a
   merge is visible in every past report at once.
3. **Rules (in the engine, `src/identity.ts`):**
   - any message: `ensurePerson(distinctId)` (first sight creates a person);
   - `identify` / any message carrying both `anonymousId` A and `userId` U:
     - only U known → link A to U's person; only A known → link U to A's person and mark it
       `identified`; neither → one person for both;
     - both known, different persons: if A's person is **not identified**, merge it into U's;
       if both are identified, do nothing and emit a `person.merge_refused` hook (PostHog's rule:
       never merge two known users implicitly);
   - `alias(previousId, userId)`: explicit, merges `previousId`'s person into `userId`'s even when
     both are identified (that is what alias is for);
   - traits: `identify` traits `$set` on the person; `context.traits` too; `$set_once` via
     `traits.$set_once`; on merge the target's traits win, `first_seen = min`, `last_seen = max`.
4. **Groups are accounts.** `group(groupId, traits)` upserts the group and adds the person as a
   member. An event's `groupId` is `context.groupId`, else (for `group` calls) the call's groupId,
   else the person's most recent group at ingest time (denormalized onto the row, like PostHog's
   `$group_0`). Account timelines and `unit: "group"` reports read that column.
5. **GDPR.** `persons.delete(id)` removes the person's events (every distinct id mapped to it),
   identities, memberships and person row, and decrements rollups; `persons.export(id)` returns the
   person, its identities, groups and events as JSON. Both emit hooks (the audit bridge records them).
6. **Concurrency.** `ensurePerson` is insert-if-absent on the unique key; a lost race re-reads.
   Merges are idempotent re-points. Ingest within one process is serialized per project for
   identity steps (a small async mutex); across processes, last writer wins on traits.
   _Superseded for multi-process writers by [ADR 0015](./0015-multi-writer-identity.md): stores
   with `identityLocks` serialize a project's identity work across processes._

## Consequences

- Merges are O(identities of the person), never O(events).
- Reports pay a join; it is indexed (`identities` PK) and bounded by the date range.

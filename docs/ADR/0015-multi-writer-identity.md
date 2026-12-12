# ADR 0015 — Multi-writer identity: per-store project locks, repair where there are none

**Status:** Accepted

## Context

ADR 0004 serialized identity per project **in one process** (an async mutex around each ingest
batch's identity steps + insert, and around erases). Two processes ingesting the same project —
two app servers, a worker and a web process, an import next to live traffic — could still race:

- a merge interleaving a link: process A merges person P into Q while process B, having read
  `x → P` a moment earlier, links a new id to P: the id now points at a deleted person;
- an erase interleaving an insert: A erases P's events and identities while B resolves an event
  to P and inserts it after the delete: the event survives the erasure with no person (orphaned
  personal data);
- two creations of one new distinct id, persons emptied by a racing re-point, duplicate persons.

The parallel-writer test (below) reproduces all three on SQLite with the locks switched off.

## Decision

1. **An optional store capability.** `capabilities.identityLocks` and
   `withProjectLock(project, fn)`: `fn` runs holding the project's write lock, exclusive across
   processes, and receives a **view** of the store to work through. `capabilities.transactions`
   says whether the view is one transaction (writes commit or roll back together). Writers of
   other projects are not blocked.
2. **Per store:**

   | Store                                       | Lock                                                                                                                                                                                  | `transactions` |
   | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
   | Postgres, Timescale                         | `pg_advisory_xact_lock(hashtextextended('<events table>:<project>', 0))` in the transaction                                                                                           | yes            |
   | MySQL, MariaDB                              | `INSERT … ON DUPLICATE KEY UPDATE` of the project's row in `<prefix>locks` (row X-lock until commit; `GET_LOCK` is session-scoped and could be released before the commit is visible) | yes            |
   | SQLite (bun:sqlite, better-sqlite3, libsql) | the transaction's `BEGIN IMMEDIATE` (the file's single write lock) + `PRAGMA busy_timeout` (5 s default, applied when the connection has none)                                        | yes            |
   | MongoDB                                     | a lease document in `<prefix>locks` (`_id` = project, owner token, `expiresAt` on server time `$$NOW`), renewed every third of `lockLeaseMs` (30 s), taken over once lapsed           | no             |
   | DuckDB                                      | none: one read-write process per database file is DuckDB's own rule, so the in-process mutex is enough                                                                                | —              |
   | ClickHouse                                  | none: no transactions, no locks (see 4)                                                                                                                                               | —              |

   The SQL view is the same store over the transaction's executor (`createSqlEventStore` with the
   transaction-bound `Executor`); every primitive's own `tx()` nests into it.

3. **Engine.** `identity.serialize(project, fn)` keeps the in-process mutex as the fast path, then
   enters `withProjectLock` when the store has `identityLocks`; `fn` gets a scope (the view + the
   rules on it). Each ingest batch's identity steps + `insertEvents`, `persons.delete`,
   `projects.delete` and the `maintenance.*` calls run in it. `afterMerge` / `mergeRefused` hooks
   of a locked scope run after it returns (a rolled-back transaction, including a MySQL deadlock
   retry, drops them). `beforeMerge` runs **outside** the lock (see the amendment below).
4. **Repair where there is no lock.** `reconcilePersons(project, { graceMs })` (ClickHouse,
   MongoDB): re-points identities whose person is missing to the person it was merged into
   (ClickHouse merge tombstones carry a `$merged_into` breadcrumb) or re-creates the person;
   deletes persons with no identity created more than `graceMs` (60 s) ago; counts non-bot events
   that resolve to no person (never deletes them: events written by `insertEvents` /
   `importParquet` look the same). ClickHouse's `ensurePerson` also re-reads after claiming an id
   and hands its person over when another process won. `rebuildRollups(project)` (ClickHouse,
   MongoDB, whose rollups are not written atomically with the events) recounts the daily rollups
   and fixes the rows that differ (by difference, so a concurrent insert still counts). Both are
   on the engine as `events.maintenance.*` and in the CLI as
   `xtandard-events maintenance rebuild-rollups|reconcile --project <id>`.
5. **Tests.** `runEventStoreConformance` checks the lock (present iff the flag; writes through
   the view persist; holders of one project run one at a time; a throw rolls back when
   `transactions`) and the repairs on a consistent project. `test/multiwriter-harness.ts` spawns
   4 Bun processes, each with its own engine and connections, ingesting one project with
   interleaved identify / alias / group / track and `persons.delete`, and checks: every distinct
   id maps to exactly one existing person, no person without identities, no non-bot event without
   a person, rollups equal a recount; for the scenario whose outcome is order-independent, the
   sequential partition (one identified person per user with exactly its ids). It runs on SQLite
   (one file) in `test:bun`, on Postgres, MySQL and MongoDB in the main CI, on MariaDB and
   TimescaleDB in the `stores` workflow. With the locks off the same workload breaks the
   invariants (dangling identities, orphan events, split persons).

## Consequences

- Ingest into one project is serialized across processes on the lock stores: throughput per
  project is one batch at a time (other projects run in parallel). Batches are short
  transactions; Postgres advisory locks and InnoDB row locks queue fairly.
- MySQL / MariaDB need the `<prefix>locks` table: run `migrate()` after upgrading (or add
  `locks` from `eventsMysqlSchema()` to your drizzle-kit schema).
- MongoDB's lease gives mutual exclusion, not atomicity: a crash mid-batch can still leave a
  stale rollup or an orphan person (repair with the maintenance calls); a holder stalled longer
  than `lockLeaseMs` loses the lease (a warning is logged).
- ClickHouse stays last-writer-wins across processes; run `maintenance reconcile` on a schedule
  if several processes write one project.
- ~~`beforeMerge` hooks run while the lock (and, on SQL stores, a transaction) is held: keep them
  short, and don't write to the same project from inside one.~~ Superseded by the amendment.

## Amendment: `beforeMerge` outside the lock

On SQLite, PGlite and a single MySQL connection the project lock is the connection's one
transaction, so a `before("person.merge")` hook that wrote anything — even to another project —
waited forever for the lock its own caller held. And a MySQL deadlock retry re-ran the hook.

Now a locked scope that reaches a merge `beforeMerge` hasn't decided **commits the identity steps
done so far** (no events: the insert comes last; identity steps are idempotent), releases the lock,
asks the hook (the persons it names exist and are committed), and runs the scope again with the
decision cached, until it completes. A transaction retry reuses the decisions: the hook runs once
per merge. Notifications of committed rounds (`afterMerge`, `mergeRefused`) fire once.

Costs and limits: each decided merge is one more commit plus a re-run of the batch's identity steps
(only when a `beforeMerge` hook exists); between rounds another process may change the persons, and
the re-run then sees (and asks about) the merge as it is now. The in-process project mutex is still
held while the hook runs, so a hook must not write to the **same** project (it would wait for
itself); writing anywhere else is fine.

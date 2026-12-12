/**
 * Hooks fired around ingest, identity merges, data-rights operations and config writes (the
 * family's hooks contract, `@xtandard/kit/hooks`).
 *
 * - `before` runs sequentially before the write. **Throw to deny** (e.g. {@link HookDeniedError});
 *   the error propagates to the caller and nothing is written. Exception: a denied
 *   `person.merge` during ingest does not fail the batch — the merge is skipped and reported as a
 *   `person.merge_refused` with `reason: "denied"`.
 * - `after` runs once the write is committed, for side effects (audit, webhooks, metering).
 *   Errors are isolated and reported via `onHookError`.
 *
 * Both phases use the same `type` strings; `after` events add `at` (ISO-8601) and the outcome.
 * `person.merge_refused` is `after` only.
 *
 * @module
 */

import {
  createHookErrorReporter,
  type HookErrorReporter as KitHookErrorReporter,
  type Hooks,
  type HooksInput,
} from "@xtandard/kit/hooks";
import type { Actor } from "@xtandard/kit/util/core";
import type { Person, Project, StoredEvent, WriteKey } from "../schema.ts";
import type { IngestMeta, IngestRejection } from "../ingest/types.ts";
import type { Cohort } from "../cohorts.ts";

export type { Actor } from "@xtandard/kit/util/core";

/**
 * Where an ingested batch came from. `"write-key"`: the batch came with a write key (every HTTP
 * ingest route, or `ingest(messages, { writeKey })`). Write keys are meant to be public (they sit
 * in browser snippets and mobile apps), so anyone can send such a batch with any `userId` and
 * `context.groupId`. `"server"`: anything else (in-process `track` / `identify` / … and `ingest`
 * without a write key: your own code, imports, the CLI).
 */
export type IngestSource = "server" | "write-key";

/** Why two persons were (or were not) merged. */
export type MergeReason = "identify" | "alias";

/** Events delivered to `before` hooks (nothing is written yet). */
export type BeforeEvent =
  | {
      type: "ingest";
      project: string;
      /** The events about to be stored (validated, enriched; duplicates not yet known). */
      events: readonly StoredEvent[];
      meta: Omit<IngestMeta, "request">;
    }
  | {
      type: "person.merge";
      project: string;
      /** The person merged away (deleted afterwards). */
      from: string;
      /** The person that survives. */
      into: string;
      reason: MergeReason;
      /** The distinct ids that tied them. */
      distinctIds: readonly string[];
    }
  | { type: "person.delete"; project: string; personId: string; actor: Actor | null }
  | { type: "person.export"; project: string; personId: string; actor: Actor | null }
  | { type: "project.create"; project: Project; actor: Actor | null }
  | { type: "project.update"; project: Project; previous: Project; actor: Actor | null }
  | { type: "project.delete"; project: Project; actor: Actor | null }
  | { type: "key.create"; key: WriteKey; actor: Actor | null }
  | { type: "key.revoke"; key: WriteKey; actor: Actor | null }
  | { type: "cohort.create"; project: string; cohort: Cohort; actor: Actor | null }
  | {
      type: "cohort.update";
      project: string;
      cohort: Cohort;
      previous: Cohort;
      actor: Actor | null;
    }
  | { type: "cohort.delete"; project: string; cohort: Cohort; actor: Actor | null };

/** Events delivered to `after` hooks (committed). */
export type AfterEvent =
  | {
      type: "ingest";
      project: string;
      /** The events stored now (duplicates and drops excluded). */
      events: readonly StoredEvent[];
      duplicates: number;
      dropped: number;
      rejected: readonly IngestRejection[];
      /** Where the batch came from (see {@link IngestSource}). */
      source: IngestSource;
      /** The write key the batch came with; `null` for `"server"` batches. */
      writeKey: string | null;
      at: string;
    }
  | {
      type: "person.merge";
      project: string;
      from: string;
      into: string;
      reason: MergeReason;
      distinctIds: readonly string[];
      at: string;
    }
  | {
      type: "person.merge_refused";
      project: string;
      /** The anonymous side's person (identified, so never merged implicitly). */
      from: string;
      /** The `userId`'s person. */
      into: string;
      /** `"identified"`: both persons are identified (ADR 0004); `"denied"`: a `before` hook threw. */
      reason: "identified" | "denied";
      distinctIds: readonly string[];
      at: string;
    }
  | {
      type: "person.delete";
      project: string;
      personId: string;
      /** What was erased. */
      result: { events: number; identities: number };
      actor: Actor | null;
      at: string;
    }
  | {
      type: "person.export";
      project: string;
      personId: string;
      person: Person;
      /** How many events the export held (fired once its event stream was read to the end). */
      events: number;
      actor: Actor | null;
      at: string;
    }
  | { type: "project.create"; project: Project; actor: Actor | null; at: string }
  | {
      type: "project.update";
      project: Project;
      previous: Project;
      actor: Actor | null;
      at: string;
    }
  | { type: "project.delete"; project: Project; actor: Actor | null; at: string }
  | { type: "key.create"; key: WriteKey; actor: Actor | null; at: string }
  | { type: "key.revoke"; key: WriteKey; actor: Actor | null; at: string }
  | { type: "cohort.create"; project: string; cohort: Cohort; actor: Actor | null; at: string }
  | {
      type: "cohort.update";
      project: string;
      cohort: Cohort;
      previous: Cohort;
      actor: Actor | null;
      at: string;
    }
  | { type: "cohort.delete"; project: string; cohort: Cohort; actor: Actor | null; at: string };

/** The discriminant strings of {@link BeforeEvent}. */
export type BeforeEventType = BeforeEvent["type"];
/** The discriminant strings of {@link AfterEvent}. */
export type AfterEventType = AfterEvent["type"];

export { HookDeniedError, normalizeHooks, runAfter, runBefore } from "@xtandard/kit/hooks";

/** A hook: implement either side or both. */
export type EventsHooks = Hooks<BeforeEvent, AfterEvent>;

/** Accepts a single hook, an array, or nothing. */
export type EventsHooksInput = HooksInput<BeforeEvent, AfterEvent>;

/** Reports an error thrown by an `after` hook. */
export type HookErrorReporter = KitHookErrorReporter<AfterEvent>;

/** Default `after`-hook error reporter: warn with the `[@xtandard/events]` prefix, never throw. */
export const defaultHookErrorReporter: HookErrorReporter =
  createHookErrorReporter("@xtandard/events");

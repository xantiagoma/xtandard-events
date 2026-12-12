/**
 * Cohort filters (ADR 0016): the builders, validation into {@link NormalizedCohort}, and the
 * reference membership every store must reproduce.
 *
 * A cohort is a boolean over a project's **persons** (the persons table): `did` / `didNot` read
 * the events that map to the person through the identities table (events of unmapped distinct
 * ids count for no one) in `[asOf − within, asOf)`; `traits` reads the person's traits with the
 * typed rules of `fields.ts`; `and` / `or` combine.
 *
 * @module
 */

import { ValidationError } from "@xtandard/kit/util";
import type { JsonObject, StoredEvent } from "../schema.ts";
import type {
  CohortDid,
  CohortDidNot,
  CohortFilter,
  CohortGroup,
  CohortMembersOptions,
  CohortTraits,
  Page,
  TimeInput,
  Where,
} from "../store/contract.ts";
import { decodeCursor, encodeCursor } from "./cursor.ts";
import { compileWhere, filterPredicate, type CompiledFilter } from "./fields.ts";
import { DAY_MS, toMs } from "./time.ts";

// ─── Builders ───────────────────────────────────────────────────────────────────────────────

/** Persons who did `event` (at least `atLeast` times, in the last `within` days, matching `where`). */
export const did = (
  event: string,
  options: { atLeast?: number; within?: number; where?: Where } = {},
): CohortDid => ({ type: "did", event, ...options });

/** Persons who did not do `event` (in the last `within` days, matching `where`). */
export const didNot = (
  event: string,
  options: { within?: number; where?: Where } = {},
): CohortDidNot => ({ type: "didNot", event, ...options });

/** Persons whose traits match `where` (`traits.<path>` fields). */
export const traits = (where: Where): CohortTraits => ({ type: "traits", where });

/** Persons matching every filter. */
export const and = (...filters: CohortFilter[]): CohortGroup => ({ type: "and", filters });

/** Persons matching any filter. */
export const or = (...filters: CohortFilter[]): CohortGroup => ({ type: "or", filters });

// ─── Validation ─────────────────────────────────────────────────────────────────────────────

/** Most nodes in a cohort filter. */
export const MAX_COHORT_NODES = 20;
/** Deepest nesting of `and` / `or`. */
export const MAX_COHORT_DEPTH = 4;
/** Largest `atLeast`. */
export const MAX_COHORT_AT_LEAST = 10_000;
/** Default `cohortMembers` page size. */
export const DEFAULT_COHORT_PAGE = 100;
/** Largest `cohortMembers` page size. */
export const MAX_COHORT_PAGE = 1000;

/** A validated cohort filter. */
export type NormalizedCohort =
  | {
      type: "did" | "didNot";
      event: string;
      /** 1 for `didNot` (it negates "at least one"). */
      atLeast: number;
      /** The window length in ms, or `null` for all history before `asOf`. */
      withinMs: number | null;
      where: CompiledFilter | null;
    }
  | { type: "traits"; where: CompiledFilter }
  | { type: "and" | "or"; filters: NormalizedCohort[] };

/** A report's cohort restriction: the filter and the instant membership is taken at. */
export interface CohortScope {
  filter: NormalizedCohort;
  asOf: number;
}

const invalid = (path: string, message: string): ValidationError =>
  new ValidationError([{ path, message }]);

/**
 * Validate a {@link CohortFilter}. `maxWithinDays` bounds `within` (a store's `maxRangeDays`).
 * Malformed input is a `ValidationError` at `path`.
 */
export function normalizeCohortFilter(
  filter: unknown,
  maxWithinDays = 366,
  path = "filter",
): NormalizedCohort {
  let nodes = 0;
  const walk = (f: unknown, at: string, depth: number): NormalizedCohort => {
    if (++nodes > MAX_COHORT_NODES) throw invalid(path, `at most ${MAX_COHORT_NODES} nodes`);
    if (!f || typeof f !== "object" || Array.isArray(f)) throw invalid(at, "must be an object");
    const node = f as Record<string, unknown>;
    switch (node.type) {
      case "and":
      case "or": {
        if (depth >= MAX_COHORT_DEPTH) throw invalid(at, `nesting deeper than ${MAX_COHORT_DEPTH}`);
        if (!Array.isArray(node.filters) || node.filters.length === 0) {
          throw invalid(`${at}.filters`, "needs at least one filter");
        }
        return {
          type: node.type,
          filters: node.filters.map((x, i) => walk(x, `${at}.filters.${i}`, depth + 1)),
        };
      }
      case "did":
      case "didNot": {
        const event = node.event;
        if (typeof event !== "string" || event === "" || event.length > 200) {
          throw invalid(`${at}.event`, "must be an event name");
        }
        let atLeast = 1;
        if (node.atLeast !== undefined) {
          if (node.type === "didNot") throw invalid(`${at}.atLeast`, "is not allowed on didNot");
          const n = node.atLeast;
          if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > MAX_COHORT_AT_LEAST) {
            throw invalid(`${at}.atLeast`, `must be an integer from 1 to ${MAX_COHORT_AT_LEAST}`);
          }
          atLeast = n;
        }
        let withinMs: number | null = null;
        if (node.within !== undefined) {
          const w = node.within;
          if (typeof w !== "number" || !Number.isInteger(w) || w < 1 || w > maxWithinDays) {
            throw invalid(`${at}.within`, `must be whole days from 1 to ${maxWithinDays}`);
          }
          withinMs = w * DAY_MS;
        }
        return {
          type: node.type,
          event,
          atLeast,
          withinMs,
          where: compileWhere(node.where as Where | undefined, `${at}.where`),
        };
      }
      case "traits": {
        const where = compileWhere(node.where as Where | undefined, `${at}.where`);
        if (!where) throw invalid(`${at}.where`, "needs at least one filter");
        for (const [i, f] of Object.values(where.fields).entries()) {
          if (f.ref.type !== "json" || f.ref.root !== "traits") {
            throw invalid(`${at}.where.${i}.field`, "must be a traits. path");
          }
        }
        return { type: "traits", where };
      }
      default:
        throw invalid(`${at}.type`, 'must be "did", "didNot", "traits", "and" or "or"');
    }
  };
  return walk(filter, path, 0);
}

/**
 * A report query's `cohort`: `null` when absent. Stores get filters only: an id (a string) was
 * not resolved by the engine and is a `ValidationError`.
 */
export function normalizeCohortRef(
  cohort: unknown,
  asOf: number,
  maxWithinDays = 366,
): CohortScope | null {
  if (cohort === undefined || cohort === null) return null;
  if (typeof cohort === "string") {
    throw invalid("cohort", "a saved cohort id must be resolved by the engine (events.query.*)");
  }
  return { filter: normalizeCohortFilter(cohort, maxWithinDays, "cohort"), asOf };
}

/** Validated {@link CohortMembersOptions}. */
export interface NormalizedCohortMembers {
  asOf: number;
  groupId: string | null;
  /** The last id of the previous page. */
  after: string | null;
  limit: number;
}

/** Validate {@link CohortMembersOptions} (`asOf` defaults to `now`). */
export function normalizeCohortMembers(
  options: CohortMembersOptions = {},
  now: number = Date.now(),
): NormalizedCohortMembers {
  const asOf = options.asOf === undefined ? now : toMs(options.asOf as TimeInput, "asOf");
  let limit = DEFAULT_COHORT_PAGE;
  if (options.limit !== undefined) {
    const n = options.limit;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > MAX_COHORT_PAGE) {
      throw invalid("limit", `must be an integer from 1 to ${MAX_COHORT_PAGE}`);
    }
    limit = n;
  }
  if (options.groupId !== undefined && typeof options.groupId !== "string") {
    throw invalid("groupId", "must be a string");
  }
  return {
    asOf,
    groupId: options.groupId ?? null,
    after: options.cursor ? decodeCursor(options.cursor)[1] : null,
    limit,
  };
}

/** The cursor after member `id`. */
export const memberCursor = (id: string): string => encodeCursor([0, id]);

/** Every `did` / `didNot` leaf of a filter (stores evaluate each once). */
export function cohortLeaves(
  f: NormalizedCohort,
): Extract<NormalizedCohort, { type: "did" | "didNot" }>[] {
  if ("filters" in f) return f.filters.flatMap(cohortLeaves);
  return f.type === "traits" ? [] : [f];
}

/** The `[from, to)` a `did` / `didNot` leaf reads. */
export const leafRange = (
  leaf: Extract<NormalizedCohort, { type: "did" | "didNot" }>,
  asOf: number,
): { from: number | null; to: number } => ({
  from: leaf.withinMs === null ? null : asOf - leaf.withinMs,
  to: asOf,
});

// ─── Reference membership ───────────────────────────────────────────────────────────────────

/** What the reference membership reads. */
export interface CohortData {
  events: readonly StoredEvent[];
  personOf(distinctId: string): string | undefined;
  persons: readonly { id: string; traits?: JsonObject }[];
  /** Whether a person is a member of an account (for `groupId`). */
  inGroup?(personId: string, groupId: string): boolean;
}

const matches = (e: StoredEvent, name: string): boolean =>
  name === "$any"
    ? e.type === "track" || e.type === "page" || e.type === "screen"
    : e.event === name;

/**
 * The person ids matching `filter` as of `asOf` (the specification; see the module doc). Events
 * are read once per `did` / `didNot` leaf.
 */
export function cohortMemberSet(
  filter: NormalizedCohort,
  asOf: number,
  data: CohortData,
): Set<string> {
  const counts = new Map<object, Map<string, number>>();
  for (const leaf of cohortLeaves(filter)) {
    const pass = filterPredicate(leaf.where);
    const { from, to } = leafRange(leaf, asOf);
    const byPerson = new Map<string, number>();
    for (const e of data.events) {
      if (e.bot || e.timestamp >= to || (from !== null && e.timestamp < from)) continue;
      if (!matches(e, leaf.event) || !pass(e)) continue;
      const p = data.personOf(e.distinctId);
      if (p !== undefined) byPerson.set(p, (byPerson.get(p) ?? 0) + 1);
    }
    counts.set(leaf, byPerson);
  }
  const test = (f: NormalizedCohort, p: { id: string; traits?: JsonObject }): boolean => {
    switch (f.type) {
      case "did":
        return (counts.get(f)!.get(p.id) ?? 0) >= f.atLeast;
      case "didNot":
        return (counts.get(f)!.get(p.id) ?? 0) === 0;
      case "traits":
        return filterPredicate(f.where)({ traits: p.traits ?? {} } as unknown as StoredEvent);
      case "and":
        return f.filters.every((x) => test(x, p));
      case "or":
        return f.filters.some((x) => test(x, p));
    }
  };
  const out = new Set<string>();
  for (const p of data.persons) if (test(filter, p)) out.add(p.id);
  return out;
}

const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** One page of members, by id (code point). */
export function pageMembers(
  members: Iterable<string>,
  q: NormalizedCohortMembers,
  inGroup?: (personId: string, groupId: string) => boolean,
): Page<string> {
  const groupId = q.groupId;
  const all = [...members]
    .filter((id) => groupId === null || (inGroup ? inGroup(id, groupId) : false))
    .filter((id) => q.after === null || id > q.after)
    .sort(cmpStr);
  const items = all.slice(0, q.limit);
  return {
    items,
    next: all.length > q.limit ? memberCursor(items.at(-1)!) : null,
  };
}

/** `cohortMembers()` over plain data (the memory store). */
export function referenceCohortMembers(
  filter: NormalizedCohort,
  q: NormalizedCohortMembers,
  data: CohortData,
): Page<string> {
  return pageMembers(cohortMemberSet(filter, q.asOf, data), q, data.inGroup);
}

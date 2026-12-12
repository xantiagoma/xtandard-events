/**
 * Saved cohorts on kit KV storage (ADR 0016): `evt/cohorts/{project}/{id}` → {@link Cohort}.
 * The filter is checked with the store's limits when it is saved; membership is computed by the
 * event store (`cohortMembers` / `cohortCount`), never stored. Hooks are the engine's business;
 * this module only validates, reads and writes.
 *
 * @module
 */

import { ValidationError } from "@xtandard/kit/util";
import { NotFoundError } from "./errors.ts";
import { cohortKey, cohortsPrefix } from "./keys.ts";
import { normalizeCohortFilter } from "./reports/cohorts.ts";
import type { EventsStorage } from "./storage/contract.ts";
import type { CohortFilter } from "./store/contract.ts";

/** A saved cohort: a named person filter of one project. */
export interface Cohort {
  /** `coh_` + a ULID. */
  id: string;
  project: string;
  name: string;
  description?: string;
  filter: CohortFilter;
  createdAt: string;
  updatedAt: string;
}

/** Input of `cohorts.create()`. */
export interface CreateCohortInput {
  /** 1–200 characters. */
  name: string;
  /** At most 1000 characters; `""` = none (on update: clears it). */
  description?: string;
  filter: CohortFilter;
}

/** Input of `cohorts.update()`: the fields to change. */
export type UpdateCohortInput = Partial<CreateCohortInput>;

/** The cohort id grammar: `coh_` + 1–64 url-safe characters. */
export const COHORT_ID_REGEX = /^coh_[A-Za-z0-9_-]{1,64}$/;

/** Most saved cohorts per project. */
export const MAX_COHORTS_PER_PROJECT = 500;

/** Options of {@link createCohortRegistry}. */
export interface CohortRegistryOptions {
  storage: EventsStorage;
  now: () => number;
  /** A new cohort id (`coh_` + a ULID). */
  newId: () => string;
  /** The store's `maxRangeDays` (the largest `within`). */
  maxWithinDays: number;
}

/** Validated reads and writes of saved cohorts. */
export interface CohortRegistry {
  get(project: string, id: string): Promise<Cohort | null>;
  /** The cohort, or `NotFoundError`. */
  require(project: string, id: string): Promise<Cohort>;
  /** By name, then id. */
  list(project: string): Promise<Cohort[]>;
  /** A validated new cohort (not saved). */
  draftCreate(project: string, input: CreateCohortInput): Promise<Cohort>;
  /** The validated updated cohort and the stored one (not saved). */
  draftUpdate(project: string, id: string, patch: UpdateCohortInput): Promise<[Cohort, Cohort]>;
  save(cohort: Cohort): Promise<void>;
  delete(project: string, id: string): Promise<void>;
  /** Remove every cohort of a project (project deletion). */
  deleteAll(project: string): Promise<number>;
}

function checkFields(
  input: Record<string, unknown>,
  maxWithinDays: number,
  partial: boolean,
): CohortFilter | undefined {
  const issues: { path: string; message: string }[] = [];
  if (input.name !== undefined || !partial) {
    const name = input.name;
    if (typeof name !== "string" || name.trim().length === 0 || name.length > 200) {
      issues.push({
        path: "name",
        message: "must be a non-empty string of at most 200 characters",
      });
    }
  }
  if (
    input.description !== undefined &&
    (typeof input.description !== "string" || input.description.length > 1000)
  ) {
    issues.push({ path: "description", message: "must be a string of at most 1000 characters" });
  }
  if (issues.length) throw new ValidationError(issues);
  if (input.filter === undefined && partial) return undefined;
  // Throws a ValidationError with `filter…` paths.
  normalizeCohortFilter(input.filter as CohortFilter, maxWithinDays, "filter");
  return structuredClone(input.filter as CohortFilter);
}

const byNameThenId = (a: Cohort, b: Cohort): number =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

/** Create the cohort registry over kit KV storage. */
export function createCohortRegistry(options: CohortRegistryOptions): CohortRegistry {
  const { storage, now, newId, maxWithinDays } = options;
  const iso = () => new Date(now()).toISOString();

  const registry: CohortRegistry = {
    async get(project, id) {
      if (typeof id !== "string" || !COHORT_ID_REGEX.test(id)) return null;
      const item = (await storage.getItem(cohortKey(project, id))) as Cohort | null;
      return item && item.project === project ? item : null;
    },

    async require(project, id) {
      const cohort = await registry.get(project, id);
      if (!cohort) throw new NotFoundError(`Cohort ${JSON.stringify(id)} not found`);
      return cohort;
    },

    async list(project) {
      const keys = await storage.getKeys(cohortsPrefix(project));
      const items = await Promise.all(keys.map((k) => storage.getItem(k)));
      return items
        .map((x) => x as Cohort | null)
        .filter((c): c is Cohort => !!c && c.project === project)
        .sort(byNameThenId);
    },

    async draftCreate(project, input) {
      if (!input || typeof input !== "object") {
        throw new ValidationError([{ path: "", message: "must be an object" }]);
      }
      const filter = checkFields(
        input as unknown as Record<string, unknown>,
        maxWithinDays,
        false,
      )!;
      const existing = await storage.getKeys(cohortsPrefix(project));
      if (existing.length >= MAX_COHORTS_PER_PROJECT) {
        throw new ValidationError([
          { path: "", message: `a project has at most ${MAX_COHORTS_PER_PROJECT} cohorts` },
        ]);
      }
      const at = iso();
      return {
        id: newId(),
        project,
        name: input.name.trim(),
        ...(input.description ? { description: input.description } : {}),
        filter,
        createdAt: at,
        updatedAt: at,
      };
    },

    async draftUpdate(project, id, patch) {
      const previous = await registry.require(project, id);
      if (!patch || typeof patch !== "object") {
        throw new ValidationError([{ path: "", message: "must be an object" }]);
      }
      const filter = checkFields(patch as Record<string, unknown>, maxWithinDays, true);
      const next: Cohort = {
        ...previous,
        ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
        ...(patch.description !== undefined ? { description: patch.description } : {}),
        ...(filter !== undefined ? { filter } : {}),
        updatedAt: iso(),
      };
      // An empty description clears it.
      if (next.description === "") delete next.description;
      return [next, previous];
    },

    async save(cohort) {
      await storage.setItem(cohortKey(cohort.project, cohort.id), cohort);
    },

    async delete(project, id) {
      await registry.require(project, id);
      await storage.removeItem(cohortKey(project, id));
    },

    async deleteAll(project) {
      const keys = await storage.getKeys(cohortsPrefix(project));
      await Promise.all(keys.map((k) => storage.removeItem(k)));
      return keys.length;
    },
  };
  return registry;
}

/**
 * The companion pattern (ADR 0013): a write-optimized backend (Tinybird, Workers Analytics
 * Engine) keeps the events and runs the reports; a **companion** {@link EventStore} (any store
 * with native identity: memory, SQLite, Postgres…) keeps persons, identities, groups and
 * memberships. {@link createCompanionEventStore} joins the two into one `EventStore` with
 * `capabilities.identity: "companion"`.
 *
 * Every identity primitive, the person / group lists, `withProjectLock` (when the companion has
 * one) and the identity half of `deletePerson` / `deleteProject` go to the companion. Events
 * never do.
 *
 * **Reports and identity.** The backend can't join the companion's tables, so a report that
 * counts persons first reads the distinct ids its rows involve (one backend query), resolves
 * them through `companion.resolve` (one companion query) and runs with that map:
 * {@link ReportUnits}. A person with several of those ids counts as its smallest one, so the
 * map only lists the other ids of multi-id persons (small enough to inline into a SQL
 * statement). The cost grows with the distinct ids in the report's range, so it is bounded:
 * over `maxDistinctIds` (default 10 000) the report throws `ReportLimitError` (narrow the range
 * or raise the bound). Retention's default cohort (first seen) also reads each candidate
 * person's `firstSeen` from the companion.
 *
 * @module
 */

import { ReportLimitError, UnsupportedError } from "../errors.ts";
import type { StoredEvent } from "../schema.ts";
import {
  normalizeEventList,
  normalizeExport,
  type NormalizedEventList,
  type NormalizedExport,
} from "../reports/list.ts";
import {
  validateFunnel,
  validatePaths,
  validateRetention,
  validateTrends,
  type NormalizedFunnel,
  type NormalizedPaths,
  type NormalizedRetention,
  type NormalizedTrends,
} from "../reports/validate.ts";
import {
  DEFAULT_CAPABILITIES,
  type EventNameStat,
  type EventStore,
  type EventStoreCapabilities,
  type FunnelResult,
  type InsertResult,
  type Page,
  type PathsResult,
  type RetentionResult,
  type TrendsResult,
} from "./contract.ts";

/** Default bound on the distinct ids one report may resolve through the companion. */
export const DEFAULT_MAX_DISTINCT_IDS = 10_000;

/** A person a report reads (retention's first-seen cohort), keyed by its unit. */
export interface UnitPerson {
  /** The person's unit (see {@link ReportUnits.unitOf}). */
  id: string;
  firstSeen: number;
}

/**
 * The person each distinct id of one report counts for. Units are distinct ids: a person counts
 * as the smallest of its ids in the report (by code unit), an id with no person as itself (the
 * reference rule), so only the other ids of multi-id persons need a mapping.
 */
export interface ReportUnits {
  /** Distinct id → unit, for the ids whose unit is another id. */
  readonly aliases: ReadonlyMap<string, string>;
  /** The unit an event of `distinctId` counts for. */
  unitOf(distinctId: string): string;
  /** The persons of the report's ids with their `firstSeen` (one companion read per person). */
  persons(): Promise<UnitPerson[]>;
}

/** Resolves a report's distinct ids through the companion (bounded by `maxDistinctIds`). */
export interface CompanionIdentity {
  /** Most distinct ids one report may resolve; a backend reads at most this many plus one. */
  readonly maxDistinctIds: number;
  /** The units of `distinctIds` (`ReportLimitError` when there are more than `maxDistinctIds`). */
  units(project: string, distinctIds: readonly string[]): Promise<ReportUnits>;
}

/**
 * The write-optimized half of a companion store: events and reports, no identity tables.
 * Queries arrive validated; a person filter arrives as that person's distinct ids.
 */
export interface CompanionBackend {
  /** The backend's flags (merged over the defaults; `identity` is always `"companion"`). */
  readonly capabilities: Partial<EventStoreCapabilities>;
  /** Check or create the backend's tables / data sources. */
  migrate(): Promise<void>;
  /** Write events (idempotent by `(project, messageId)` when `capabilities.dedupe`). */
  insertEvents(events: readonly StoredEvent[]): Promise<InsertResult>;
  /** `events()`; `distinctIds` (non-null) restricts to a person's ids (a timeline). */
  events(q: NormalizedEventList, distinctIds: readonly string[] | null): Promise<Page<StoredEvent>>;
  /** `exportEvents()`; `distinctIds` as in `events`. */
  exportEvents(
    q: NormalizedExport,
    distinctIds: readonly string[] | null,
  ): AsyncIterable<StoredEvent>;
  trends(q: NormalizedTrends, identity: CompanionIdentity): Promise<TrendsResult>;
  /** Present when `capabilities.funnels`. */
  funnel?(q: NormalizedFunnel, identity: CompanionIdentity): Promise<FunnelResult>;
  /** Present when `capabilities.retention`. */
  retention?(q: NormalizedRetention, identity: CompanionIdentity): Promise<RetentionResult>;
  /** Present when `capabilities.paths` (ADR 0016). */
  paths?(q: NormalizedPaths, identity: CompanionIdentity): Promise<PathsResult>;
  eventNames(project: string): Promise<EventNameStat[]>;
  propertyKeys(project: string, event?: string, groupId?: string): Promise<string[]>;
  /**
   * Erase the events of `distinctIds` (`null`: every event of the project) and return how many
   * there were. Absent on append-only backends (`capabilities.deletes: false`).
   */
  deleteEvents?(project: string, distinctIds: readonly string[] | null): Promise<number>;
  close?(): Promise<void>;
}

/** Options for {@link createCompanionEventStore}. */
export interface CompanionEventStoreOptions {
  /** Keeps persons, identities and groups: any store with native identity. */
  companion: EventStore;
  /** Most distinct ids one report resolves through the companion. Default 10 000. */
  maxDistinctIds?: number;
  /** Override capability flags. */
  capabilities?: Partial<EventStoreCapabilities>;
}

const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Map `items` with at most `limit` calls in flight. */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (x: T) => Promise<R>) {
  const out: R[] = Array.from({ length: items.length });
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < items.length; i = next++) out[i] = await fn(items[i]!);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** The {@link CompanionIdentity} over `companion`. */
export function companionIdentity(
  companion: EventStore,
  maxDistinctIds = DEFAULT_MAX_DISTINCT_IDS,
): CompanionIdentity {
  if (!Number.isSafeInteger(maxDistinctIds) || maxDistinctIds < 1) {
    throw new Error("maxDistinctIds must be a positive integer");
  }
  return {
    maxDistinctIds,
    async units(project, distinctIds) {
      const ids = [...new Set(distinctIds)];
      if (ids.length > maxDistinctIds) {
        throw new ReportLimitError(
          `The report involves more than ${maxDistinctIds} distinct ids (the companion store resolves at most maxDistinctIds per report): narrow the range or raise maxDistinctIds`,
        );
      }
      const resolved =
        ids.length === 0 ? new Map<string, string>() : await companion.resolve(project, ids);
      const unitOfPerson = new Map<string, string>();
      for (const [id, person] of resolved) {
        const unit = unitOfPerson.get(person);
        if (unit === undefined || cmpStr(id, unit) < 0) unitOfPerson.set(person, id);
      }
      const aliases = new Map<string, string>();
      for (const [id, person] of resolved) {
        const unit = unitOfPerson.get(person)!;
        if (unit !== id) aliases.set(id, unit);
      }
      return {
        aliases,
        unitOf: (id) => aliases.get(id) ?? id,
        async persons() {
          const people = [...unitOfPerson.entries()];
          const rows = await mapLimit(people, 16, ([person]) =>
            companion.getPerson(project, person),
          );
          const out: UnitPerson[] = [];
          rows.forEach((p, i) => {
            if (p) out.push({ id: people[i]![1], firstSeen: p.firstSeen });
          });
          return out;
        },
      };
    },
  };
}

/**
 * Join a write-optimized {@link CompanionBackend} and a companion {@link EventStore} into one
 * `EventStore` (`capabilities.identity: "companion"`). The store-specific factories
 * (`createTinybirdEventStore`, `createAnalyticsEngineEventStore`) call it; use it directly to
 * put your own backend behind the port.
 */
export function createCompanionEventStore(
  backend: CompanionBackend,
  options: CompanionEventStoreOptions,
): EventStore {
  const companion = options.companion;
  if (companion.capabilities.identity === "companion") {
    throw new Error("The companion store must keep identities itself (capabilities.identity)");
  }
  const identity = companionIdentity(companion, options.maxDistinctIds);
  const locks = companion.capabilities.identityLocks === true && !!companion.withProjectLock;
  const capabilities: EventStoreCapabilities = {
    ...DEFAULT_CAPABILITIES,
    rollups: false,
    ...backend.capabilities,
    ...options.capabilities,
    parquet: false,
    identity: "companion",
    identityLocks: locks,
    // events and identities live in two stores: a lock can't roll both back
    transactions: false,
    paths: (backend.capabilities.paths ?? false) && !!backend.paths,
    // cohort membership reads person traits and events together: not across two stores
    cohorts: false,
  };

  function build(ids: EventStore): EventStore {
    const personIds = async (project: string, personId: string | null) => {
      if (personId === null) return null;
      return (await ids.getPerson(project, personId))?.distinctIds ?? [];
    };
    const store: EventStore = {
      capabilities,

      async migrate() {
        await backend.migrate();
        await ids.migrate();
      },

      insertEvents: (events) => backend.insertEvents(events),

      resolve: (project, distinctIds) => ids.resolve(project, distinctIds),
      ensurePerson: (project, distinctId, seenAt) => ids.ensurePerson(project, distinctId, seenAt),
      linkIdentity: (project, distinctId, personId) =>
        ids.linkIdentity(project, distinctId, personId),
      mergePersons: (project, from, into) => ids.mergePersons(project, from, into),
      updatePerson: (project, personId, patch) => ids.updatePerson(project, personId, patch),
      getPerson: (project, personId) => ids.getPerson(project, personId),
      listPersons: (query) => ids.listPersons(query),
      upsertGroup: (project, groupId, patch) => ids.upsertGroup(project, groupId, patch),
      addGroupMember: (project, groupId, personId, seenAt) =>
        ids.addGroupMember(project, groupId, personId, seenAt),
      currentGroup: (project, personId) => ids.currentGroup(project, personId),
      getGroup: (project, groupId) => ids.getGroup(project, groupId),
      listGroups: (query) => ids.listGroups(query),

      async events(query) {
        const q = normalizeEventList(query);
        return backend.events(q, await personIds(q.project, q.personId));
      },

      trends: (query) => backend.trends(validateTrends(query, capabilities), identity),

      async funnel(query) {
        if (!capabilities.funnels || !backend.funnel) {
          throw new UnsupportedError("This event store has no funnels");
        }
        return backend.funnel(validateFunnel(query, capabilities), identity);
      },

      async retention(query) {
        if (!capabilities.retention || !backend.retention) {
          throw new UnsupportedError("This event store has no retention");
        }
        return backend.retention(validateRetention(query, capabilities), identity);
      },

      async paths(query) {
        if (!capabilities.paths || !backend.paths) {
          throw new UnsupportedError("This event store has no paths");
        }
        return backend.paths(validatePaths(query, capabilities), identity);
      },

      eventNames: (project) => backend.eventNames(project),
      propertyKeys: (project, event, groupId) => backend.propertyKeys(project, event, groupId),

      async deletePerson(project, personId) {
        if (capabilities.deletes === false || !backend.deleteEvents) {
          throw new UnsupportedError(
            "This event store can't erase events (append-only): deletePerson is unsupported",
          );
        }
        const distinctIds = (await personIds(project, personId)) ?? [];
        // events first: if the erase fails, the identities still find them for a retry
        const events = distinctIds.length ? await backend.deleteEvents(project, distinctIds) : 0;
        const result = await ids.deletePerson(project, personId);
        return { events, identities: result.identities };
      },

      exportEvents(query) {
        const q = normalizeExport(query);
        return (async function* () {
          yield* backend.exportEvents(q, await personIds(q.project, q.personId));
        })();
      },

      async deleteProject(project) {
        if (capabilities.deletes !== false && backend.deleteEvents) {
          await backend.deleteEvents(project, null);
        }
        await ids.deleteProject(project);
      },

      async close() {
        await backend.close?.();
        await ids.close?.();
      },
    };
    if (locks) {
      store.withProjectLock = (project, fn) =>
        ids.withProjectLock!(project, (view) => fn(build(view)));
    }
    return store;
  }

  return build(companion);
}

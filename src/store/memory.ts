/**
 * The in-memory event store: plain arrays and maps, every report computed by the reference
 * implementation (`src/reports/reference.ts`). It is the specification the SQL stores are tested
 * against, and a fine store for tests, demos and small single-process apps (nothing persists).
 *
 * @module
 */

import {
  ACTIVITY_TYPES,
  type GroupSummary,
  type PersonSummary,
  type StoredEvent,
} from "../schema.ts";
import { compareKeyset, decodeCursor, encodeCursor, type Keyset } from "../reports/cursor.ts";
import { listLimit, normalizeEventList, normalizeExport } from "../reports/list.ts";
import {
  referenceEvents,
  referenceExport,
  referenceFunnel,
  referencePaths,
  referenceRetention,
  referenceTrends,
  type ReportData,
} from "../reports/reference.ts";
import {
  cohortMemberSet,
  normalizeCohortFilter,
  normalizeCohortMembers,
  referenceCohortMembers,
} from "../reports/cohorts.ts";
import { dayStart } from "../reports/time.ts";
import {
  ANY_EVENT,
  validateFunnel,
  validatePaths,
  validateRetention,
  validateTrends,
  type NormalizedTrends,
} from "../reports/validate.ts";
import {
  DEFAULT_CAPABILITIES,
  type DeletePersonResult,
  type EventNameStat,
  type EventStore,
  type EventStoreCapabilities,
  type FunnelQuery,
  type FunnelResult,
  type Group,
  type GroupListQuery,
  type GroupPatch,
  type InsertResult,
  type JsonObject,
  type Page,
  type Person,
  type PathsQuery,
  type PathsResult,
  type PersonListQuery,
  type PersonPatch,
  type RetentionQuery,
  type RetentionResult,
  type TrendsQuery,
  type TrendsResult,
} from "./contract.ts";
import {
  activityTypeOf,
  canUseRollups,
  compareEventNames,
  EVENT_NAME_WINDOW_MS,
  newPersonId,
  NON_ACTIVITY_EVENTS,
  PROPERTY_KEY_SAMPLE,
  REPORTS_0_2,
} from "./shared.ts";

/** Options for {@link createMemoryEventStore}. */
export interface MemoryEventStoreOptions {
  /** Override capability flags (e.g. `{ rollups: false }`). */
  capabilities?: Partial<EventStoreCapabilities>;
  /** New person ids. Default: {@link newPersonId}. */
  generateId?: () => string;
  /** Clock for identity `createdAt` ordering. Default `Date.now`. */
  now?: () => number;
}

interface PersonRow {
  id: string;
  traits: JsonObject;
  identified: boolean;
  firstSeen: number;
  lastSeen: number;
}

interface IdentityRow {
  personId: string;
  createdAt: number;
}

interface GroupRow {
  id: string;
  traits: JsonObject;
  firstSeen: number;
  lastSeen: number;
}

interface MemberRow {
  firstSeen: number;
  lastSeen: number;
}

interface ProjectState {
  events: StoredEvent[];
  messageIds: Set<string>;
  identities: Map<string, IdentityRow>;
  persons: Map<string, PersonRow>;
  groups: Map<string, GroupRow>;
  /** groupId → personId → membership. */
  members: Map<string, Map<string, MemberRow>>;
  /** `${dayStartMs}\u0000${event}` → count. */
  rollups: Map<string, number>;
}

const clone = <T>(v: T): T => structuredClone(v);

const rollupKey = (day: number, event: string): string => `${day}\u0000${event}`;

/** Whether an inserted event counts in the daily rollups. */
const countsInRollups = (e: StoredEvent): boolean => !e.bot && ACTIVITY_TYPES.includes(e.type);

/**
 * Create an in-memory {@link EventStore}.
 *
 * @example
 * ```ts
 * import { createMemoryEventStore } from "@xtandard/events/store/memory";
 *
 * const store = createMemoryEventStore();
 * await store.insertEvents([event]);
 * ```
 */
export function createMemoryEventStore(options: MemoryEventStoreOptions = {}): EventStore {
  const capabilities: EventStoreCapabilities = {
    ...DEFAULT_CAPABILITIES,
    timeZones: true,
    ...REPORTS_0_2,
    ...options.capabilities,
  };
  const newId = options.generateId ?? newPersonId;
  const now = options.now ?? Date.now;
  const projects = new Map<string, ProjectState>();

  const state = (project: string): ProjectState => {
    let s = projects.get(project);
    if (!s) {
      s = {
        events: [],
        messageIds: new Set(),
        identities: new Map(),
        persons: new Map(),
        groups: new Map(),
        members: new Map(),
        rollups: new Map(),
      };
      projects.set(project, s);
    }
    return s;
  };

  const reportData = (s: ProjectState): ReportData => ({
    events: s.events,
    personOf: (d) => s.identities.get(d)?.personId,
    persons: [...s.persons.values()],
    inGroup: (personId, groupId) => s.members.get(groupId)?.has(personId) ?? false,
  });

  const distinctIdsOf = (s: ProjectState, personId: string): string[] =>
    [...s.identities.entries()]
      .filter(([, row]) => row.personId === personId)
      .sort((a, b) => a[1].createdAt - b[1].createdAt || (a[0] < b[0] ? -1 : 1))
      .map(([d]) => d);

  const groupsOf = (s: ProjectState, personId: string): string[] =>
    [...s.members.entries()]
      .flatMap(([g, m]) => {
        const row = m.get(personId);
        return row ? [{ g, lastSeen: row.lastSeen }] : [];
      })
      .sort((a, b) => b.lastSeen - a.lastSeen || (a.g < b.g ? -1 : 1))
      .map((x) => x.g);

  const toPerson = (project: string, s: ProjectState, p: PersonRow): Person => ({
    id: p.id,
    project,
    distinctIds: distinctIdsOf(s, p.id),
    traits: clone(p.traits),
    identified: p.identified,
    firstSeen: p.firstSeen,
    lastSeen: p.lastSeen,
    groups: groupsOf(s, p.id),
  });

  const toGroup = (project: string, s: ProjectState, g: GroupRow): Group => ({
    id: g.id,
    project,
    traits: clone(g.traits),
    firstSeen: g.firstSeen,
    lastSeen: g.lastSeen,
    memberCount: s.members.get(g.id)?.size ?? 0,
  });

  /** Keyset-page rows sorted by `(lastSeen desc, id desc)`. */
  function pageByLastSeen<T extends { id: string; lastSeen: number }>(
    rows: T[],
    cursor: string | undefined,
    limit: number,
  ): { items: T[]; next: string | null } {
    const key = (r: T): Keyset => [r.lastSeen, r.id];
    rows.sort((a, b) => compareKeyset(key(b), key(a)));
    const c = cursor ? decodeCursor(cursor) : null;
    const after = c ? rows.filter((r) => compareKeyset(key(r), c) < 0) : rows;
    const items = after.slice(0, limit);
    const last = items.at(-1);
    return { items, next: after.length > limit && last ? encodeCursor(key(last)) : null };
  }

  function trendsFromRollups(q: NormalizedTrends, s: ProjectState): TrendsResult {
    // rollups are UTC days: only a UTC grid reaches here (canUseRollups)
    const { grid } = q;
    const lines = q.series.map((series, index) => {
      const values = Array.from({ length: grid.count }, () => 0);
      let total = 0;
      for (const [key, count] of s.rollups) {
        const sep = key.indexOf("\u0000");
        const day = Number(key.slice(0, sep));
        const event = key.slice(sep + 1);
        if (day < q.from || day >= q.to) continue;
        if (series.event !== ANY_EVENT && event !== series.event) continue;
        values[grid.indexOf(day)]! += count;
        total += count;
      }
      return {
        series: index,
        label: series.label,
        buckets: values.map((value, i) => ({ at: grid.labels[i]!, value })),
        total,
      };
    });
    return { lines, fromRollups: true };
  }

  const store: EventStore = {
    capabilities,

    async migrate() {},

    async insertEvents(events): Promise<InsertResult> {
      const inserted: string[] = [];
      const duplicates: string[] = [];
      for (const e of events) {
        const s = state(e.project);
        if (s.messageIds.has(e.messageId)) {
          duplicates.push(e.messageId);
          continue;
        }
        s.messageIds.add(e.messageId);
        s.events.push(clone(e));
        inserted.push(e.messageId);
        if (capabilities.rollups && countsInRollups(e)) {
          const k = rollupKey(dayStart(e.timestamp), e.event);
          s.rollups.set(k, (s.rollups.get(k) ?? 0) + 1);
        }
      }
      return { inserted, duplicates };
    },

    async resolve(project, distinctIds) {
      const s = projects.get(project);
      const out = new Map<string, string>();
      if (!s) return out;
      for (const d of distinctIds) {
        const row = s.identities.get(d);
        if (row) out.set(d, row.personId);
      }
      return out;
    },

    async ensurePerson(project, distinctId, seenAt) {
      const s = state(project);
      const existing = s.identities.get(distinctId);
      if (existing) return { personId: existing.personId, created: false };
      const id = newId();
      s.persons.set(id, { id, traits: {}, identified: false, firstSeen: seenAt, lastSeen: seenAt });
      s.identities.set(distinctId, { personId: id, createdAt: now() });
      return { personId: id, created: true };
    },

    async linkIdentity(project, distinctId, personId) {
      const s = state(project);
      const row = s.identities.get(distinctId);
      const previous = row?.personId;
      if (row) row.personId = personId;
      else s.identities.set(distinctId, { personId, createdAt: now() });
      // Re-pointing the last id of another person leaves it empty: delete it (and memberships).
      if (previous === undefined || previous === personId) return;
      for (const r of s.identities.values()) if (r.personId === previous) return;
      s.persons.delete(previous);
      for (const m of s.members.values()) m.delete(previous);
    },

    async mergePersons(project, from, into) {
      if (from === into) return;
      const s = projects.get(project);
      if (!s) return;
      for (const row of s.identities.values()) if (row.personId === from) row.personId = into;
      for (const m of s.members.values()) {
        const src = m.get(from);
        if (!src) continue;
        const dst = m.get(into);
        m.set(
          into,
          dst
            ? {
                firstSeen: Math.min(dst.firstSeen, src.firstSeen),
                lastSeen: Math.max(dst.lastSeen, src.lastSeen),
              }
            : src,
        );
        m.delete(from);
      }
      const f = s.persons.get(from);
      if (!f) return;
      const t = s.persons.get(into);
      s.persons.set(
        into,
        t
          ? {
              id: into,
              traits: { ...f.traits, ...t.traits },
              identified: t.identified || f.identified,
              firstSeen: Math.min(t.firstSeen, f.firstSeen),
              lastSeen: Math.max(t.lastSeen, f.lastSeen),
            }
          : { ...f, id: into },
      );
      s.persons.delete(from);
    },

    async updatePerson(project, personId, patch: PersonPatch) {
      const p = projects.get(project)?.persons.get(personId);
      if (!p) return;
      if (patch.setOnce) {
        for (const [k, v] of Object.entries(patch.setOnce))
          if (!(k in p.traits)) p.traits[k] = clone(v);
      }
      if (patch.set) Object.assign(p.traits, clone(patch.set));
      if (patch.seenAt !== undefined) {
        p.firstSeen = Math.min(p.firstSeen, patch.seenAt);
        p.lastSeen = Math.max(p.lastSeen, patch.seenAt);
      }
      if (patch.identified !== undefined) p.identified = patch.identified;
    },

    async getPerson(project, personId) {
      const s = projects.get(project);
      const p = s?.persons.get(personId);
      return s && p ? toPerson(project, s, p) : null;
    },

    async listPersons(q: PersonListQuery): Promise<Page<PersonSummary>> {
      const limit = listLimit(q.limit);
      const s = projects.get(q.project);
      if (!s) return { items: [], next: null };
      const needle = q.search?.toLowerCase();
      const members = q.groupId === undefined ? null : (s.members.get(q.groupId) ?? new Map());
      const rows = [...s.persons.values()].filter((p) => {
        if (members && !members.has(p.id)) return false;
        if (!needle) return true;
        const hit = (v: unknown) => typeof v === "string" && v.toLowerCase().includes(needle);
        return (
          hit(p.traits.email) || hit(p.traits.name) || distinctIdsOf(s, p.id).some((d) => hit(d))
        );
      });
      const page = pageByLastSeen(rows, q.cursor, limit);
      return { items: page.items.map((p) => toPerson(q.project, s, p)), next: page.next };
    },

    async upsertGroup(project, groupId, patch: GroupPatch) {
      const s = state(project);
      let g = s.groups.get(groupId);
      const seen = patch.seenAt;
      if (!g) {
        const t = seen ?? now();
        g = { id: groupId, traits: {}, firstSeen: t, lastSeen: t };
        s.groups.set(groupId, g);
      } else if (seen !== undefined) {
        g.firstSeen = Math.min(g.firstSeen, seen);
        g.lastSeen = Math.max(g.lastSeen, seen);
      }
      if (patch.set) Object.assign(g.traits, clone(patch.set));
    },

    async addGroupMember(project, groupId, personId, seenAt) {
      const s = state(project);
      if (!s.groups.has(groupId)) {
        s.groups.set(groupId, { id: groupId, traits: {}, firstSeen: seenAt, lastSeen: seenAt });
      }
      let m = s.members.get(groupId);
      if (!m) s.members.set(groupId, (m = new Map()));
      const row = m.get(personId);
      if (row) {
        row.firstSeen = Math.min(row.firstSeen, seenAt);
        row.lastSeen = Math.max(row.lastSeen, seenAt);
      } else m.set(personId, { firstSeen: seenAt, lastSeen: seenAt });
    },

    async currentGroup(project, personId) {
      const s = projects.get(project);
      return s ? (groupsOf(s, personId)[0] ?? null) : null;
    },

    async getGroup(project, groupId) {
      const s = projects.get(project);
      const g = s?.groups.get(groupId);
      return s && g ? toGroup(project, s, g) : null;
    },

    async listGroups(q: GroupListQuery): Promise<Page<GroupSummary>> {
      const limit = listLimit(q.limit);
      const s = projects.get(q.project);
      if (!s) return { items: [], next: null };
      const needle = q.search?.toLowerCase();
      const hit = (v: unknown) =>
        needle === undefined || (typeof v === "string" && v.toLowerCase().includes(needle));
      const rows = [...s.groups.values()].filter((g) => !needle || hit(g.id) || hit(g.traits.name));
      const page = pageByLastSeen(rows, q.cursor, limit);
      return { items: page.items.map((g) => toGroup(q.project, s, g)), next: page.next };
    },

    async events(query) {
      const q = normalizeEventList(query);
      const s = projects.get(q.project);
      return referenceEvents(q, {
        events: (s?.events ?? []).map(clone),
        personOf: (d) => s?.identities.get(d)?.personId,
      });
    },

    async trends(query: TrendsQuery): Promise<TrendsResult> {
      const q = validateTrends(query, capabilities);
      const s = state(q.project);
      if (capabilities.rollups && canUseRollups(q)) return trendsFromRollups(q, s);
      return referenceTrends(q, reportData(s));
    },

    async funnel(query: FunnelQuery): Promise<FunnelResult> {
      const q = validateFunnel(query, capabilities);
      return referenceFunnel(q, reportData(state(q.project)));
    },

    async retention(query: RetentionQuery): Promise<RetentionResult> {
      const q = validateRetention(query, capabilities);
      return referenceRetention(q, reportData(state(q.project)));
    },

    async paths(query: PathsQuery): Promise<PathsResult> {
      const q = validatePaths(query, capabilities);
      return referencePaths(q, reportData(state(q.project)));
    },

    async cohortMembers(project, filter, options) {
      const f = normalizeCohortFilter(filter, capabilities.maxRangeDays);
      const q = normalizeCohortMembers(options, now());
      return referenceCohortMembers(f, q, reportData(state(project)));
    },

    async cohortCount(project, filter, options) {
      const f = normalizeCohortFilter(filter, capabilities.maxRangeDays);
      const q = normalizeCohortMembers(options, now());
      const data = reportData(state(project));
      let n = 0;
      for (const id of cohortMemberSet(f, q.asOf, data)) {
        if (q.groupId === null || data.inGroup!(id, q.groupId)) n++;
      }
      return n;
    },

    async eventNames(project): Promise<EventNameStat[]> {
      const s = projects.get(project);
      if (!s) return [];
      const stats = new Map<string, EventNameStat>();
      if (capabilities.rollups) {
        for (const [key, count] of s.rollups) {
          if (count <= 0) continue;
          const sep = key.indexOf("\u0000");
          const day = Number(key.slice(0, sep));
          const event = key.slice(sep + 1);
          const cur = stats.get(event);
          if (cur) {
            cur.count += count;
            cur.lastSeen = Math.max(cur.lastSeen, day);
          } else stats.set(event, { event, type: activityTypeOf(event), count, lastSeen: day });
        }
      }
      // The bounded scan: the window up to the latest non-bot event.
      let latest = -Infinity;
      for (const e of s.events) if (!e.bot && e.timestamp > latest) latest = e.timestamp;
      const since = latest - EVENT_NAME_WINDOW_MS;
      for (const e of s.events) {
        if (e.bot || e.timestamp < since) continue;
        if (capabilities.rollups && !NON_ACTIVITY_EVENTS.includes(e.event)) continue;
        const key = `${e.type}\u0000${e.event}\u0000scan`;
        const cur = stats.get(key);
        if (cur) {
          cur.count++;
          cur.lastSeen = Math.max(cur.lastSeen, e.timestamp);
        } else stats.set(key, { event: e.event, type: e.type, count: 1, lastSeen: e.timestamp });
      }
      return [...stats.values()].sort(compareEventNames);
    },

    async propertyKeys(project, event, groupId) {
      const s = projects.get(project);
      if (!s) return [];
      const sample = s.events
        .filter(
          (e) =>
            !e.bot &&
            (event === undefined || e.event === event) &&
            (groupId === undefined || e.groupId === groupId),
        )
        .sort((a, b) => compareKeyset([b.timestamp, b.id], [a.timestamp, a.id]))
        .slice(0, PROPERTY_KEY_SAMPLE);
      const keys = new Set<string>();
      for (const e of sample) for (const k of Object.keys(e.properties ?? {})) keys.add(k);
      return [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    },

    async deletePerson(project, personId): Promise<DeletePersonResult> {
      const s = projects.get(project);
      if (!s) return { events: 0, identities: 0 };
      const ids = new Set(distinctIdsOf(s, personId));
      let removed = 0;
      s.events = s.events.filter((e) => {
        if (!ids.has(e.distinctId)) return true;
        removed++;
        s.messageIds.delete(e.messageId);
        if (capabilities.rollups && countsInRollups(e)) {
          const k = rollupKey(dayStart(e.timestamp), e.event);
          const n = (s.rollups.get(k) ?? 0) - 1;
          if (n > 0) s.rollups.set(k, n);
          else s.rollups.delete(k);
        }
        return false;
      });
      for (const d of ids) s.identities.delete(d);
      for (const m of s.members.values()) m.delete(personId);
      s.persons.delete(personId);
      return { events: removed, identities: ids.size };
    },

    exportEvents(query) {
      const q = normalizeExport(query);
      const s = projects.get(q.project);
      const rows = referenceExport(q, {
        events: s?.events ?? [],
        personOf: (d) => s?.identities.get(d)?.personId,
      });
      return (async function* () {
        for (const e of rows) yield clone(e);
      })();
    },

    async deleteProject(project) {
      projects.delete(project);
    },

    async close() {},
  };
  return store;
}

/**
 * Audit bridge (ADR 0010): record identity merges, data-rights operations (GDPR erase / access)
 * and config writes into `@xtandard/audit` (or anything with a compatible `record`) as
 * `events.person_merged`, `events.person_merge_refused`, `events.person_deleted`,
 * `events.person_exported`, `events.project_created` / `_updated` / `_deleted` and
 * `events.key_created` / `events.key_revoked`.
 *
 * Ingest is not audited (it is the data, not an admin action): use the webhooks bridge or your
 * own `after("ingest")` hook for that. Write keys are masked (`wk_a1b2…`) — an audit log is not
 * a place for credentials.
 *
 * The `audit` parameter is structural ({@link AuditRecorderLike}); this module imports nothing
 * from `@xtandard/audit`, so installing events never pulls it in.
 *
 * @example
 * ```ts
 * import { createAuditCore } from "@xtandard/audit";
 * import { auditHooks } from "@xtandard/events/bridges/audit";
 *
 * const audit = createAuditCore({ storage });
 * const events = createEvents({ store, hooks: auditHooks(audit, { tenant: "acme" }) });
 * // events.persons.delete(…) → audit event "events.person_deleted"
 * ```
 *
 * @module bridges/audit
 */

import type { Actor } from "@xtandard/kit/util/core";
import type { AfterEvent, AfterEventType, EventsHooks } from "../hooks/contract.ts";
import { EVENT_NAMES, maskKey, toJson } from "./events.ts";

/** A JSON value (structural subset of `@xtandard/audit`'s metadata values). */
export type AuditJsonValue =
  | string
  | number
  | boolean
  | null
  | AuditJsonValue[]
  | { [key: string]: AuditJsonValue };

/** An audit actor (structural subset of `@xtandard/audit`'s `AuditActor`). */
export interface AuditActorLike {
  id: string;
  type?: string;
  name?: string;
  email?: string;
}

/** An audit target (structural subset of `@xtandard/audit`'s `AuditTarget`). */
export interface AuditTargetLike {
  type: string;
  id: string;
  name?: string;
}

/** What the bridge passes to `audit.record` (structural subset of `@xtandard/audit`'s `RecordInput`). */
export interface AuditRecordInputLike {
  tenant?: string;
  action: string;
  occurredAt?: string;
  actor?: AuditActorLike;
  targets?: AuditTargetLike[];
  metadata?: { [key: string]: AuditJsonValue };
  description?: string;
}

/**
 * Anything with an `@xtandard/audit`-compatible `record`. The parameter is `never` so a typed
 * `AuditCore<typeof actions>` (whose `record` only accepts its catalog's actions) is assignable;
 * the bridge passes an {@link AuditRecordInputLike} whose actions are in
 * {@link EVENTS_AUDIT_ACTIONS} — merge that into your catalog.
 */
export interface AuditRecorderLike {
  record(input: never): unknown;
}

/** The actor recorded for changes no operator made (merges during ingest, unattributed calls). */
export const SYSTEM_ACTOR: Readonly<AuditActorLike> = { id: "system:events", type: "system" };

/** The `after` hook types the audit bridge records (every type but `ingest`). */
export type AuditedEventType = Exclude<AfterEventType, "ingest">;

/** Every type {@link auditHooks} records by default. */
export const AUDITED_EVENT_TYPES: readonly AuditedEventType[] = [
  "person.merge",
  "person.merge_refused",
  "person.delete",
  "person.export",
  "project.create",
  "project.update",
  "project.delete",
  "key.create",
  "key.revoke",
  "cohort.create",
  "cohort.update",
  "cohort.delete",
];

/**
 * One action of the audit bridge, shaped like `@xtandard/audit`'s `ActionSpec` (structurally
 * compatible, so it goes straight into `defineActions`). No metadata validator: the metadata is
 * a compact JSON summary.
 */
export interface EventsAuditActionSpec {
  description: string;
  group: string;
  /** Target types the action carries. */
  targets: string[];
}

const ACTION_SPECS: Readonly<Record<AuditedEventType, Omit<EventsAuditActionSpec, "group">>> = {
  "person.merge": { description: "Two persons were merged", targets: ["person"] },
  "person.merge_refused": {
    description: "A merge of two identified persons was refused",
    targets: ["person"],
  },
  "person.delete": { description: "A person was erased (GDPR)", targets: ["person"] },
  "person.export": { description: "A person's data was exported (GDPR)", targets: ["person"] },
  "project.create": { description: "A project was created", targets: ["project"] },
  "project.update": { description: "A project was updated", targets: ["project"] },
  "project.delete": {
    description: "A project and all its data were deleted",
    targets: ["project"],
  },
  "key.create": { description: "A write key was created", targets: ["project", "write_key"] },
  "key.revoke": { description: "A write key was revoked", targets: ["project", "write_key"] },
  "cohort.create": { description: "A saved cohort was created", targets: ["project", "cohort"] },
  "cohort.update": { description: "A saved cohort was updated", targets: ["project", "cohort"] },
  "cohort.delete": { description: "A saved cohort was deleted", targets: ["project", "cohort"] },
};

/** The action names the audit bridge emits with the default `events.` prefix. */
export type EventsAuditAction = `events.${(typeof EVENT_NAMES)[AuditedEventType]}`;

/**
 * The audit bridge's action catalog for a given prefix (default `"events."`, the bridge's default):
 * merge it into your `defineActions` catalog so the bridge's events are accepted.
 *
 * ```ts
 * const actions = defineActions({ ...mine, ...eventsAuditActions("analytics.") });
 * ```
 */
export function eventsAuditActions(prefix = "events."): Record<string, EventsAuditActionSpec> {
  const out: Record<string, EventsAuditActionSpec> = {};
  for (const type of Object.keys(ACTION_SPECS) as AuditedEventType[]) {
    out[`${prefix}${EVENT_NAMES[type]}`] = { ...ACTION_SPECS[type], group: "Analytics" };
  }
  return out;
}

/**
 * Every action the audit bridge can emit (default prefix), for `@xtandard/audit`'s
 * `defineActions({ ...mine, ...EVENTS_AUDIT_ACTIONS })`.
 */
export const EVENTS_AUDIT_ACTIONS = eventsAuditActions() as Readonly<
  Record<EventsAuditAction, EventsAuditActionSpec>
>;

/** An `after` event the audit bridge records. */
export type AuditedEvent = Exclude<AfterEvent, { type: "ingest" }>;

/** Options for {@link auditHooks}. */
export interface AuditHooksOptions {
  /**
   * Tenant for every event, or per event (e.g. `(e) => projectOf(e)` to keep one log per
   * project). Omit to use the audit log's ambient context tenant.
   */
  tenant?: string | ((event: AuditedEvent) => string | undefined);
  /** Action prefix. Default `"events."` (→ `events.person_deleted`). */
  actionPrefix?: string;
  /** Only record these hook event types. Default: {@link AUDITED_EVENT_TYPES}. */
  events?: readonly AuditedEventType[];
  /**
   * The actor of changes without an operator (identity merges during ingest, calls without
   * `{ actor }`): `@xtandard/audit` rejects actor-less events. Default {@link SYSTEM_ACTOR}
   * (`{ id: "system:events", type: "system" }`); `false` leaves the actor out.
   */
  systemActor?: AuditActorLike | false;
}

const actorOf = (actor: Actor | null): AuditActorLike | undefined => {
  if (!actor) return undefined;
  const out: AuditActorLike = { id: actor.id };
  if (actor.type) out.type = actor.type;
  if (actor.name) out.name = actor.name;
  if (actor.email) out.email = actor.email;
  return out;
};

/** Targets, metadata and a one-line description for an event. */
function describe(event: AuditedEvent): {
  targets: AuditTargetLike[];
  metadata: { [key: string]: AuditJsonValue };
  description: string;
} {
  switch (event.type) {
    case "person.merge":
    case "person.merge_refused": {
      const merged = event.type === "person.merge";
      return {
        targets: [
          { type: "person", id: event.into },
          { type: "person", id: event.from },
        ],
        metadata: toJson({
          project: event.project,
          from: event.from,
          into: event.into,
          reason: event.reason,
          distinctIds: event.distinctIds,
        }),
        description: merged
          ? `Merged person ${event.from} into ${event.into} (${event.reason})`
          : `Refused to merge person ${event.from} into ${event.into} (${event.reason})`,
      };
    }
    case "person.delete":
      return {
        targets: [{ type: "person", id: event.personId }],
        metadata: toJson({ project: event.project, ...event.result }),
        description: `Erased person ${event.personId}: ${event.result.events} events, ${event.result.identities} identities`,
      };
    case "person.export":
      return {
        targets: [{ type: "person", id: event.personId }],
        metadata: toJson({ project: event.project, events: event.events }),
        description: `Exported person ${event.personId}: ${event.events} events`,
      };
    case "project.create":
    case "project.update":
    case "project.delete": {
      const p = event.project;
      const verb = {
        "project.create": "Created",
        "project.update": "Updated",
        "project.delete": "Deleted",
      }[event.type];
      const metadata: Record<string, unknown> = {
        project: p.id,
        name: p.name,
        ipMode: p.ipMode,
        botMode: p.botMode,
      };
      if (event.type === "project.update") {
        const prev = event.previous;
        metadata.changed = (["name", "ipMode", "botMode"] as const).filter((k) => prev[k] !== p[k]);
      }
      return {
        targets: [{ type: "project", id: p.id, name: p.name }],
        metadata: toJson(metadata),
        description: `${verb} project ${p.id}`,
      };
    }
    case "key.create":
    case "key.revoke": {
      const k = event.key;
      const masked = maskKey(k.key);
      return {
        targets: [
          { type: "project", id: k.project },
          { type: "write_key", id: masked, name: k.label },
        ],
        metadata: toJson({ project: k.project, key: masked, label: k.label }),
        description: `${event.type === "key.create" ? "Created" : "Revoked"} write key ${masked}${k.label ? ` (${k.label})` : ""}`,
      };
    }
    case "cohort.create":
    case "cohort.update":
    case "cohort.delete": {
      const c = event.cohort;
      const verb = { create: "Created", update: "Updated", delete: "Deleted" } as const;
      return {
        targets: [
          { type: "project", id: event.project },
          { type: "cohort", id: c.id, name: c.name },
        ],
        metadata: toJson({ project: event.project, cohort: c.id, name: c.name }),
        description: `${verb[event.type.slice(7) as keyof typeof verb]} cohort ${c.name}`,
      };
    }
  }
}

/**
 * `after` hooks that record identity merges, GDPR erase / access and project and write-key
 * changes as audit events (`events.person_deleted`, …, the person / project / masked key as
 * targets, a compact metadata summary). Recording errors are isolated by the engine's hook
 * runner (`onHookError`): a failing audit log never undoes an erase.
 */
export function auditHooks(audit: AuditRecorderLike, options: AuditHooksOptions = {}): EventsHooks {
  const prefix = options.actionPrefix ?? "events.";
  const only = new Set<AfterEventType>(options.events ?? AUDITED_EVENT_TYPES);
  return {
    async after(event) {
      if (event.type === "ingest" || !only.has(event.type)) return;
      const { targets, metadata, description } = describe(event);
      const input: AuditRecordInputLike = {
        action: `${prefix}${EVENT_NAMES[event.type]}`,
        occurredAt: event.at,
        targets,
        metadata,
        description,
      };
      const tenant = typeof options.tenant === "function" ? options.tenant(event) : options.tenant;
      if (tenant) input.tenant = tenant;
      const system = options.systemActor === undefined ? SYSTEM_ACTOR : options.systemActor;
      const actor =
        ("actor" in event ? actorOf(event.actor) : undefined) ??
        (system ? { ...system } : undefined);
      if (actor) input.actor = actor;
      await (audit.record as (input: AuditRecordInputLike) => unknown)(input);
    },
  };
}

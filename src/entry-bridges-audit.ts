/**
 * Audit bridge (ADR 0010): `auditHooks(audit)` records identity merges, GDPR erase / access and
 * project and write-key changes into `@xtandard/audit` as `events.person_deleted`,
 * `events.key_revoked`, … — structural types, no runtime dependency.
 *
 * @module bridges/audit
 */
export {
  AUDITED_EVENT_TYPES,
  auditHooks,
  EVENTS_AUDIT_ACTIONS,
  SYSTEM_ACTOR,
  eventsAuditActions,
} from "./bridges/audit.ts";
export type {
  AuditActorLike,
  AuditedEvent,
  AuditedEventType,
  AuditHooksOptions,
  AuditJsonValue,
  AuditRecorderLike,
  AuditRecordInputLike,
  AuditTargetLike,
  EventsAuditAction,
  EventsAuditActionSpec,
} from "./bridges/audit.ts";
export { EVENT_NAMES, maskKey, projectOf, type EventsEventName } from "./bridges/events.ts";

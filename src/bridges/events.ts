/**
 * The public event names the audit and webhooks bridges use (ADR 0010): the engine's `after`
 * hook types mapped to past-tense names that read well in an audit log and a webhooks catalog.
 *
 * @module
 */

import type { AfterEvent, AfterEventType } from "../hooks/contract.ts";

/** A bridged event name (without the `events.` prefix). */
export type EventsEventName =
  | "tracked"
  | "batch"
  | "person_merged"
  | "person_merge_refused"
  | "person_deleted"
  | "person_exported"
  | "project_created"
  | "project_updated"
  | "project_deleted"
  | "key_created"
  | "key_revoked"
  | "cohort_created"
  | "cohort_updated"
  | "cohort_deleted";

/** `after` hook type → bridged event name. `ingest` becomes one `tracked` per stored event. */
export const EVENT_NAMES: Readonly<Record<AfterEventType, EventsEventName>> = {
  ingest: "tracked",
  "person.merge": "person_merged",
  "person.merge_refused": "person_merge_refused",
  "person.delete": "person_deleted",
  "person.export": "person_exported",
  "project.create": "project_created",
  "project.update": "project_updated",
  "project.delete": "project_deleted",
  "key.create": "key_created",
  "key.revoke": "key_revoked",
  "cohort.create": "cohort_created",
  "cohort.update": "cohort_updated",
  "cohort.delete": "cohort_deleted",
};

/** A JSON-safe copy (drops `undefined` fields). */
export const toJson = <T>(value: unknown): T => JSON.parse(JSON.stringify(value)) as T;

/**
 * A write key is a credential: bridges never forward it whole. Keeps the `wk_` prefix and four
 * characters (`wk_a1b2…`), enough to tell keys apart in a log.
 */
export const maskKey = (key: string): string => (key.length > 7 ? `${key.slice(0, 7)}…` : "…");

/** The project an `after` event belongs to. */
export function projectOf(event: AfterEvent): string {
  switch (event.type) {
    case "project.create":
    case "project.update":
    case "project.delete":
      return event.project.id;
    case "key.create":
    case "key.revoke":
      return event.key.project;
    default:
      return event.project;
  }
}

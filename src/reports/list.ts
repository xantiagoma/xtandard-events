/**
 * Event-list (`events()`) and export validation, shared by every store.
 *
 * @module
 */

import { ValidationError } from "@xtandard/kit/util";
import { EVENT_TYPES, type EventType } from "../schema.ts";
import type { EventListQuery, ExportQuery } from "../store/contract.ts";
import { decodeCursor, type Keyset } from "./cursor.ts";
import { compileWhere, type CompiledFilter } from "./fields.ts";
import { toMs } from "./time.ts";

/** Default `events()` page size. */
export const DEFAULT_EVENT_LIMIT = 50;
/** Largest `events()` page size. */
export const MAX_EVENT_LIMIT = 500;

/** A validated {@link EventListQuery}. */
export interface NormalizedEventList {
  project: string;
  personId: string | null;
  groupId: string | null;
  distinctId: string | null;
  events: string[] | null;
  types: EventType[] | null;
  where: CompiledFilter | null;
  from: number | null;
  to: number | null;
  /** Newest-first paging: rows strictly older than this `(timestamp, id)`. */
  cursor: Keyset | null;
  /**
   * Live stream: rows strictly after this `(receivedAt, id)`, oldest first; `"now"` (from
   * `after: ""`) returns no rows and a cursor at the newest row.
   */
  after: Keyset | "now" | null;
  limit: number;
  includeBots: boolean;
}

const invalid = (path: string, message: string): ValidationError =>
  new ValidationError([{ path, message }]);

const optString = (v: unknown, path: string): string | null => {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string" || v === "") throw invalid(path, "must be a non-empty string");
  return v;
};

/** Validate an {@link EventListQuery}. */
export function normalizeEventList(q: EventListQuery): NormalizedEventList {
  if (typeof q?.project !== "string" || q.project === "") throw invalid("project", "is required");
  if (q.cursor !== undefined && q.after !== undefined) {
    throw invalid("after", "cursor and after are mutually exclusive");
  }
  let limit = DEFAULT_EVENT_LIMIT;
  if (q.limit !== undefined) {
    if (typeof q.limit !== "number" || !Number.isInteger(q.limit) || q.limit < 1) {
      throw invalid("limit", "must be a positive integer");
    }
    limit = Math.min(q.limit, MAX_EVENT_LIMIT);
  }
  let events: string[] | null = null;
  if (q.events !== undefined) {
    if (!Array.isArray(q.events) || !q.events.every((e) => typeof e === "string")) {
      throw invalid("events", "must be an array of event names");
    }
    events = [...q.events];
  }
  let types: EventType[] | null = null;
  if (q.types !== undefined) {
    if (!Array.isArray(q.types) || !q.types.every((t) => EVENT_TYPES.includes(t))) {
      throw invalid("types", `must be an array of ${EVENT_TYPES.join(", ")}`);
    }
    types = [...q.types];
  }
  return {
    project: q.project,
    personId: optString(q.personId, "personId"),
    groupId: optString(q.groupId, "groupId"),
    distinctId: optString(q.distinctId, "distinctId"),
    events,
    types,
    where: compileWhere(q.where, "where"),
    from: q.from === undefined ? null : toMs(q.from, "from"),
    to: q.to === undefined ? null : toMs(q.to, "to"),
    cursor: q.cursor === undefined || q.cursor === "" ? null : decodeCursor(q.cursor, "cursor"),
    after: q.after === undefined ? null : q.after === "" ? "now" : decodeCursor(q.after, "after"),
    limit,
    includeBots: q.includeBots === true,
  };
}

/** A validated {@link ExportQuery}. */
export interface NormalizedExport {
  project: string;
  from: number | null;
  to: number | null;
  personId: string | null;
}

/** Validate an {@link ExportQuery}. */
export function normalizeExport(q: ExportQuery): NormalizedExport {
  if (typeof q?.project !== "string" || q.project === "") throw invalid("project", "is required");
  return {
    project: q.project,
    from: q.from === undefined ? null : toMs(q.from, "from"),
    to: q.to === undefined ? null : toMs(q.to, "to"),
    personId: optString(q.personId, "personId"),
  };
}

/** Clamp a list `limit` (persons, groups): default 50, at most `max`. */
export function listLimit(limit: unknown, max = 200): number {
  if (limit === undefined) return 50;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1) {
    throw invalid("limit", "must be a positive integer");
  }
  return Math.min(limit, max);
}

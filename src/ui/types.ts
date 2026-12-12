/**
 * UI-facing types. Entity and report shapes are re-exported from the package schema and the
 * event-store contract (types only — safe to bundle); the UI adds the wire shapes the panel's JSON
 * API serves (ADR 0007) and its error type.
 *
 * @module
 */

export type {
  EventType,
  Group,
  GroupSummary,
  JsonObject,
  Person,
  PersonSummary,
  Project,
  StoredEvent,
  WriteKey,
  IpMode,
  BotMode,
  ClientGroupsMode,
} from "../schema.ts";
export type { Cohort, CreateCohortInput, UpdateCohortInput } from "../cohorts.ts";
export type {
  Breakdown,
  CohortFilter,
  DeletePersonResult,
  PathLink,
  PathNode,
  PathsQuery,
  PathsResult,
  EventNameStat,
  EventStoreCapabilities,
  FunnelLine,
  FunnelQuery,
  FunnelResult,
  FunnelStep,
  FunnelStepResult,
  Interval,
  Page,
  RetentionCohort,
  RetentionQuery,
  RetentionResult,
  TrendsLine,
  TrendsQuery,
  TrendsResult,
  TrendsSeries,
  Unit,
  Where,
} from "../store/contract.ts";
import type { EventStoreCapabilities } from "../store/contract.ts";
import type { IpMode, BotMode, ClientGroupsMode } from "../schema.ts";

import { ApiError as KitApiError, type ApiErrorBody, type ShellConfigBase } from "@xtandard/kit/ui";

/**
 * An authorization action of the panel (ADR 0007). The UI hides what `/config.allowed` does not
 * list. Open-ended so a newer server's actions don't break an older bundle.
 */
export type PanelAction =
  | "events:read"
  | "persons:read"
  | "persons:write"
  | "persons:export"
  | "export:run"
  | "projects:read"
  | "projects:write"
  | "projects:delete"
  | "keys:read"
  | "keys:write"
  | "viewer-token:create"
  | "cohorts:write"
  | (string & {});

/** The scope of a viewer token (ADR 0008): one project, optionally one account. */
export interface ViewerScope {
  project: string;
  group?: string;
}

/** `GET /config` (and the bootstrap the panel injects into `index.html` as `__EVENTS_CONFIG__`). */
export interface PanelConfig extends ShellConfigBase {
  title: string;
  readonly: boolean;
  basePath?: string;
  logoUrl?: string;
  /** Whether the request carried an authenticated principal (or a viewer token). */
  authenticated?: boolean;
  /** The caller; `null` when not authenticated. */
  principal?: { id: string; name?: string; email?: string } | null;
  /**
   * The actions the caller may run (writes are left out of a readonly panel). Absent (the bootstrap
   * before `/config` answers) = everything.
   */
  allowed?: PanelAction[];
  /** Set for a viewer-token principal: the widget chrome, pinned to this scope. */
  viewer?: ViewerScope | null;
  /** The projects the caller can see (the switcher), with their report time zone. */
  projects?: { id: string; name: string; timezone?: string }[];
  /** What the event store can do; the UI hides reports it lacks. */
  capabilities?: Partial<EventStoreCapabilities>;
}

/** `POST /api/projects` body. */
export interface ProjectCreateBody {
  id: string;
  name: string;
  ipMode?: IpMode;
  botMode?: BotMode;
  /** IANA time zone of the project's reports. */
  timezone?: string;
}

/** `PATCH /api/projects/:project` body. */
export interface ProjectUpdateBody {
  name?: string;
  ipMode?: IpMode;
  botMode?: BotMode;
  clientGroups?: ClientGroupsMode;
  /** IANA time zone of the project's reports. */
  timezone?: string;
}

/** `POST /api/projects/:project/viewer-tokens` body. */
export interface ViewerTokenBody {
  group?: string;
  allow?: PanelAction[];
  /** A kit duration (`"1h"`, `"7d"`). */
  expiresIn?: string;
}

/** `POST /api/projects/:project/viewer-tokens` result. */
export interface ViewerTokenResult {
  token: string;
  /** ISO-8601. */
  expiresAt: string;
}

/** The JSON error body the API answers with (`{ error, code?, errors? }` plus the status). */
export type ApiError = ApiErrorBody;

/** A non-2xx API response, with the real HTTP `status` and the parsed `body`. */
export class EventsApiError extends KitApiError {
  override name = "EventsApiError";
}

/** A human message for any thrown value (API errors carry the server's message). */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : "Something went wrong";
}

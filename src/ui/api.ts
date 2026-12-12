/**
 * The SPA's client for the panel's JSON API (ADR 0007; the OpenAPI document is served at
 * `api/openapi.json`). Paths are relative (resolved against the injected `<base href>`) unless the
 * React embed points the client elsewhere with {@link setApiBase}. Every query route is scoped to
 * one project: `api/projects/:project/…`.
 *
 * @module
 */

import { createApiClient, type ApiClient } from "@xtandard/kit/ui";
import type {
  Cohort,
  CohortFilter,
  CreateCohortInput,
  DeletePersonResult,
  EventNameStat,
  PathsQuery,
  PathsResult,
  UpdateCohortInput,
  FunnelQuery,
  FunnelResult,
  Group,
  GroupSummary,
  Page,
  PanelConfig,
  Person,
  PersonSummary,
  Project,
  ProjectCreateBody,
  ProjectUpdateBody,
  RetentionQuery,
  RetentionResult,
  StoredEvent,
  TrendsQuery,
  TrendsResult,
  ViewerTokenBody,
  ViewerTokenResult,
  WriteKey,
} from "./types.ts";
import { EventsApiError } from "./types.ts";
import type { ExperimentReport, ExperimentReportOptions } from "../bridges/flags.ts";

/**
 * The client (`@xtandard/kit/ui` `createApiClient`): relative paths by default, `same-origin`
 * credentials, non-2xx responses thrown as {@link EventsApiError}.
 */
const client = createApiClient({ errorClass: EventsApiError });

export type { ApiClientOptions, FetchLike } from "@xtandard/kit/ui";

/** Point the API client at a base URL (used by `@xtandard/events/react/embed`). */
export const setApiBase: ApiClient["setApiBase"] = client.setApiBase;

/** Attach a bearer (viewer) token on every request (`null` clears it). */
export const setApiToken: ApiClient["setApiToken"] = client.setApiToken;

/** The attached bearer token, if any. */
export const getApiToken: ApiClient["getApiToken"] = client.getApiToken;

/** The URL for an API path under the current base (the OpenAPI link, downloads). */
export const apiUrl: ApiClient["apiUrl"] = client.apiUrl;

const req = client.req;
const query = client.query;
const enc = encodeURIComponent;

const send = (method: string, body?: unknown): RequestInit => ({
  method,
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

/** The path prefix of a project's query routes. */
const p = (project: string) => `api/projects/${enc(project)}`;

/** A report body: the query minus `project` (the path carries it). */
export type ReportBody<Q> = Omit<Q, "project">;

/* ─── Panel ─────────────────────────────────────────────────────────────────── */

export function getConfig(): Promise<PanelConfig> {
  return req<PanelConfig>("config");
}

/* ─── Reports ───────────────────────────────────────────────────────────────── */

export function trends(project: string, body: ReportBody<TrendsQuery>): Promise<TrendsResult> {
  return req<TrendsResult>(`${p(project)}/trends`, send("POST", body));
}

export function funnel(project: string, body: ReportBody<FunnelQuery>): Promise<FunnelResult> {
  return req<FunnelResult>(`${p(project)}/funnel`, send("POST", body));
}

export function retention(
  project: string,
  body: ReportBody<RetentionQuery>,
): Promise<RetentionResult> {
  return req<RetentionResult>(`${p(project)}/retention`, send("POST", body));
}

export function paths(project: string, body: ReportBody<PathsQuery>): Promise<PathsResult> {
  return req<PathsResult>(`${p(project)}/paths`, send("POST", body));
}

/* ─── Cohorts (ADR 0016) ────────────────────────────────────────────────────── */

/** One page of a cohort's members and its size. */
export interface CohortMembersPage extends Page<string> {
  size: number;
}

export async function listCohorts(project: string): Promise<Cohort[]> {
  return (await req<{ cohorts: Cohort[] }>(`${p(project)}/cohorts`)).cohorts;
}

export function createCohort(project: string, body: CreateCohortInput): Promise<Cohort> {
  return req<Cohort>(`${p(project)}/cohorts`, send("POST", body));
}

export function updateCohort(
  project: string,
  id: string,
  body: UpdateCohortInput,
): Promise<Cohort> {
  return req<Cohort>(`${p(project)}/cohorts/${enc(id)}`, send("PATCH", body));
}

export async function deleteCohort(project: string, id: string): Promise<void> {
  await client.send(`${p(project)}/cohorts/${enc(id)}`, send("DELETE"));
}

export function cohortMembers(
  project: string,
  id: string,
  params: { cursor?: string; limit?: number } = {},
): Promise<CohortMembersPage> {
  return req<CohortMembersPage>(`${p(project)}/cohorts/${enc(id)}/members${query(params)}`);
}

/** The size (and, with `persons:read`, the first members) of an unsaved filter. */
export function previewCohort(
  project: string,
  filter: CohortFilter,
  limit = 20,
): Promise<CohortMembersPage> {
  return req<CohortMembersPage>(`${p(project)}/cohorts/preview`, send("POST", { filter, limit }));
}

/* ─── Events ────────────────────────────────────────────────────────────────── */

/** `GET events` parameters. `after: ""` starts a live stream from now. */
export interface EventListParams {
  cursor?: string;
  after?: string;
  limit?: number;
  event?: string;
  personId?: string;
  groupId?: string;
  distinctId?: string;
}

export function listEvents(
  project: string,
  params: EventListParams = {},
): Promise<Page<StoredEvent>> {
  // The kit's query() drops "" values; a live stream starts with an explicit empty `after`.
  let qs = query({ ...params, after: undefined });
  if (params.after !== undefined) {
    qs += `${qs ? "&" : "?"}after=${enc(params.after)}`;
  }
  return req<Page<StoredEvent>>(`${p(project)}/events${qs}`);
}

export async function eventNames(project: string): Promise<EventNameStat[]> {
  return (await req<{ events: EventNameStat[] }>(`${p(project)}/event-names`)).events;
}

export async function propertyKeys(project: string, event?: string): Promise<string[]> {
  return (await req<{ keys: string[] }>(`${p(project)}/property-keys${query({ event })}`)).keys;
}

/* ─── Persons ───────────────────────────────────────────────────────────────── */

export function listPersons(
  project: string,
  params: { search?: string; groupId?: string; cursor?: string; limit?: number } = {},
): Promise<Page<PersonSummary>> {
  return req<Page<PersonSummary>>(`${p(project)}/persons${query(params)}`);
}

export function getPerson(project: string, id: string): Promise<Person> {
  return req<Person>(`${p(project)}/persons/${enc(id)}`);
}

export function personEvents(
  project: string,
  id: string,
  params: { cursor?: string; limit?: number } = {},
): Promise<Page<StoredEvent>> {
  return req<Page<StoredEvent>>(`${p(project)}/persons/${enc(id)}/events${query(params)}`);
}

export function deletePerson(project: string, id: string): Promise<DeletePersonResult> {
  return req<DeletePersonResult>(`${p(project)}/persons/${enc(id)}`, send("DELETE"));
}

/** The GDPR export of one person (JSON), as a Blob for a download. */
export async function exportPerson(project: string, id: string): Promise<Blob> {
  return (await client.send(`${p(project)}/persons/${enc(id)}/export`)).blob();
}

/* ─── Groups (accounts) ─────────────────────────────────────────────────────── */

export function listGroups(
  project: string,
  params: { search?: string; cursor?: string; limit?: number } = {},
): Promise<Page<GroupSummary>> {
  return req<Page<GroupSummary>>(`${p(project)}/groups${query(params)}`);
}

export function getGroup(project: string, id: string): Promise<Group> {
  return req<Group>(`${p(project)}/groups/${enc(id)}`);
}

export function groupEvents(
  project: string,
  id: string,
  params: { cursor?: string; limit?: number } = {},
): Promise<Page<StoredEvent>> {
  return req<Page<StoredEvent>>(`${p(project)}/groups/${enc(id)}/events${query(params)}`);
}

/* ─── Export ────────────────────────────────────────────────────────────────── */

/** The project's events as NDJSON (`from` inclusive, `to` exclusive), as a Blob. */
export async function exportEvents(
  project: string,
  params: { from?: string; to?: string } = {},
): Promise<Blob> {
  return (await client.send(`${p(project)}/export${query(params)}`)).blob();
}

/* ─── Projects & write keys ─────────────────────────────────────────────────── */

export async function listProjects(): Promise<Project[]> {
  return (await req<{ projects: Project[] }>("api/projects")).projects;
}

export function getProject(id: string): Promise<Project> {
  return req<Project>(p(id));
}

export function createProject(body: ProjectCreateBody): Promise<Project> {
  return req<Project>("api/projects", send("POST", body));
}

export function updateProject(id: string, body: ProjectUpdateBody): Promise<Project> {
  return req<Project>(p(id), send("PATCH", body));
}

export function deleteProject(id: string): Promise<void> {
  return req<void>(p(id), send("DELETE"));
}

export async function listKeys(project: string): Promise<WriteKey[]> {
  return (await req<{ keys: WriteKey[] }>(`${p(project)}/keys`)).keys;
}

export function createKey(project: string, body: { label: string }): Promise<WriteKey> {
  return req<WriteKey>(`${p(project)}/keys`, send("POST", body));
}

export function revokeKey(project: string, key: string): Promise<WriteKey> {
  return req<WriteKey>(`${p(project)}/keys/${enc(key)}`, send("DELETE"));
}

export function createViewerToken(
  project: string,
  body: ViewerTokenBody = {},
): Promise<ViewerTokenResult> {
  return req<ViewerTokenResult>(`${p(project)}/viewer-tokens`, send("POST", body));
}

/** Save a Blob as a file (the GDPR export, the NDJSON export). */
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

/* ─── Experiments (the flags bridge's readout) ──────────────────────────────── */

/** `POST experiments`: a flag's per-variant conversion, lift against the control, p-values. */
export function experimentReport(
  project: string,
  body: Omit<ExperimentReportOptions, "project">,
): Promise<ExperimentReport> {
  return req<ExperimentReport>(`${p(project)}/experiments`, send("POST", body));
}

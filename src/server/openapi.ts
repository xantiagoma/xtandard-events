/**
 * OpenAPI 3.1 description of the HTTP API, served at `GET {basePath}/api/openapi.json` and
 * returned by `createFetchHandler(...).openapi()` (merge it into the host's document).
 *
 * The `/api/*` paths come from the router's own table ({@link API_ROUTES}), so every served route
 * is documented (each carries its action as `x-action`); the Segment ingest routes (ADR 0006) are
 * added under the `ingest` tag with the write-key Basic scheme. Component schemas are
 * hand-authored (no generation dependency, the family's precedent).
 *
 * @module
 */

import {
  buildOpenApiDocument as kitBuildOpenApiDocument,
  errorResponse,
  ref,
} from "@xtandard/kit/server/router";
import { ALL_ACTIONS, isMutatingAction } from "../authorization/contract.ts";
import { API_ROUTES, CONFIG_PATHS } from "./routes.ts";

/** Options for {@link buildOpenApiDocument}. */
export interface OpenApiOptions {
  /** Mount prefix used in the `servers` url (e.g. `"/events"`). */
  basePath?: string;
  /** Document title. Default `"@xtandard/events"`. */
  title?: string;
  /** Document version. Default `"1"` (the HTTP API version, not the package version). */
  version?: string;
  /** Document the Segment ingest routes. Default `true`. */
  ingest?: boolean;
}

type Schema = Record<string, unknown>;

const str: Schema = { type: "string" };
const int: Schema = { type: "integer" };
const num: Schema = { type: "number" };
const bool: Schema = { type: "boolean" };
const ms: Schema = { type: "integer", description: "Epoch milliseconds." };
const time: Schema = { type: "string", format: "date-time" };
const nullableStr: Schema = { type: ["string", "null"] };
const strings: Schema = { type: "array", items: str };
const anyObject: Schema = { type: "object", additionalProperties: true };
const timeInput: Schema = {
  oneOf: [str, int],
  description: "ISO-8601 or epoch milliseconds.",
};
const arrayOf = (name: string): Schema => ({ type: "array", items: ref(name) });
const obj = (properties: Schema, required: string[] = [], extra: Schema = {}): Schema => ({
  type: "object",
  ...(required.length ? { required } : {}),
  properties,
  ...extra,
});
const page = (item: string): Schema =>
  obj({ items: arrayOf(item), next: { ...nullableStr, description: "Next cursor." } }, [
    "items",
    "next",
  ]);
const where: Schema = {
  type: "array",
  items: ref("ColumnFilter"),
  description:
    "AND list of `@xtandard/lib/filters` column filters over `event`, `type`, `distinctId`, `userId`, `anonymousId`, `groupId`, `country`, `region`, `city`, `properties.<path>`, `context.<path>`, `traits.<path>`.",
};
const breakdown: Schema = obj({ field: str, limit: int }, ["field"]);
/** `cohort` on a report body (ADR 0016). */
const cohortRef: Schema = {
  oneOf: [str, ref("CohortFilter")],
  description:
    "Only persons in this cohort (a saved cohort id, or an inline filter), membership as of `to`. Needs `capabilities.cohorts`.",
};
const ipMode: Schema = { type: "string", enum: ["hash", "drop", "keep"] };
const botMode: Schema = { type: "string", enum: ["drop", "keep"] };
const clientGroups: Schema = {
  type: "string",
  enum: ["trust", "ignore"],
  description:
    'Account data from write-key ingest: "ignore" drops `group` calls and ignores `context.groupId`.',
};
const eventType: Schema = {
  type: "string",
  enum: ["track", "page", "screen", "identify", "group", "alias"],
};
const timezone: Schema = {
  type: "string",
  description:
    'IANA time zone the project\'s reports bucket by (local days / ISO weeks, DST-aware). Default "UTC".',
  examples: ["UTC", "America/New_York"],
};
const timeZone: Schema = {
  type: "string",
  description:
    'IANA time zone of the buckets (e.g. "America/New_York"). Default: the project\'s `timezone`.',
};
const bucketAt: Schema = {
  type: "string",
  format: "date-time",
  description:
    "Bucket start in the report's time zone, with its offset (`2026-03-08T00:00:00.000-05:00`; `Z` in UTC).",
};

const schemas: Record<string, Schema> = {
  Health: obj({ ok: bool }, ["ok"]),
  PanelConfig: obj(
    {
      title: str,
      logoUrl: str,
      basePath: str,
      readonly: bool,
      authenticated: bool,
      principal: {
        oneOf: [obj({ id: str, name: str, email: str, roles: strings }, ["id"]), { type: "null" }],
      },
      allowed: {
        type: "array",
        items: { type: "string", enum: [...ALL_ACTIONS] },
        description: "The actions the caller may perform (mutating ones left out when readonly).",
      },
      viewer: {
        oneOf: [obj({ project: str, group: str, expiresAt: time }, ["project"]), { type: "null" }],
        description: "Set for a viewer-token caller (widget mode).",
      },
      projects: { type: "array", items: obj({ id: str, name: str }, ["id", "name"]) },
      capabilities: ref("Capabilities"),
      viewerTokens: bool,
    },
    [
      "title",
      "basePath",
      "readonly",
      "authenticated",
      "principal",
      "allowed",
      "viewer",
      "projects",
      "capabilities",
      "viewerTokens",
    ],
  ),
  Capabilities: obj(
    {
      rollups: bool,
      trends: bool,
      funnels: bool,
      retention: bool,
      timelines: bool,
      exactUniques: bool,
      sql: bool,
      maxFunnelSteps: int,
      maxRangeDays: int,
      parquet: bool,
      identity: { type: "string", enum: ["native", "companion"] },
      timeZones: bool,
      sampled: bool,
      dedupe: bool,
      deletes: bool,
    },
    [
      "rollups",
      "trends",
      "funnels",
      "retention",
      "timelines",
      "exactUniques",
      "sql",
      "maxFunnelSteps",
      "maxRangeDays",
    ],
  ),
  ColumnFilter: obj(
    {
      field: str,
      filter: {
        ...anyObject,
        description: "`{ kind, operator, value | values | from/to }` (see @xtandard/lib/filters).",
      },
    },
    ["field", "filter"],
  ),
  Project: obj(
    {
      id: str,
      name: str,
      ipMode,
      botMode,
      clientGroups,
      timezone,
      static: { ...bool, description: "Declared in code (read-only)." },
      createdAt: time,
      updatedAt: time,
    },
    ["id", "name", "ipMode", "botMode", "timezone", "createdAt", "updatedAt"],
  ),
  ProjectList: obj({ projects: arrayOf("Project") }, ["projects"]),
  CreateProject: obj(
    {
      id: { ...str, pattern: "^[a-z0-9][a-z0-9_-]{0,62}$" },
      name: str,
      ipMode,
      botMode,
      clientGroups,
      timezone,
    },
    ["id"],
  ),
  UpdateProject: obj({ name: str, ipMode, botMode, clientGroups, timezone }),
  WriteKey: obj(
    { key: str, project: str, label: str, createdAt: time, revokedAt: { ...nullableStr } },
    ["key", "project", "label", "createdAt", "revokedAt"],
  ),
  WriteKeyList: obj({ keys: arrayOf("WriteKey") }, ["keys"]),
  CreateKey: obj({ label: str }),
  CreateViewerToken: obj({
    group: { ...str, description: "Restrict the token to this account." },
    allow: {
      type: "array",
      items: { type: "string", enum: ["events:read", "persons:read"] },
      description: "Default: the panel's `viewer.allow`, else `events:read`.",
    },
    expiresIn: { oneOf: [str, int], description: '`"1h"`, `"7d"` or ms. Default 1 h.' },
  }),
  ViewerToken: obj({ token: str, project: str, group: str, allow: strings, expiresAt: time }, [
    "token",
    "project",
    "allow",
    "expiresAt",
  ]),
  TrendsQuery: obj(
    {
      from: timeInput,
      to: timeInput,
      interval: { type: "string", enum: ["day", "week"] },
      series: {
        type: "array",
        minItems: 1,
        maxItems: 5,
        items: obj(
          {
            event: { ...str, description: 'An event name, or `"$any"`.' },
            math: { type: "string", enum: ["total", "uniques", "sum"] },
            property: str,
            unit: { type: "string", enum: ["person", "group"] },
            where,
            label: str,
          },
          ["event", "math"],
        ),
      },
      breakdown,
      where,
      timeZone,
      cohort: cohortRef,
    },
    ["from", "to", "interval", "series"],
  ),
  TrendsResult: obj(
    {
      lines: {
        type: "array",
        items: obj(
          {
            series: int,
            label: str,
            breakdown: str,
            buckets: {
              type: "array",
              items: obj({ at: bucketAt, value: num }, ["at", "value"]),
            },
            total: num,
          },
          ["series", "label", "buckets", "total"],
        ),
      },
      fromRollups: bool,
    },
    ["lines"],
  ),
  FunnelQuery: obj(
    {
      from: timeInput,
      to: timeInput,
      steps: {
        type: "array",
        minItems: 2,
        items: obj({ event: str, where, label: str }, ["event"]),
      },
      windowMs: { ...int, description: "Default 14 days, max 90 days." },
      unit: { type: "string", enum: ["person", "group"] },
      order: {
        type: "string",
        enum: ["ordered", "unordered"],
        description:
          'Default `"ordered"`. `"unordered"`: steps in any order within the window (`capabilities.unorderedFunnels`).',
      },
      breakdown,
      where,
      cohort: cohortRef,
    },
    ["from", "to", "steps"],
  ),
  FunnelLine: obj(
    {
      breakdown: str,
      steps: {
        type: "array",
        items: obj(
          {
            label: str,
            event: str,
            count: int,
            conversion: num,
            stepConversion: num,
            avgSecondsFromPrevious: { type: ["number", "null"] },
          },
          ["label", "event", "count", "conversion", "stepConversion", "avgSecondsFromPrevious"],
        ),
      },
    },
    ["steps"],
  ),
  FunnelResult: obj({ overall: ref("FunnelLine"), breakdown: arrayOf("FunnelLine") }, ["overall"]),
  ExperimentQuery: obj(
    {
      flag: { ...str, description: "The flag key (`properties.flag` of the exposures)." },
      conversion: {
        oneOf: [str, obj({ event: str, where, label: str }, ["event"])],
        description: "An event name, or a funnel step.",
      },
      from: { ...timeInput, description: "Exposures from (inclusive)." },
      to: { ...timeInput, description: "Exposures to (exclusive)." },
      windowMs: { ...int, description: "Conversion window from the exposure. Default 14 days." },
      control: {
        ...str,
        description:
          "The baseline variant. Default: `control`, `off`, `false` or `baseline` when exposed, else the most exposed.",
      },
      unit: { type: "string", enum: ["person", "group"] },
      exposureEvent: { ...str, description: 'Default `"Experiment Viewed"`.' },
      maxVariants: { ...int, minimum: 1, maximum: 50 },
      alpha: { ...num, description: "Significance level (two-sided). Default 0.05." },
      minDetectableEffect: {
        ...num,
        description: "Relative lift for the sample-size guidance. Default 0.1.",
      },
      power: { ...num, description: "Power for the sample-size guidance. Default 0.8." },
    },
    ["flag", "conversion", "from", "to"],
  ),
  Interval: obj({ low: num, high: num }, ["low", "high"]),
  ExperimentReport: obj(
    {
      flag: str,
      control: nullableStr,
      alpha: num,
      exposed: int,
      variants: {
        type: "array",
        items: obj(
          {
            variant: str,
            exposed: int,
            converted: int,
            rate: num,
            interval: { oneOf: [ref("Interval"), { type: "null" }], description: "Wilson score." },
            avgSecondsToConvert: { type: ["number", "null"] },
            control: bool,
            comparison: {
              oneOf: [
                obj(
                  {
                    absoluteLift: num,
                    relativeLift: { type: ["number", "null"] },
                    interval: {
                      oneOf: [ref("Interval"), { type: "null" }],
                      description: "Of the absolute lift (Newcombe's score interval).",
                    },
                    test: {
                      type: "string",
                      enum: ["z", "insufficient"],
                      description:
                        "`insufficient`: an expected cell count is below 5, so no p-value and never significant.",
                    },
                    z: { type: ["number", "null"] },
                    pValue: {
                      type: ["number", "null"],
                      description: "Two-sided two-proportion z-test; null when insufficient.",
                    },
                    significant: bool,
                  },
                  [
                    "absoluteLift",
                    "relativeLift",
                    "interval",
                    "test",
                    "z",
                    "pValue",
                    "significant",
                  ],
                ),
                { type: "null" },
              ],
            },
          },
          [
            "variant",
            "exposed",
            "converted",
            "rate",
            "interval",
            "avgSecondsToConvert",
            "control",
            "comparison",
          ],
        ),
      },
      sampleSize: {
        oneOf: [
          obj(
            {
              baselineRate: num,
              minDetectableEffect: num,
              alpha: num,
              power: num,
              perVariant: { type: ["integer", "null"] },
              sufficient: bool,
            },
            ["baselineRate", "minDetectableEffect", "alpha", "power", "perVariant", "sufficient"],
          ),
          { type: "null" },
        ],
      },
    },
    ["flag", "control", "alpha", "exposed", "variants", "sampleSize"],
  ),
  RetentionQuery: obj(
    {
      from: timeInput,
      to: timeInput,
      interval: { type: "string", enum: ["day", "week"] },
      startEvent: str,
      returnEvent: str,
      periods: { ...int, minimum: 1, maximum: 26 },
      where,
      timeZone,
      cohort: cohortRef,
    },
    ["from", "to", "interval"],
  ),
  PathsQuery: obj(
    {
      from: timeInput,
      to: timeInput,
      start: { ...str, description: "Paths after each unit's first `start` event." },
      end: {
        ...str,
        description: "Paths before each unit's first `end` event (not with `start`).",
      },
      steps: { ...int, minimum: 2, maximum: 6, description: "Default 4 (the anchor included)." },
      windowMs: { ...int, description: "Inclusive, from the anchor. Default 1 day, max 30 days." },
      unit: { type: "string", enum: ["person", "group"] },
      where,
      limit: { ...int, minimum: 1, maximum: 50, description: "Events per step. Default 10." },
      collapseRepeats: bool,
      exclude: { ...strings, maxItems: 20 },
      cohort: cohortRef,
    },
    ["from", "to"],
  ),
  PathsResult: obj(
    {
      direction: { type: "string", enum: ["after", "before"] },
      units: int,
      nodes: {
        type: "array",
        items: obj({ step: int, event: str, count: int, dropOff: int }, [
          "step",
          "event",
          "count",
          "dropOff",
        ]),
      },
      links: {
        type: "array",
        items: obj({ step: int, from: str, to: str, count: int, avgSeconds: num }, [
          "step",
          "from",
          "to",
          "count",
          "avgSeconds",
        ]),
      },
    },
    ["direction", "units", "nodes", "links"],
  ),
  CohortFilter: {
    description:
      "A person filter (ADR 0016): `did` / `didNot` an event (`atLeast`, `within` days, `where`), `traits` (`traits.<path>` filters), or `and` / `or` of filters. At most 20 nodes, depth 4.",
    oneOf: [
      obj(
        {
          type: { const: "did" },
          event: str,
          atLeast: { ...int, minimum: 1, maximum: 10000 },
          within: { ...int, minimum: 1 },
          where,
        },
        ["type", "event"],
      ),
      obj({ type: { const: "didNot" }, event: str, within: { ...int, minimum: 1 }, where }, [
        "type",
        "event",
      ]),
      obj({ type: { const: "traits" }, where }, ["type", "where"]),
      obj(
        {
          type: { type: "string", enum: ["and", "or"] },
          filters: { type: "array", minItems: 1, items: ref("CohortFilter") },
        },
        ["type", "filters"],
      ),
    ],
  },
  Cohort: obj(
    {
      id: str,
      project: str,
      name: str,
      description: str,
      filter: ref("CohortFilter"),
      createdAt: time,
      updatedAt: time,
    },
    ["id", "project", "name", "filter", "createdAt", "updatedAt"],
  ),
  CohortList: obj({ cohorts: arrayOf("Cohort") }, ["cohorts"]),
  CreateCohort: obj({ name: str, description: str, filter: ref("CohortFilter") }, [
    "name",
    "filter",
  ]),
  UpdateCohort: obj({ name: str, description: str, filter: ref("CohortFilter") }),
  CohortPreview: obj(
    { filter: ref("CohortFilter"), asOf: timeInput, limit: { ...int, minimum: 1, maximum: 1000 } },
    ["filter"],
  ),
  CohortMembers: obj(
    {
      items: { ...strings, description: "Person ids, by id." },
      next: { ...nullableStr, description: "Next cursor." },
      size: int,
    },
    ["items", "next", "size"],
  ),
  RetentionResult: obj(
    {
      interval: { type: "string", enum: ["day", "week"] },
      periods: int,
      cohorts: {
        type: "array",
        items: obj({ at: bucketAt, size: int, counts: { type: "array", items: int } }, [
          "at",
          "size",
          "counts",
        ]),
      },
    },
    ["interval", "periods", "cohorts"],
  ),
  StoredEvent: obj(
    {
      id: str,
      project: str,
      messageId: str,
      type: eventType,
      event: str,
      distinctId: str,
      userId: nullableStr,
      anonymousId: nullableStr,
      groupId: nullableStr,
      timestamp: ms,
      receivedAt: ms,
      sentAt: { type: ["integer", "null"] },
      properties: anyObject,
      traits: { type: ["object", "null"] },
      context: anyObject,
      ip: nullableStr,
      country: nullableStr,
      region: nullableStr,
      city: nullableStr,
      bot: bool,
    },
    [
      "id",
      "project",
      "messageId",
      "type",
      "event",
      "distinctId",
      "userId",
      "anonymousId",
      "groupId",
      "timestamp",
      "receivedAt",
      "properties",
      "context",
    ],
  ),
  EventPage: page("StoredEvent"),
  EventNameList: obj(
    {
      events: {
        type: "array",
        items: obj({ event: str, type: eventType, count: int, lastSeen: ms }, [
          "event",
          "type",
          "count",
          "lastSeen",
        ]),
      },
    },
    ["events"],
  ),
  PropertyKeyList: obj({ keys: strings }, ["keys"]),
  CatalogView: obj(
    {
      events: { type: "array", items: obj({ name: str }, ["name"]) },
      unknown: { type: "string", enum: ["allow", "reject"] },
      onViolation: { type: "string", enum: ["allow", "reject"] },
    },
    ["events", "unknown", "onViolation"],
  ),
  Person: obj(
    {
      id: str,
      project: str,
      distinctIds: strings,
      traits: anyObject,
      identified: bool,
      firstSeen: ms,
      lastSeen: ms,
      groups: strings,
    },
    ["id", "project", "distinctIds", "traits", "identified", "firstSeen", "lastSeen", "groups"],
  ),
  PersonPage: page("Person"),
  DeletePersonResult: obj({ events: int, identities: int }, ["events", "identities"]),
  PersonExport: obj(
    {
      exportedAt: time,
      person: ref("Person"),
      groups: arrayOf("Group"),
      events: arrayOf("StoredEvent"),
    },
    ["exportedAt", "person", "groups", "events"],
  ),
  Group: obj(
    {
      id: str,
      project: str,
      traits: anyObject,
      firstSeen: ms,
      lastSeen: ms,
      memberCount: int,
    },
    ["id", "project", "traits", "firstSeen", "lastSeen", "memberCount"],
  ),
  GroupPage: page("Group"),
  SegmentMessage: {
    ...anyObject,
    description:
      "A Segment spec message (https://segment.com/docs/connections/spec/): `type`, `userId` / `anonymousId`, `event`, `properties`, `traits`, `groupId`, `previousId`, `context`, `timestamp`, `messageId`…",
  },
  SegmentBatch: obj(
    {
      batch: arrayOf("SegmentMessage"),
      sentAt: time,
      context: anyObject,
      writeKey: { ...str, description: "When not sent as HTTP Basic." },
    },
    ["batch"],
  ),
  IngestResult: obj(
    {
      success: bool,
      rejected: {
        type: "array",
        description: "Messages skipped (the rest were stored).",
        items: obj(
          {
            index: int,
            messageId: str,
            code: {
              type: "string",
              enum: [
                "invalid",
                "too_large",
                "catalog_violation",
                "unknown_event",
                "invalid_write_key",
              ],
            },
            reason: str,
            issues: { type: "array", items: anyObject },
          },
          ["index", "code", "reason"],
        ),
      },
    },
    ["success"],
  ),
  SegmentSettings: {
    ...anyObject,
    description: "analytics.js settings: `integrations['Segment.io'].apiHost` points here.",
  },
};

/** The bootstrap config operation (served at both {@link CONFIG_PATHS}). */
const configOperation = (operationId: string): Schema => ({
  operationId,
  tags: ["panel"],
  summary: "SPA bootstrap config: the caller, its allowed actions, projects, viewer scope",
  security: [],
  responses: {
    "200": {
      description: "Panel config",
      content: { "application/json": { schema: ref("PanelConfig") } },
    },
  },
});

const INGEST_ERRORS: Record<string, Schema> = {
  "400": errorResponse("Malformed body (invalid JSON, `batch` not an array)"),
  "401": errorResponse("Missing, unknown or revoked write key"),
  "413": errorResponse("Body over 500 KB (or, single-message routes, a message over 32 KB)"),
};

const ingestPost = (operationId: string, summary: string, body: string): Schema => ({
  operationId,
  tags: ["ingest"],
  summary,
  security: [{ writeKey: [] }, {}],
  requestBody: {
    required: true,
    content: {
      "application/json": { schema: ref(body) },
      "text/plain": { schema: ref(body) },
    },
  },
  responses: {
    "200": {
      description: "Accepted (`rejected` lists skipped messages)",
      content: { "application/json": { schema: ref("IngestResult") } },
    },
    ...INGEST_ERRORS,
  },
});

function ingestPaths(): Record<string, Schema> {
  const paths: Record<string, Schema> = {
    "/v1/batch": {
      post: ingestPost(
        "ingestBatch",
        "Segment batch (analytics-node, server SDKs)",
        "SegmentBatch",
      ),
    },
    "/v1/import": { post: ingestPost("ingestImport", "Segment import (as batch)", "SegmentBatch") },
    "/v1/b": {
      post: ingestPost(
        "ingestBeacon",
        "analytics.js batching / sendBeacon (write key in the body)",
        "SegmentBatch",
      ),
    },
    "/v1/projects/{writeKey}/settings": {
      get: {
        operationId: "segmentSettings",
        tags: ["ingest"],
        summary: "analytics.js settings (point `cdnURL` here)",
        security: [],
        parameters: [{ name: "writeKey", in: "path", required: true, schema: str }],
        responses: {
          "200": {
            description: "Settings",
            content: { "application/json": { schema: ref("SegmentSettings") } },
          },
          "401": errorResponse("Unknown or revoked write key"),
        },
      },
    },
  };
  const calls: [string, string][] = [
    ["track", "t"],
    ["identify", "i"],
    ["page", "p"],
    ["screen", "s"],
    ["group", "g"],
    ["alias", "a"],
  ];
  for (const [long, short] of calls) {
    paths[`/v1/${long}`] = {
      post: ingestPost(`ingest_${long}`, `Segment ${long} (one message)`, "SegmentMessage"),
    };
    paths[`/v1/${short}`] = {
      post: ingestPost(`ingest_${short}`, `analytics.js ${long} (one message)`, "SegmentMessage"),
    };
  }
  return paths;
}

/**
 * Build the OpenAPI 3.1 document of the HTTP API.
 *
 * @example
 * ```ts
 * import { buildOpenApiDocument } from "@xtandard/events";
 * const doc = buildOpenApiDocument({ basePath: "/events" });
 * ```
 */
export function buildOpenApiDocument(options: OpenApiOptions = {}): Record<string, unknown> {
  const doc = kitBuildOpenApiDocument({
    routes: API_ROUTES,
    title: options.title ?? "@xtandard/events",
    version: options.version ?? "1",
    description:
      "Segment-compatible ingest (`/v1/*`, write keys) and the query + admin API (`/api/*`): reports, events, persons, accounts, projects, write keys and viewer tokens.",
    ...(options.basePath !== undefined ? { basePath: options.basePath } : {}),
    tags: [
      { name: "panel", description: "Bootstrap, health, this document" },
      { name: "reports", description: "Trends, funnels, retention, paths, experiments" },
      { name: "cohorts", description: "Saved cohorts: person filters reports can name" },
      { name: "events", description: "Event lists, live stream, pickers, NDJSON export" },
      { name: "persons", description: "Persons, timelines, GDPR export and erase" },
      { name: "groups", description: "Accounts (Segment groups)" },
      { name: "projects", description: "Projects and viewer tokens" },
      { name: "keys", description: "Write keys" },
    ],
    schemas,
    bearerDescription:
      "Host-issued bearer credentials, or a viewer token (`evt_…`, ADR 0008) scoped to one project (and account).",
    isMutatingAction,
    readonlyStatus: 423,
    operation: (spec, op) => {
      const responses = op.responses as Record<string, Schema>;
      if (spec.operationId === "createViewerToken") {
        responses["501"] = errorResponse("Viewer tokens are not configured (`viewer.secret`)");
      }
      if (spec.tag === "reports") {
        responses["501"] = errorResponse("The event store lacks this report (capability)");
      }
      if (spec.operationId === "exportEvents") {
        responses["200"] = {
          description: "One StoredEvent per line, oldest first",
          content: { "application/x-ndjson": { schema: str } },
        };
      }
      return op;
    },
  });
  const paths: Record<string, unknown> = {};
  for (const path of CONFIG_PATHS) {
    paths[path] = { get: configOperation(path === "/config" ? "getConfig" : "getApiConfig") };
  }
  const components = doc.components as { securitySchemes?: Record<string, Schema> };
  const tags = doc.tags as Schema[];
  if (options.ingest !== false) {
    components.securitySchemes = {
      ...components.securitySchemes,
      writeKey: {
        type: "http",
        scheme: "basic",
        description: "Segment write key as the Basic username, empty password (`wk_…:`).",
      },
    };
    tags.unshift({
      name: "ingest",
      description: "Segment-compatible HTTP API (CORS `*`, write keys, ADR 0006)",
    });
  }
  return {
    ...doc,
    paths: {
      ...(options.ingest !== false ? ingestPaths() : {}),
      ...paths,
      ...(doc.paths as Record<string, unknown>),
    },
  };
}

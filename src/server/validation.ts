/**
 * Valibot schemas of the API request bodies (docs: the OpenAPI component schemas of the same
 * names). Unknown keys are dropped. Report bodies are only checked to be objects here: the engine
 * validates them (limits → `ReportLimitError`, malformed → `ValidationError`), so in-process and
 * HTTP callers get the same answers.
 *
 * @module
 */

import * as v from "valibot";

const nonEmpty = v.pipe(v.string(), v.minLength(1, "must not be empty"));
const ipMode = v.picklist(["hash", "drop", "keep"]);
const botMode = v.picklist(["drop", "keep"]);
const clientGroups = v.picklist(["trust", "ignore"]);
const name = v.pipe(v.string(), v.maxLength(200, "must be at most 200 characters"));
/** An IANA zone name (checked against `Intl` by the engine). */
const timezone = v.pipe(v.string(), v.minLength(1, "must not be empty"), v.maxLength(64));

/** `POST /api/projects`: `{ id, name?, ipMode?, botMode?, clientGroups?, timezone? }`. */
export const createProjectBodySchema = v.object({
  id: nonEmpty,
  name: v.optional(name),
  ipMode: v.optional(ipMode),
  botMode: v.optional(botMode),
  clientGroups: v.optional(clientGroups),
  timezone: v.optional(timezone),
});

/** `PATCH /api/projects/:project`: any of `name`, `ipMode`, `botMode`, `clientGroups`, `timezone`. */
export const updateProjectBodySchema = v.object({
  name: v.optional(name),
  ipMode: v.optional(ipMode),
  botMode: v.optional(botMode),
  clientGroups: v.optional(clientGroups),
  timezone: v.optional(timezone),
});

/** `POST /api/projects/:project/keys`: `{ label? }`. */
export const createKeyBodySchema = v.object({
  label: v.optional(v.pipe(v.string(), v.maxLength(200, "must be at most 200 characters"))),
});

/** `POST /api/projects/:project/viewer-tokens`: `{ group?, allow?, expiresIn? }`. */
export const viewerTokenBodySchema = v.object({
  group: v.optional(nonEmpty),
  allow: v.optional(v.array(nonEmpty)),
  /** A duration (`"1h"`, `"7d"`) or milliseconds. */
  expiresIn: v.optional(v.union([nonEmpty, v.pipe(v.number(), v.integer(), v.minValue(1))])),
});

const cohortName = v.pipe(
  v.string(),
  v.minLength(1, "must not be empty"),
  v.maxLength(200, "must be at most 200 characters"),
);
const cohortDescription = v.pipe(v.string(), v.maxLength(1000, "must be at most 1000 characters"));

/** `POST /api/projects/:project/cohorts`: `{ name, description?, filter }` (the engine checks `filter`). */
export const createCohortBodySchema = v.object({
  name: cohortName,
  description: v.optional(cohortDescription),
  filter: v.record(v.string(), v.unknown()),
});

/** `PATCH /api/projects/:project/cohorts/:id`: the fields to change. */
export const updateCohortBodySchema = v.object({
  name: v.optional(cohortName),
  description: v.optional(cohortDescription),
  filter: v.optional(v.record(v.string(), v.unknown())),
});

/** `POST /api/projects/:project/cohorts/preview`: an unsaved filter, as of `asOf` (default now). */
export const cohortPreviewBodySchema = v.object({
  filter: v.record(v.string(), v.unknown()),
  asOf: v.optional(v.union([nonEmpty, v.number()])),
  limit: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(1000))),
});

/** A report body (`TrendsQuery` / `FunnelQuery` / `RetentionQuery` without `project`). */
export const reportBodySchema = v.record(v.string(), v.unknown());

const timeInput = v.union([nonEmpty, v.number()]);
const probability = v.pipe(v.number(), v.gtValue(0), v.ltValue(1));

/**
 * `POST /api/projects/:project/experiments`: the `experimentReport` options without `project`.
 * `conversion` is an event name or a funnel step (`{ event, where? }`); `where` filters are
 * validated by the engine (like report bodies).
 */
export const experimentBodySchema = v.object({
  flag: nonEmpty,
  conversion: v.union([
    nonEmpty,
    v.object({ event: nonEmpty, where: v.optional(v.array(v.unknown())), label: v.optional(name) }),
  ]),
  from: timeInput,
  to: timeInput,
  windowMs: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
  control: v.optional(nonEmpty),
  unit: v.optional(v.picklist(["person", "group"])),
  exposureEvent: v.optional(nonEmpty),
  maxVariants: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(50))),
  alpha: v.optional(probability),
  minDetectableEffect: v.optional(v.pipe(v.number(), v.gtValue(0))),
  power: v.optional(probability),
});

export type ExperimentBody = v.InferOutput<typeof experimentBodySchema>;
export type CreateProjectBody = v.InferOutput<typeof createProjectBodySchema>;
export type UpdateProjectBody = v.InferOutput<typeof updateProjectBodySchema>;
export type ViewerTokenBody = v.InferOutput<typeof viewerTokenBodySchema>;

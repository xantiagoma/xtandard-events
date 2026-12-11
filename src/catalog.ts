/**
 * `@xtandard/events/catalog` — the tracking plan (ADR 0011). Each event's properties are described
 * by any [Standard Schema](https://standardschema.dev) (valibot, zod, arktype, effect…): no
 * validator is bundled, and this module depends only on the Standard Schema *types*, declared
 * here, so browsers can import the same plan.
 *
 * ```ts
 * import * as v from "valibot";
 * import { defineCatalog } from "@xtandard/events/catalog";
 *
 * export const catalog = defineCatalog({
 *   events: {
 *     "Signed Up": v.object({ plan: v.picklist(["free", "pro"]) }),
 *     "Order Completed": v.object({ total: v.number(), currency: v.string() }),
 *   },
 *   unknown: "allow", // untyped event names are stored too
 *   onViolation: "reject", // a failing `track` is not stored
 * });
 * ```
 *
 * Only `track` calls are checked; page / screen / identify / group / alias never are.
 *
 * @module catalog
 */

// ─── Standard Schema (the v1 interface, declared locally: no dependency) ────────────────────

/** A Standard Schema v1 issue. */
export interface StandardSchemaV1Issue {
  readonly message: string;
  readonly path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }> | undefined;
}

/** A Standard Schema v1 validation result. */
export type StandardSchemaV1Result<Output> =
  | { readonly value: Output; readonly issues?: undefined }
  | { readonly issues: ReadonlyArray<StandardSchemaV1Issue> };

/** The `~standard` property of a Standard Schema v1. */
export interface StandardSchemaV1Props<Input = unknown, Output = Input> {
  readonly version: 1;
  readonly vendor: string;
  readonly validate: (
    value: unknown,
  ) => StandardSchemaV1Result<Output> | Promise<StandardSchemaV1Result<Output>>;
  readonly types?: { readonly input: Input; readonly output: Output } | undefined;
}

/** Any Standard Schema v1 (valibot, zod ≥ 3.24, arktype, effect…). */
export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly "~standard": StandardSchemaV1Props<Input, Output>;
}

/** The input type of a Standard Schema. */
export type InferSchemaInput<S> =
  S extends StandardSchemaV1<infer I, unknown> ? I : Record<string, unknown>;

// ─── Catalog ────────────────────────────────────────────────────────────────────────────────

/** What happens to `track` names the catalog does not list. */
export type UnknownEventPolicy = "allow" | "reject";

/** What happens to a `track` whose properties fail its schema. */
export type ViolationPolicy = "allow" | "reject";

/** The event schemas of a catalog, by event name. */
export type CatalogEvents = Record<string, StandardSchemaV1>;

/** Input of {@link defineCatalog}. */
export interface CatalogDefinition<
  E extends CatalogEvents = CatalogEvents,
  U extends UnknownEventPolicy = UnknownEventPolicy,
> {
  /** Event name → properties schema. */
  events: E;
  /** Untyped names: `"allow"` (default) stores them, `"reject"` rejects them. */
  unknown?: U;
  /**
   * A failing `track`: `"allow"` (default) stores it and lists the issues in
   * `context.violations`; `"reject"` does not store it (reported in the ingest result).
   */
  onViolation?: ViolationPolicy;
}

/** One problem found by a schema, with a dotted path into `properties`. */
export interface CatalogIssue {
  message: string;
  path?: string;
}

/** The outcome of {@link Catalog.check}. */
export type CatalogCheck =
  | { status: "ok" }
  | { status: "unknown" }
  | { status: "invalid"; issues: CatalogIssue[] };

/** A tracking plan, built by {@link defineCatalog}. */
export interface Catalog<
  E extends CatalogEvents = CatalogEvents,
  U extends UnknownEventPolicy = UnknownEventPolicy,
> {
  readonly events: E;
  readonly unknown: U;
  readonly onViolation: ViolationPolicy;
  /** The declared event names, sorted. */
  readonly names: readonly string[];
  /** Whether `event` is declared. */
  has(event: string): boolean;
  /** Validate one `track`'s properties against its schema. */
  check(event: string, properties: unknown): Promise<CatalogCheck>;
}

/** The event names `track()` accepts under a catalog (any string without one). */
export type CatalogEventName<C> =
  C extends Catalog<infer E, infer U>
    ? U extends "reject"
      ? keyof E & string
      : (keyof E & string) | (string & {})
    : string;

/** The `properties` type of event `N` under a catalog (a JSON object when untyped). */
export type CatalogProperties<C, N extends string> =
  C extends Catalog<infer E, UnknownEventPolicy>
    ? N extends keyof E
      ? InferSchemaInput<E[N]>
      : Record<string, unknown>
    : Record<string, unknown>;

const pathOf = (issue: StandardSchemaV1Issue): string | undefined => {
  if (!issue.path || issue.path.length === 0) return undefined;
  return issue.path
    .map((p) => String(typeof p === "object" && p !== null && "key" in p ? p.key : p))
    .join(".");
};

/**
 * Build a tracking plan. The names and schema input types flow into `createEvents({ catalog })`,
 * which types `track()`: the event name is a union (plus any string under `unknown: "allow"`) and
 * `properties` is the schema's input type.
 */
export function defineCatalog<
  const E extends CatalogEvents,
  const U extends UnknownEventPolicy = "allow",
>(definition: CatalogDefinition<E, U>): Catalog<E, U> {
  const events = definition.events;
  if (!events || typeof events !== "object") {
    throw new TypeError("defineCatalog: `events` must be an object of Standard Schemas");
  }
  for (const [name, schema] of Object.entries(events)) {
    if (!name || typeof schema?.["~standard"]?.validate !== "function") {
      throw new TypeError(
        `defineCatalog: event ${JSON.stringify(name)} needs a Standard Schema (valibot, zod, arktype…)`,
      );
    }
  }
  const unknown = (definition.unknown ?? "allow") as U;
  const onViolation = definition.onViolation ?? "allow";
  if (unknown !== "allow" && unknown !== "reject") {
    throw new TypeError('defineCatalog: `unknown` must be "allow" or "reject"');
  }
  if (onViolation !== "allow" && onViolation !== "reject") {
    throw new TypeError('defineCatalog: `onViolation` must be "allow" or "reject"');
  }
  const names = Object.keys(events).sort();
  const has = (event: string) => Object.prototype.hasOwnProperty.call(events, event);
  return {
    events,
    unknown,
    onViolation,
    names,
    has,
    async check(event, properties) {
      if (!has(event)) return { status: "unknown" };
      const result = await events[event]!["~standard"].validate(properties);
      if (!result.issues) return { status: "ok" };
      return {
        status: "invalid",
        issues: result.issues.map((issue) => {
          const path = pathOf(issue);
          return path === undefined ? { message: issue.message } : { message: issue.message, path };
        }),
      };
    },
  };
}

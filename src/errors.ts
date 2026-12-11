/**
 * Typed errors. Every class sets a distinct `name`: the kit maps errors to HTTP responses **by
 * name**, so a copy from another bundle still maps (ADR 0007).
 *
 * | name                    | when                                                          | HTTP |
 * | ----------------------- | ------------------------------------------------------------- | ---- |
 * | `ValidationError`       | malformed input (the kit's, with `issues`)                    | 400  |
 * | `ReportLimitError`      | a report over a limit (range, steps, periods, series)         | 400  |
 * | `InvalidWriteKeyError`  | an unknown or revoked write key                               | 401  |
 * | `ViewerTokenError`      | a bad or expired viewer token                                 | 401  |
 * | `NotFoundError`         | a referenced record does not exist                            | 404  |
 * | `UnknownProjectError`   | no such project                                               | 404  |
 * | `CatalogViolationError` | a `track` that fails the tracking plan (`onViolation: "reject"`) | 400 |
 * | `PayloadTooLargeError`  | an ingest batch over 500 KB                                   | 413  |
 * | `UnsupportedError`      | the store lacks the capability                                | 501  |
 * | `ReadonlyError`         | a mutation on a readonly engine / panel                       | 423  |
 *
 * @module
 */

export { ValidationError, type ValidationIssue } from "@xtandard/kit/util";

function named<T extends Error>(error: T, name: string): T {
  error.name = name;
  return error;
}

/** A report exceeds a limit (ADR 0005). */
export class ReportLimitError extends Error {
  constructor(message: string) {
    super(message);
    named(this, "ReportLimitError");
  }
}

/** An unknown or revoked write key. */
export class InvalidWriteKeyError extends Error {
  constructor(message = "Invalid write key") {
    super(message);
    named(this, "InvalidWriteKeyError");
  }
}

/** A bad, expired or out-of-scope viewer token. */
export class ViewerTokenError extends Error {
  constructor(message = "Invalid viewer token") {
    super(message);
    named(this, "ViewerTokenError");
  }
}

/** A referenced record does not exist. */
export class NotFoundError extends Error {
  constructor(message = "Not found") {
    super(message);
    named(this, "NotFoundError");
  }
}

/** No such project. */
export class UnknownProjectError extends Error {
  readonly project: string;
  constructor(project: string) {
    super(`Unknown project ${JSON.stringify(project)}`);
    named(this, "UnknownProjectError");
    this.project = project;
  }
}

/** A `track` call that fails the tracking plan (ADR 0011). */
export class CatalogViolationError extends Error {
  readonly event: string;
  readonly issues: readonly { message: string; path?: string }[];
  constructor(event: string, issues: readonly { message: string; path?: string }[]) {
    super(
      `Event ${JSON.stringify(event)} violates the tracking plan: ${issues.map((i) => i.message).join("; ")}`,
    );
    named(this, "CatalogViolationError");
    this.event = event;
    this.issues = issues;
  }
}

/** The event store lacks a capability (ADR 0003). */
export class UnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    named(this, "UnsupportedError");
  }
}

/** A mutation on a readonly engine or panel. */
export class ReadonlyError extends Error {
  constructor(message = "@xtandard/events is in readonly mode") {
    super(message);
    named(this, "ReadonlyError");
  }
}

/** An ingest batch over the size limit (500 KB, ADR 0006 §3). */
export class PayloadTooLargeError extends Error {
  readonly limit: number;
  constructor(limit: number, message = `Batch is larger than ${Math.round(limit / 1024)} KB`) {
    super(message);
    named(this, "PayloadTooLargeError");
    this.limit = limit;
  }
}

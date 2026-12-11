/**
 * Viewer tokens (ADR 0008): the credential behind the per-tenant widget.
 *
 * A viewer token is a compact HMAC-signed grant scoping its bearer to **one project** and,
 * optionally, **one account** (a Segment group) with a set of read actions, for a limited time.
 * The host mints tokens server-side with {@link createViewerToken} (the secret never reaches a
 * browser) and hands them to its frontend (`<EventsWidget token>`, the `/react` hooks); the panel
 * verifies them when created with `viewer: { secret }` and force-scopes every request:
 *
 * - only the token's project is reachable;
 * - with `group`, every report and event list gets `groupId = group` added server side, person
 *   lists are limited to that account's members and account lists to that account;
 * - the host's authorization provider is **not consulted**.
 *
 * Wire format (the kit's `createScopedTokens`):
 *
 * ```txt
 * evt_<base64url(JSON { project, group?, allow?, exp })>.<base64url(HMAC-SHA256(secret, payload))>
 * ```
 *
 * Web Crypto only. Rotation: verification accepts a list of secrets (the first one signs).
 * Revoking tokens before they expire means rotating the secret without keeping the old one.
 *
 * @module
 */

import { createScopedTokens, type TokenSecret } from "@xtandard/kit/tokens";
import type { Duration } from "@xtandard/kit/util";
import type { EventsAction } from "./authorization/contract.ts";
import { ViewerTokenError } from "./errors.ts";

/** Prefix of every viewer token. */
export const VIEWER_TOKEN_PREFIX = "evt_";

/** Default token lifetime (ADR 0008). */
export const DEFAULT_VIEWER_TOKEN_EXPIRES_IN: Duration = "1h";

/** What a viewer may do when neither the token nor the panel says otherwise. */
export const DEFAULT_VIEWER_ACTIONS: readonly EventsAction[] = ["events:read"];

/**
 * Actions a viewer token can ever grant: reports, event lists and the person / account views of
 * its project (or account). Exports, deletion, config and minting are never grantable.
 */
export const VIEWER_GRANTABLE_ACTIONS: readonly EventsAction[] = ["events:read", "persons:read"];

/** The claims inside a viewer token. */
export interface ViewerTokenClaims {
  /** The only project the bearer can read. */
  project: string;
  /** Restrict to one account (Segment `groupId`). */
  group?: string;
  /** Granted actions (subset of {@link VIEWER_GRANTABLE_ACTIONS}). Unset: the panel's default. */
  allow?: EventsAction[];
  /** Expiry, unix epoch milliseconds. */
  exp: number;
}

/** Options of {@link createViewerToken}. */
export interface ViewerTokenOptions {
  project: string;
  group?: string;
  /** Default: the panel's `viewer.allow`, then {@link DEFAULT_VIEWER_ACTIONS}. */
  allow?: EventsAction[];
  /** Lifetime (`"1h"`, `"7d"`, ms). Default `"1h"`. */
  expiresIn?: Duration;
}

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((v) => typeof v === "string");

const tokens = createScopedTokens<Omit<ViewerTokenClaims, "exp">>({
  prefix: VIEWER_TOKEN_PREFIX,
  ttl: DEFAULT_VIEWER_TOKEN_EXPIRES_IN,
  label: "viewer token",
  errorName: "ViewerTokenError",
  validateClaims: (raw) => {
    if (typeof raw.project !== "string" || raw.project.length === 0) {
      throw new Error("missing project");
    }
    if (raw.group !== undefined && (typeof raw.group !== "string" || raw.group.length === 0)) {
      throw new Error("malformed group");
    }
    if (raw.allow !== undefined && !isStringArray(raw.allow)) throw new Error("malformed allow");
    return {
      project: raw.project,
      ...(raw.group !== undefined ? { group: raw.group as string } : {}),
      ...(raw.allow !== undefined ? { allow: raw.allow as EventsAction[] } : {}),
    };
  },
});

/**
 * Mint a viewer token. Call it **server-side**: anyone holding the secret can mint tokens for any
 * project.
 *
 * @example
 * ```ts
 * import { createViewerToken } from "@xtandard/events";
 *
 * // In the host app's session-guarded route:
 * const token = await createViewerToken(process.env.EVENTS_VIEWER_SECRET!, {
 *   project: "app",
 *   group: session.accountId, // the customer's account: their usage only
 *   expiresIn: "1h",
 * });
 * // Hand `token` to <EventsWidget token={token} />.
 * ```
 */
export async function createViewerToken(
  secret: TokenSecret,
  options: ViewerTokenOptions,
): Promise<string> {
  if (typeof options?.project !== "string" || options.project.length === 0) {
    throw new ViewerTokenError("A viewer token needs a project");
  }
  if (options.allow !== undefined) {
    const bad = options.allow.filter((a) => !VIEWER_GRANTABLE_ACTIONS.includes(a));
    if (bad.length) {
      throw new ViewerTokenError(
        `A viewer token cannot grant ${bad.join(", ")} (grantable: ${VIEWER_GRANTABLE_ACTIONS.join(", ")})`,
      );
    }
  }
  return tokens.create(
    secret,
    {
      project: options.project,
      ...(options.group !== undefined ? { group: options.group } : {}),
      ...(options.allow !== undefined ? { allow: [...options.allow] } : {}),
    },
    { expiresIn: options.expiresIn ?? DEFAULT_VIEWER_TOKEN_EXPIRES_IN },
  );
}

/**
 * Verify a viewer token: format, signature (constant time), claims, expiry. Returns the claims;
 * throws an error named `ViewerTokenError` (HTTP 401) otherwise.
 */
export async function verifyViewerToken(
  secret: TokenSecret,
  token: string,
): Promise<ViewerTokenClaims> {
  const { claims, expiresAt } = await tokens.verify(secret, token);
  return { ...claims, exp: expiresAt };
}

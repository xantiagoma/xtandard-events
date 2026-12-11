/**
 * Keyset cursors shared by every store: opaque base64url of a JSON `[number, string]` pair
 * (`[timestamp, id]` for events, `[receivedAt, id]` for the live stream, `[lastSeen, id]` for
 * persons and groups). A cursor from one store works on another.
 *
 * @module
 */

import { ValidationError } from "@xtandard/kit/util";
import { isEpochMs } from "./time.ts";

/** A decoded keyset position. */
export type Keyset = readonly [number, string];

const toBase64Url = (bytes: Uint8Array): string => {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
};

const fromBase64Url = (s: string): Uint8Array => {
  const bin = atob(s.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
};

/** Encode a keyset position. */
export const encodeCursor = (key: Keyset): string =>
  toBase64Url(new TextEncoder().encode(JSON.stringify(key)));

/**
 * Decode a cursor, or throw a `ValidationError` at `path` when it isn't one of ours (its number
 * must be an integer within the `Date` range, ±8.64e15).
 */
export function decodeCursor(cursor: string, path = "cursor"): Keyset {
  try {
    if (/^[A-Za-z0-9_-]+$/.test(cursor)) {
      const v: unknown = JSON.parse(new TextDecoder().decode(fromBase64Url(cursor)));
      if (Array.isArray(v) && v.length === 2 && isEpochMs(v[0]) && typeof v[1] === "string") {
        return [v[0], v[1]];
      }
    }
  } catch {
    // fall through
  }
  throw new ValidationError([{ path, message: "invalid cursor" }]);
}

/** Compare two keysets: by number, then id by code unit. */
export const compareKeyset = (a: Keyset, b: Keyset): number =>
  a[0] !== b[0] ? a[0] - b[0] : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0;

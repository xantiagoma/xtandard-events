/**
 * Config key layout on kit KV storage (ADR 0002). Pure string helpers; every id segment is
 * `encodeURIComponent`-ed, so no id can contain the `/` separator.
 *
 * ```txt
 * evt/projects/{id}       -> Project    one key per project
 * evt/keys/{writeKey}     -> WriteKey   one key per write key: ingest looks a key up with one get
 * ```
 *
 * Events, persons and groups never live here: they are in the event store (ADR 0003).
 *
 * @module
 */

/** Root namespace of every key. */
export const ROOT = "evt";

const e = encodeURIComponent;
const d = decodeURIComponent;

/** Prefix of every project. */
export const projectsPrefix = (): string => `${ROOT}/projects/`;
/** One project. */
export const projectKey = (id: string): string => `${projectsPrefix()}${e(id)}`;

/** Prefix of every write key. */
export const writeKeysPrefix = (): string => `${ROOT}/keys/`;
/** One write key. */
export const writeKeyKey = (key: string): string => `${writeKeysPrefix()}${e(key)}`;

/** The area and decoded id of a config key; `null` when it is not one. */
export function parseKey(key: string): { area: "projects" | "keys"; id: string } | null {
  const parts = key.split("/");
  if (parts.length !== 3 || parts[0] !== ROOT) return null;
  const area = parts[1];
  if (area !== "projects" && area !== "keys") return null;
  try {
    return { area, id: d(parts[2]!) };
  } catch {
    return null;
  }
}

/**
 * The Segment-compatible ingest routes (ADR 0006), answered before the panel router:
 *
 * | Route                                         | Body                                              |
 * | --------------------------------------------- | ------------------------------------------------- |
 * | `POST /v1/batch`, `POST /v1/import`           | `{ batch: Message[], sentAt?, context?, writeKey? }` |
 * | `POST /v1/b` (analytics.js batching, beacon)  | the same, write key in the body                   |
 * | `POST /v1/{track,identify,page,screen,group,alias}` | one message (the route sets its `type`)     |
 * | `POST /v1/{t,i,p,s,g,a}` (analytics.js)       | one message                                       |
 * | `GET /v1/projects/:writeKey/settings`         | analytics.js settings (`Segment.io.apiHost` = us) |
 *
 * - **Write key**: HTTP Basic (`writeKey:` as the user, Segment's convention), else `writeKey` in
 *   the body, else in each message (messages with different keys are ingested per key). None →
 *   `401`; unknown or revoked → `401`.
 * - **Bodies** are JSON whatever the `Content-Type` (`text/plain` from `sendBeacon` included),
 *   optionally `Content-Encoding: gzip`. Over 500 KB → `413` (read with a limit, never buffered
 *   past it); a message over 32 KB is skipped and reported (`413` on the single-message routes).
 * - **Responses**: `200 { success: true }`, plus `rejected: [{ index, messageId?, code, reason }]`
 *   when some messages were skipped (one bad message never drops a batch). Single-message routes
 *   answer `400` for an invalid message.
 * - **CORS** `*` with preflight on every `/v1/*` path, independent of the panel's `cors`.
 * - **Client IP**: the socket address from the adapter; forwarding headers only with
 *   `trustProxy` (see `clientIp`). The panel's `readonly` never blocks ingest (the engine's does).
 *
 * @module
 */

import { error as errorResponse, json, mapError, type ErrorMap } from "@xtandard/kit/server";
import { normalizeBasePath, stripBasePath } from "@xtandard/kit/server";
import type { Events } from "../engine.ts";
import { InvalidWriteKeyError } from "../errors.ts";
import { clientIp } from "../ingest/ip.ts";
import { MAX_BATCH_BYTES, type IngestMeta, type IngestRejection } from "../ingest/types.ts";
import type { EventType, JsonObject } from "../schema.ts";

/** Any engine (whatever its catalog). */
// oxlint-disable-next-line typescript/no-explicit-any
export type AnyEvents = Events<any>;

/**
 * What an adapter knows about the connection: the socket IP. Bun's `Server` (the second argument
 * of `Bun.serve`'s `fetch`) is accepted as is: its `requestIP(request)` is used.
 */
export type ConnectionInfo =
  | { ip?: string | null }
  | { requestIP(request: Request): { address: string } | null }
  | null
  | undefined;

/** The socket IP from {@link ConnectionInfo}, or `undefined`. */
export function connectionIp(request: Request, info: ConnectionInfo): string | undefined {
  if (!info || typeof info !== "object") return undefined;
  if ("requestIP" in info && typeof info.requestIP === "function") {
    try {
      return info.requestIP(request)?.address || undefined;
    } catch {
      return undefined;
    }
  }
  const ip = (info as { ip?: unknown }).ip;
  return typeof ip === "string" && ip ? ip : undefined;
}

/** Options of {@link createIngestHandler}. */
export interface IngestHandlerOptions {
  /** The engine. */
  events: AnyEvents;
  /** Mount prefix: the routes are `{basePath}/v1/*`. Default `""`. */
  basePath?: string;
  /**
   * Read the client IP (and, for the settings' `apiHost`, the public host and protocol) from
   * forwarding headers. Only behind a proxy that sets them. Default `false`.
   */
  trustProxy?: boolean;
  /**
   * The public URL of this mount (`https://events.example.com/events`), for the analytics.js
   * settings' `apiHost`. Default: derived from the request.
   */
  publicUrl?: string;
  /** Largest request body, bytes (after gzip). Default 500 KB (Segment's batch limit). */
  maxBodyBytes?: number;
  /** Clock, epoch ms (the `receivedAt` stamp). Default `Date.now`. */
  now?: () => number;
}

/** The ingest handler: `null` for paths outside `{basePath}/v1/`. */
export interface IngestHandler {
  /** Answer an ingest request, or `null` when `path` (base-path-stripped) is not an ingest route. */
  handle(request: Request, path: string, info?: ConnectionInfo): Promise<Response | null>;
  /** A standalone fetch handler (ingest only; other paths `404`). */
  fetch(request: Request, info?: ConnectionInfo): Promise<Response>;
}

/** The single-message routes and the call type each implies. */
export const CALL_ROUTES: Readonly<Record<string, EventType>> = {
  track: "track",
  identify: "identify",
  page: "page",
  screen: "screen",
  group: "group",
  alias: "alias",
  t: "track",
  i: "identify",
  p: "page",
  s: "screen",
  g: "group",
  a: "alias",
};

/** The batch routes. */
export const BATCH_ROUTES: readonly string[] = ["batch", "import", "b"];

/** Ingest errors by name (status + `code`). */
export const INGEST_ERRORS: ErrorMap = {
  InvalidWriteKeyError: { status: 401, code: "INVALID_WRITE_KEY" },
  UnknownProjectError: { status: 404, code: "UNKNOWN_PROJECT" },
  PayloadTooLargeError: { status: 413, code: "PAYLOAD_TOO_LARGE" },
  ReadonlyError: { status: 423, code: "READONLY" },
};

const CORS_HEADERS: Record<string, string> = { "access-control-allow-origin": "*" };

const withCors = (response: Response): Response => {
  try {
    response.headers.set("access-control-allow-origin", "*");
    return response;
  } catch {
    const copy = new Response(response.body, response);
    copy.headers.set("access-control-allow-origin", "*");
    return copy;
  }
};

function preflight(request: Request): Response {
  return new Response(null, {
    status: 204,
    headers: {
      ...CORS_HEADERS,
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers":
        request.headers.get("access-control-request-headers") ||
        "Content-Type, Authorization, Content-Encoding, X-Retry-Count",
      "access-control-max-age": "86400",
    },
  });
}

class BodyError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "BodyError";
  }
}

/** Read a body as text, failing with 413 past `limit` bytes (decompressed). */
async function readBody(request: Request, limit: number): Promise<string> {
  const declared = Number(request.headers.get("content-length") ?? NaN);
  const encoding = (request.headers.get("content-encoding") ?? "").trim().toLowerCase();
  if (Number.isFinite(declared) && declared > limit && encoding !== "gzip") {
    throw new BodyError(413, `Body is larger than ${Math.round(limit / 1024)} KB`, "TOO_LARGE");
  }
  if (!request.body) return "";
  let stream: ReadableStream<Uint8Array> = request.body;
  if (encoding === "gzip") {
    stream = stream.pipeThrough(
      new DecompressionStream("gzip") as unknown as ReadableWritablePair<Uint8Array, Uint8Array>,
    );
  } else if (encoding && encoding !== "identity") {
    throw new BodyError(415, `Unsupported Content-Encoding "${encoding}"`, "UNSUPPORTED_ENCODING");
  }
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel().catch(() => undefined);
        throw new BodyError(413, `Body is larger than ${Math.round(limit / 1024)} KB`, "TOO_LARGE");
      }
      chunks.push(value);
    }
  } catch (err) {
    if (err instanceof BodyError) throw err;
    throw new BodyError(400, "Unreadable body (bad gzip?)", "VALIDATION");
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const c of chunks) {
    bytes.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/** The write key of `Authorization: Basic base64(writeKey:)`, if any. */
export function basicWriteKey(request: Request): string | undefined {
  const header = request.headers.get("authorization") ?? "";
  const m = /^basic\s+(.+)$/i.exec(header.trim());
  if (!m) return undefined;
  try {
    const decoded = atob(m[1]!.trim());
    const user = decoded.includes(":") ? decoded.slice(0, decoded.indexOf(":")) : decoded;
    return user || undefined;
  } catch {
    return undefined;
  }
}

const isObject = (v: unknown): v is JsonObject =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const keyOf = (v: unknown): string | undefined =>
  typeof v === "string" && v.length > 0 ? v : undefined;

/** The analytics.js settings object (`GET /v1/projects/:writeKey/settings`). */
export function segmentSettings(writeKey: string, apiHost: string, protocol: string): JsonObject {
  return {
    integrations: {
      "Segment.io": {
        apiKey: writeKey,
        apiHost,
        protocol,
        unbundledIntegrations: [],
        addBundledMetadata: true,
        maybeBundledConfigIds: {},
        versionSettings: { version: "4.4.7", componentTypes: ["browser"] },
      },
    },
    plan: {
      track: { __default: { enabled: true, integrations: {} } },
      identify: { __default: { enabled: true } },
      group: { __default: { enabled: true } },
    },
    edgeFunction: {},
    analyticsNextEnabled: true,
    middlewareSettings: {},
    enabledMiddleware: {},
    metrics: { sampleRate: 0 },
    legacyVideoPluginsEnabled: false,
    remotePlugins: [],
  };
}

/**
 * Build the ingest handler. `createFetchHandler` mounts it in front of the panel; use it alone for
 * an ingest-only deployment (an edge function, a separate host).
 *
 * @example
 * ```ts
 * import { createIngestHandler } from "@xtandard/events";
 *
 * const ingest = createIngestHandler({ events, basePath: "/events" });
 * Bun.serve({ fetch: ingest.fetch }); // POST /events/v1/batch, /events/v1/t, …
 * ```
 */
export function createIngestHandler(options: IngestHandlerOptions): IngestHandler {
  const { events } = options;
  const basePath = normalizeBasePath(options.basePath);
  const limit = options.maxBodyBytes ?? MAX_BATCH_BYTES;
  const now = options.now ?? (() => Date.now());
  const trustProxy = options.trustProxy ?? false;

  const metaOf = (request: Request, info: ConnectionInfo): IngestMeta => {
    const fallback = connectionIp(request, info);
    const ip = clientIp(request, { trustProxy, ...(fallback ? { fallback } : {}) });
    const userAgent = request.headers.get("user-agent");
    return {
      receivedAt: now(),
      ...(ip ? { ip } : {}),
      ...(userAgent ? { userAgent } : {}),
      request,
    };
  };

  const publicBase = (request: Request): { host: string; protocol: string } => {
    if (options.publicUrl) {
      const url = new URL(options.publicUrl);
      return {
        host: `${url.host}${url.pathname.replace(/\/+$/, "")}`,
        protocol: url.protocol.replace(":", ""),
      };
    }
    const url = new URL(request.url);
    let host = url.host;
    let protocol = url.protocol.replace(":", "");
    if (trustProxy) {
      host = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim() || host;
      protocol = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() || protocol;
    }
    return { host: `${host}${basePath}`, protocol };
  };

  /** Ingest `messages`, resolving write keys (request-level, else per message). */
  async function ingestAll(
    messages: unknown[],
    requestKey: string | undefined,
    meta: IngestMeta,
  ): Promise<IngestRejection[]> {
    if (requestKey !== undefined || messages.length === 0) {
      if (requestKey === undefined) return [];
      const result = await events.ingest(messages, { ...meta, writeKey: requestKey });
      return result.rejected;
    }
    // Per-message write keys: group by key, keep the original indexes. Every key is resolved
    // before anything is ingested, so a bad key never answers 401 for a partly stored batch.
    const groups = new Map<string, number[]>();
    const rejected: IngestRejection[] = [];
    const badKey = (index: number, reason: string) =>
      rejected.push({ index, code: "invalid_write_key", reason });
    let missing = 0;
    for (const [index, m] of messages.entries()) {
      const key = isObject(m) ? keyOf(m.writeKey) : undefined;
      if (key === undefined) {
        missing++;
        badKey(index, "missing write key");
        continue;
      }
      const list = groups.get(key) ?? [];
      list.push(index);
      groups.set(key, list);
    }
    if (missing === messages.length) {
      throw new BodyError(401, "Missing write key", "MISSING_WRITE_KEY");
    }
    const valid: [string, number[]][] = [];
    for (const [key, indexes] of groups) {
      if (await events.keys.lookup(key)) valid.push([key, indexes]);
      else for (const index of indexes) badKey(index, "unknown or revoked write key");
    }
    if (valid.length === 0) throw new InvalidWriteKeyError();
    for (const [key, indexes] of valid) {
      const result = await events.ingest(
        indexes.map((i) => messages[i]),
        { ...meta, writeKey: key },
      );
      for (const r of result.rejected) rejected.push({ ...r, index: indexes[r.index]! });
    }
    return rejected.sort((a, b) => a.index - b.index);
  }

  async function parse(request: Request): Promise<unknown> {
    const text = await readBody(request, limit);
    if (text.trim() === "") throw new BodyError(400, "Empty body", "VALIDATION");
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new BodyError(400, "Invalid JSON body", "VALIDATION");
    }
  }

  async function batchRoute(request: Request, info: ConnectionInfo): Promise<Response> {
    const body = await parse(request);
    const wrapper: JsonObject = Array.isArray(body) ? { batch: body } : isObject(body) ? body : {};
    if (!Array.isArray(wrapper.batch)) {
      throw new BodyError(400, "`batch` must be an array of messages", "VALIDATION");
    }
    const requestKey = basicWriteKey(request) ?? keyOf(wrapper.writeKey);
    const meta: IngestMeta = {
      ...metaOf(request, info),
      ...(wrapper.sentAt !== undefined ? { sentAt: wrapper.sentAt as string } : {}),
      ...(isObject(wrapper.context) ? { context: wrapper.context } : {}),
    };
    const rejected = await ingestAll(wrapper.batch, requestKey, meta);
    return json(rejected.length ? { success: true, rejected } : { success: true });
  }

  async function callRoute(
    request: Request,
    type: EventType,
    info: ConnectionInfo,
  ): Promise<Response> {
    const body = await parse(request);
    if (!isObject(body))
      throw new BodyError(400, "The body must be a message object", "VALIDATION");
    const requestKey = basicWriteKey(request) ?? keyOf(body.writeKey);
    if (requestKey === undefined) {
      throw new BodyError(401, "Missing write key", "MISSING_WRITE_KEY");
    }
    const result = await events.ingest([body], {
      ...metaOf(request, info),
      writeKey: requestKey,
      type,
    });
    const r = result.rejected[0];
    if (r) {
      return json(
        {
          success: false,
          error: r.reason,
          code: r.code === "too_large" ? "MESSAGE_TOO_LARGE" : "INVALID_MESSAGE",
          rejected: result.rejected,
        },
        r.code === "too_large" ? 413 : 400,
      );
    }
    return json({ success: true });
  }

  async function settingsRoute(request: Request, writeKey: string): Promise<Response> {
    const key = await events.keys.lookup(writeKey);
    if (!key) return errorResponse(401, "Invalid write key", { code: "INVALID_WRITE_KEY" });
    const { host, protocol } = publicBase(request);
    return json(segmentSettings(writeKey, `${host}/v1`, protocol), 200, {
      "cache-control": "public, max-age=60",
    });
  }

  async function route(request: Request, path: string, info: ConnectionInfo): Promise<Response> {
    const method = request.method.toUpperCase();
    if (method === "OPTIONS") return preflight(request);
    const rest = path.slice("/v1/".length);
    const settings = /^projects\/([^/]+)\/settings$/.exec(rest);
    try {
      if (settings) {
        if (method !== "GET" && method !== "HEAD") {
          return errorResponse(405, "Method Not Allowed", undefined, { allow: "GET, HEAD" });
        }
        let writeKey: string;
        try {
          writeKey = decodeURIComponent(settings[1]!);
        } catch {
          return errorResponse(404, "Not found");
        }
        return await settingsRoute(request, writeKey);
      }
      const type = Object.hasOwn(CALL_ROUTES, rest) ? CALL_ROUTES[rest] : undefined;
      const isBatch = BATCH_ROUTES.includes(rest);
      if (rest === "m") return json({ success: true }); // analytics.js metrics: accepted, ignored
      if (!type && !isBatch) return errorResponse(404, "Not found");
      if (method !== "POST") {
        return errorResponse(405, "Method Not Allowed", undefined, { allow: "POST, OPTIONS" });
      }
      return isBatch ? await batchRoute(request, info) : await callRoute(request, type!, info);
    } catch (err) {
      if (err instanceof BodyError)
        return errorResponse(err.status, err.message, { code: err.code });
      return mapError(err, INGEST_ERRORS);
    }
  }

  async function handle(
    request: Request,
    path: string,
    info?: ConnectionInfo,
  ): Promise<Response | null> {
    if (!path.startsWith("/v1/")) return null;
    return withCors(await route(request, path, info));
  }

  return {
    handle,
    async fetch(request, info) {
      const path = stripBasePath(new URL(request.url).pathname, basePath);
      return (await handle(request, path, info)) ?? errorResponse(404, "Not found");
    },
  };
}

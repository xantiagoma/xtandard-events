/**
 * The web-standard fetch handler behind every framework adapter, the CLI's `serve` and the
 * standalone app (ADR 0006, 0007): the Segment ingest routes (`{basePath}/v1/*`, CORS `*`,
 * write keys) answered first, then the kit's `createPanelHandler` (healthcheck, the `/api/*`
 * router, OpenAPI, static UI, SPA fallback, CORS) around the query and admin API.
 *
 * Auth plugs in like the siblings: `auth` + `authorization` (any kit providers, e.g. `basicAuth`
 * + `rolesAuthorization`), or nothing (anonymous, allow-all — embedded / local use only). Viewer
 * tokens (`viewer: { secret }`, ADR 0008) are verified before the host's provider and never
 * reach its authorization.
 *
 * `handler.fetch(request, info?)` takes an optional second argument with the socket IP: Bun's
 * `Server` as `Bun.serve` passes it, or `{ ip }` (the adapters and the kit's `startServer` behind
 * `serve` do this). Forwarding headers are read only with `trustProxy`.
 *
 * @module
 */

import {
  createPanelHandler,
  normalizeBasePath,
  resolveUiDir,
  stripBasePath,
  type CorsOptions,
  type CsrfOptions,
  type PanelHandler,
} from "@xtandard/kit/server";
import { durationToMs } from "@xtandard/kit/util";
import type { AuthProvider } from "../auth/contract.ts";
import type { AuthorizationProvider } from "../authorization/contract.ts";
import type { Catalog } from "../catalog.ts";
import { createEvents, type Events, type EventsOptions } from "../engine.ts";
import {
  connectionIp,
  createIngestHandler,
  type ConnectionInfo,
  type IngestHandler,
} from "./ingest.ts";
import { buildOpenApiDocument } from "./openapi.ts";
import { createApiRouter, type ApiContext, type ViewerOptions } from "./routes.ts";

/** CORS for the panel's `/api/*` (the ingest routes always answer `*`). */
export type EventsCorsOptions = CorsOptions;

/** Options for the panel handler (shared by every framework adapter). */
export interface EventsPanelOptions<
  C extends Catalog | undefined = Catalog | undefined,
> extends Partial<Omit<EventsOptions<C>, "readonly">> {
  /**
   * The engine to serve. When omitted, one is built from the engine options on this object
   * (`store` is then required; `storage`, `projects`, `hooks`, … as for `createEvents`).
   */
  events?: Events<C>;
  /** Mount prefix, e.g. `"/events"`. Default `""` (root). */
  basePath?: string;
  /** Authentication of the `/api/*` routes. Default: anonymous. */
  auth?: AuthProvider;
  /** Authorization of the `/api/*` routes. Default: allow all. */
  authorization?: AuthorizationProvider;
  /** Viewer tokens (ADR 0008): verify `Bearer evt_…` and mint them at `POST …/viewer-tokens`. */
  viewer?: ViewerOptions;
  /**
   * Block the panel's admin mutations (deleting persons, projects, write keys; minting viewer
   * tokens) with 423. **Never blocks ingest** (that's the engine's `readonly`). Default: the
   * engine's `readonly`.
   */
  readonly?: boolean;
  /** UI title. Default `"@xtandard/events"`. */
  title?: string;
  /** Logo image URL shown in the navbar in place of the title. */
  logoUrl?: string;
  /** Override the directory the bundled UI is served from (default `./ui` beside this module). */
  uiDir?: string;
  /** CORS for the panel's API (a cross-origin widget). The ingest routes always allow `*`. */
  cors?: EventsCorsOptions;
  /**
   * The CSRF check on the panel's mutations (the kit's `checkCsrf`): a cross-site form-style
   * request (a form post, a bodyless `POST`) without a bearer token answers `403`, unless its
   * `Origin` is in `allowedOrigins` or allowed by `cors`. JSON bodies, `PUT` / `PATCH` / `DELETE`,
   * bearer tokens (viewer tokens included) and non-browser clients pass. **On by default**;
   * `false` turns it off. Never applies to the Segment ingest routes (`/v1/*`, public by design:
   * the write key is the credential).
   */
  csrf?: CsrfOptions | false;
  /** Read the client IP from forwarding headers (behind a proxy only). Default `false`. */
  trustProxy?: boolean;
  /** Public URL of this mount, for the analytics.js settings' `apiHost`. Default: per request. */
  publicUrl?: string;
  /** Serve the Segment ingest routes (`/v1/*`). Default `true`. */
  ingest?: boolean;
}

/** Return shape of {@link createFetchHandler}. */
export interface CreateFetchHandlerResult<C extends Catalog | undefined = Catalog | undefined> {
  /** Web-standard request handler; `info` carries the socket IP (Bun's server, or `{ ip }`). */
  fetch(request: Request, info?: ConnectionInfo): Promise<Response>;
  /** The engine (given or constructed): use it in-process. */
  events: Events<C>;
  /** The HTTP API as an OpenAPI 3.1 document (also served at `{basePath}/api/openapi.json`). */
  openapi(): Record<string, unknown>;
  /** Stop the panel's background work (the engine and store are the caller's to close). */
  close(): void;
}

const defaultAuth: AuthProvider = { authenticate: async () => ({ id: "anonymous" }) };
const defaultAuthorization: AuthorizationProvider = { authorize: async () => true };

/** Keys of {@link EventsPanelOptions} that are not engine options. */
const PANEL_KEYS = new Set([
  "events",
  "basePath",
  "auth",
  "authorization",
  "viewer",
  "readonly",
  "title",
  "logoUrl",
  "uiDir",
  "cors",
  "csrf",
  "trustProxy",
  "publicUrl",
  "ingest",
]);

function buildEngine<C extends Catalog | undefined>(options: EventsPanelOptions<C>): Events<C> {
  if (options.events) return options.events;
  if (!options.store) {
    throw new TypeError(
      "createFetchHandler requires either `events` (an engine) or `store` to build one.",
    );
  }
  const engineOptions: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(options)) {
    if (!PANEL_KEYS.has(key) && value !== undefined) engineOptions[key] = value;
  }
  return createEvents(engineOptions as unknown as EventsOptions<C>);
}

/**
 * Build the fetch handler: Segment ingest + the query / admin API + the panel UI.
 *
 * @example
 * ```ts
 * import { createEvents, createFetchHandler } from "@xtandard/events";
 * import { createMemoryEventStore } from "@xtandard/events/store/memory";
 * import { basicAuth } from "@xtandard/events/auth/basic";
 * import { rolesAuthorization } from "@xtandard/events/authorization/roles";
 *
 * const events = createEvents({ store: createMemoryEventStore(), projects: [{ id: "app", writeKeys: ["wk_dev"] }] });
 * const handler = createFetchHandler({
 *   events,
 *   basePath: "/events",
 *   auth: basicAuth({ users: [{ username: "admin", password: "dev", roles: ["admin"] }] }),
 *   authorization: rolesAuthorization(),
 *   viewer: { secret: process.env.EVENTS_VIEWER_SECRET! },
 * });
 * Bun.serve({ port: 3000, fetch: handler.fetch }); // Bun passes its server: the socket IP is used
 * ```
 */
export function createFetchHandler<C extends Catalog | undefined = Catalog | undefined>(
  options: EventsPanelOptions<C>,
): CreateFetchHandlerResult<C> {
  const basePath = normalizeBasePath(options.basePath);
  const events = buildEngine(options);
  const readonly = options.readonly ?? events.readonly;
  const title = options.title ?? "@xtandard/events";
  const uiDir = options.uiDir ?? resolveUiDir(import.meta.url);
  const openapi = () => buildOpenApiDocument({ basePath, title, ingest: options.ingest !== false });

  const ctx: ApiContext = {
    events: events as Events<never>,
    authorization: options.authorization ?? defaultAuthorization,
    title,
    basePath,
    readonly,
    viewer: options.viewer ?? null,
    openapi,
    ...(options.logoUrl !== undefined ? { logoUrl: options.logoUrl } : {}),
  };
  if (options.viewer && !options.viewer.secret) {
    throw new TypeError("createFetchHandler: `viewer.secret` must be a non-empty string");
  }
  if (options.viewer?.maxExpiresIn !== undefined) {
    let max: number;
    try {
      max = durationToMs(options.viewer.maxExpiresIn);
    } catch {
      max = Number.NaN;
    }
    if (!(max > 0)) {
      throw new TypeError("createFetchHandler: `viewer.maxExpiresIn` must be a positive duration");
    }
  }
  const router = createApiRouter(ctx, options.auth ?? defaultAuth);

  const panel: PanelHandler = createPanelHandler({
    basePath,
    title,
    ...(options.logoUrl !== undefined ? { logoUrl: options.logoUrl } : {}),
    readonly,
    globalName: "__EVENTS_CONFIG__",
    uiDir,
    ...(options.cors ? { cors: options.cors } : {}),
    ...(options.csrf !== undefined ? { csrf: options.csrf } : {}),
    api: router.handle,
    openapi,
  });

  const ingest: IngestHandler | null =
    options.ingest === false
      ? null
      : createIngestHandler({
          events: events as Events<never>,
          basePath,
          ...(options.trustProxy !== undefined ? { trustProxy: options.trustProxy } : {}),
          ...(options.publicUrl !== undefined ? { publicUrl: options.publicUrl } : {}),
          ...(options.now ? { now: options.now } : {}),
        });

  return {
    async fetch(request, info) {
      if (ingest) {
        const path = stripBasePath(new URL(request.url).pathname, basePath);
        const answered = await ingest.handle(request, path, info);
        if (answered) return answered;
      }
      const ip = connectionIp(request, info);
      return panel.fetch(request, ip ? { ip } : {});
    },
    events,
    openapi,
    close() {
      void panel.close();
    },
  };
}

/**
 * Projects and write keys on kit KV storage (ADR 0002), plus static projects declared in code.
 *
 * - `evt/projects/{id}` → {@link Project}; `evt/keys/{writeKey}` → {@link WriteKey} (one key per
 *   write key, so the ingest lookup is one `get`).
 * - Write-key lookups are cached in-process for 30 s (positive and negative); create and revoke
 *   invalidate the entry in this process, other processes see a revocation within the TTL.
 * - Static projects (`createEvents({ projects: [...] })`) need no storage and are read-only:
 *   mutating one throws {@link ReadonlyError}.
 * - The engine's `defaultProject` always exists: until it is stored it reads as an implicit
 *   project with the engine defaults, and updating it stores it.
 *
 * Hooks are the engine's business; this module only reads and writes.
 *
 * @module
 */

import { ValidationError } from "@xtandard/kit/util";
import { NotFoundError, ReadonlyError, UnknownProjectError } from "./errors.ts";
import { normalizeTimeZone, UTC } from "./reports/zone.ts";
import { projectKey, projectsPrefix, writeKeyKey, writeKeysPrefix } from "./keys.ts";
import type { BotMode, ClientGroupsMode, IpMode, Project, WriteKey } from "./schema.ts";
import type { EventsStorage } from "./storage/contract.ts";

/** The project id grammar: lowercase, digits, `_` and `-`, 1–63 characters. */
export const PROJECT_ID_REGEX = /^[a-z0-9][a-z0-9_-]{0,62}$/;

/** A managed write key: `wk_` + 32 url-safe characters. */
export const WRITE_KEY_REGEX = /^wk_[A-Za-z0-9_-]{32}$/;

/** How long a write-key lookup is cached in-process. */
export const WRITE_KEY_CACHE_MS = 30_000;

/** A project declared in code (`createEvents({ projects })`): read-only, no storage. */
export interface StaticProjectInput {
  id: string;
  name?: string;
  /** Any non-empty strings; they never expire and can't be revoked at runtime. */
  writeKeys?: readonly string[];
  ipMode?: IpMode;
  botMode?: BotMode;
  /** Account data from write-key ingest (default `"trust"`). */
  clientGroups?: ClientGroupsMode;
  /** IANA time zone of the project's reports (default `"UTC"`, ADR 0014). */
  timezone?: string;
}

/** Input of `projects.create()`. */
export interface CreateProjectInput {
  id: string;
  name?: string;
  ipMode?: IpMode;
  botMode?: BotMode;
  /** Account data from write-key ingest (default `"trust"`). */
  clientGroups?: ClientGroupsMode;
  /** IANA time zone of the project's reports (default `"UTC"`, ADR 0014). */
  timezone?: string;
}

/** Input of `projects.update()`. */
export interface UpdateProjectInput {
  name?: string;
  ipMode?: IpMode;
  botMode?: BotMode;
  /** Account data from write-key ingest (default `"trust"`). */
  clientGroups?: ClientGroupsMode;
  /** IANA time zone of the project's reports (ADR 0014). */
  timezone?: string;
}

/** Input of `keys.create()`. */
export interface CreateWriteKeyInput {
  /** A label for humans ("web", "ios"). Default `""`. */
  label?: string;
}

const IP_MODES: readonly IpMode[] = ["hash", "drop", "keep"];
const BOT_MODES: readonly BotMode[] = ["drop", "keep"];
const CLIENT_GROUPS: readonly ClientGroupsMode[] = ["trust", "ignore"];
const EPOCH = new Date(0).toISOString();

/** Throw a {@link ValidationError} unless `id` is a valid project id. */
export function assertProjectId(id: unknown, path = "id"): asserts id is string {
  if (typeof id !== "string" || !PROJECT_ID_REGEX.test(id)) {
    throw new ValidationError([
      { path, message: "must match [a-z0-9][a-z0-9_-]{0,62} (lowercase, 1–63 characters)" },
    ]);
  }
}

function assertModes(input: {
  ipMode?: unknown;
  botMode?: unknown;
  clientGroups?: unknown;
  name?: unknown;
  timezone?: unknown;
}): void {
  const issues = [];
  if (input.timezone !== undefined) {
    try {
      normalizeTimeZone(input.timezone, "timezone");
    } catch {
      issues.push({ path: "timezone", message: "must be an IANA time zone name" });
    }
  }
  if (input.ipMode !== undefined && !IP_MODES.includes(input.ipMode as IpMode)) {
    issues.push({ path: "ipMode", message: `must be one of ${IP_MODES.join(", ")}` });
  }
  if (input.botMode !== undefined && !BOT_MODES.includes(input.botMode as BotMode)) {
    issues.push({ path: "botMode", message: `must be one of ${BOT_MODES.join(", ")}` });
  }
  if (
    input.clientGroups !== undefined &&
    !CLIENT_GROUPS.includes(input.clientGroups as ClientGroupsMode)
  ) {
    issues.push({ path: "clientGroups", message: `must be one of ${CLIENT_GROUPS.join(", ")}` });
  }
  if (input.name !== undefined && (typeof input.name !== "string" || input.name.length > 200)) {
    issues.push({ path: "name", message: "must be a string of at most 200 characters" });
  }
  if (issues.length) throw new ValidationError(issues);
}

/** A new managed write key: `wk_` + 32 url-safe characters (192 random bits, base64url). */
export function generateWriteKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return `wk_${btoa(binary).replace(/\+/g, "-").replace(/\//g, "_")}`;
}

/** Options for {@link createProjectRegistry}. */
export interface ProjectRegistryOptions {
  storage: EventsStorage;
  projects?: readonly StaticProjectInput[];
  defaultProject: string;
  /** Defaults for new projects. */
  defaults: { ipMode: IpMode; botMode: BotMode };
  now: () => number;
  /** Write-key cache TTL, ms. Default {@link WRITE_KEY_CACHE_MS}. */
  cacheMs?: number;
}

/** Projects + write keys over KV storage and static declarations. */
export interface ProjectRegistry {
  /** A project, or `null`. */
  get(id: string): Promise<Project | null>;
  /** A project, or {@link UnknownProjectError}. */
  require(id: string): Promise<Project>;
  /** Every project (static first, then stored, by id). */
  list(): Promise<Project[]>;
  /** Validate a creation and build the project, without writing (throws like `create`). */
  draftCreate(input: CreateProjectInput): Promise<Project>;
  create(input: CreateProjectInput): Promise<Project>;
  /** Validate an update and build `[next, previous]`, without writing. */
  draftUpdate(id: string, patch: UpdateProjectInput): Promise<[Project, Project]>;
  /** Returns `[next, previous]`. */
  update(id: string, patch: UpdateProjectInput): Promise<[Project, Project]>;
  /** Removes the project and its write keys; returns the removed project. */
  delete(id: string): Promise<Project>;
  /** Validate and build a new write key, without writing. */
  draftKey(project: string, input?: CreateWriteKeyInput): Promise<WriteKey>;
  /** Store a key built by {@link ProjectRegistry.draftKey}. */
  saveKey(key: WriteKey): Promise<void>;
  /** A write key as stored (revoked included; static keys too), uncached; `null` if unknown. */
  getKey(key: string): Promise<WriteKey | null>;
  /** Whether a write key is declared in code. */
  isStaticKey(key: string): boolean;
  /** Create a write key for a project. */
  createKey(project: string, input?: CreateWriteKeyInput): Promise<WriteKey>;
  /** A project's write keys (static and stored, revoked included), newest first. */
  listKeys(project: string): Promise<WriteKey[]>;
  /** Revoke a stored key; returns it (already revoked: unchanged). */
  revokeKey(key: string): Promise<WriteKey>;
  /** The active write key, or `null` (unknown or revoked). Cached for the TTL. */
  lookupKey(key: string): Promise<WriteKey | null>;
  /** Whether a project id is declared in code. */
  isStatic(id: string): boolean;
}

/** Build the registry the engine uses for `projects.*`, `keys.*` and ingest key lookups. */
export function createProjectRegistry(options: ProjectRegistryOptions): ProjectRegistry {
  const { storage, defaults, now } = options;
  const ttl = options.cacheMs ?? WRITE_KEY_CACHE_MS;
  const statics = new Map<string, Project>();
  const staticKeys = new Map<string, WriteKey>();
  for (const input of options.projects ?? []) {
    assertProjectId(input.id, "projects[].id");
    assertModes(input);
    if (statics.has(input.id)) {
      throw new ValidationError([
        { path: "projects", message: `duplicate project ${JSON.stringify(input.id)}` },
      ]);
    }
    statics.set(input.id, {
      id: input.id,
      name: input.name ?? input.id,
      ipMode: input.ipMode ?? defaults.ipMode,
      botMode: input.botMode ?? defaults.botMode,
      clientGroups: input.clientGroups ?? "trust",
      timezone: normalizeTimeZone(input.timezone, "timezone"),
      static: true,
      createdAt: EPOCH,
      updatedAt: EPOCH,
    });
    for (const key of input.writeKeys ?? []) {
      if (typeof key !== "string" || key.length === 0) {
        throw new ValidationError([
          { path: "projects[].writeKeys", message: "must be non-empty strings" },
        ]);
      }
      if (staticKeys.has(key)) {
        throw new ValidationError([
          { path: "projects[].writeKeys", message: "a write key maps to one project" },
        ]);
      }
      staticKeys.set(key, {
        key,
        project: input.id,
        label: "static",
        createdAt: EPOCH,
        revokedAt: null,
      });
    }
  }

  const cache = new Map<string, { value: WriteKey | null; expires: number }>();
  const iso = () => new Date(now()).toISOString();

  const implicitDefault = (): Project => ({
    id: options.defaultProject,
    name: "Default",
    ipMode: defaults.ipMode,
    botMode: defaults.botMode,
    clientGroups: "trust",
    timezone: UTC,
    createdAt: EPOCH,
    updatedAt: EPOCH,
  });

  const stored = async (id: string): Promise<Project | null> =>
    ((await storage.getItem(projectKey(id))) as Project | null) ?? null;

  const assertMutable = (id: string): void => {
    if (statics.has(id)) {
      throw new ReadonlyError(`Project ${JSON.stringify(id)} is declared in code (read-only)`);
    }
  };

  const registry: ProjectRegistry = {
    isStatic: (id) => statics.has(id),

    async get(id) {
      const fixed = statics.get(id);
      if (fixed) return fixed;
      if (typeof id !== "string" || !PROJECT_ID_REGEX.test(id)) return null;
      const found = await stored(id);
      if (found) return found;
      return id === options.defaultProject ? implicitDefault() : null;
    },

    async require(id) {
      const project = await registry.get(id);
      if (!project) throw new UnknownProjectError(id);
      return project;
    },

    async list() {
      const keys = (await storage.getKeys(projectsPrefix())).sort();
      const out = [...statics.values()];
      const items = await Promise.all(keys.map((k) => storage.getItem(k)));
      for (const item of items) {
        const p = item as Project | null;
        if (p && !statics.has(p.id)) out.push(p);
      }
      if (!out.some((p) => p.id === options.defaultProject)) out.push(implicitDefault());
      return out.sort((a, b) =>
        a.static === b.static ? (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) : a.static ? -1 : 1,
      );
    },

    async create(input) {
      const project = await registry.draftCreate(input);
      await storage.setItem(projectKey(project.id), project);
      return project;
    },

    async draftCreate(input) {
      assertProjectId(input?.id);
      assertModes(input);
      assertMutable(input.id);
      if (await stored(input.id)) {
        throw new ValidationError([
          { path: "id", message: `project ${JSON.stringify(input.id)} already exists` },
        ]);
      }
      const at = iso();
      const project: Project = {
        id: input.id,
        name: input.name ?? input.id,
        ipMode: input.ipMode ?? defaults.ipMode,
        botMode: input.botMode ?? defaults.botMode,
        clientGroups: input.clientGroups ?? "trust",
        timezone: normalizeTimeZone(input.timezone, "timezone"),
        createdAt: at,
        updatedAt: at,
      };
      return project;
    },

    async update(id, patch) {
      const [next, previous] = await registry.draftUpdate(id, patch);
      await storage.setItem(projectKey(id), next);
      return [next, previous];
    },

    async draftUpdate(id, patch) {
      assertMutable(id);
      assertModes(patch ?? {});
      const previous = await registry.require(id);
      const next: Project = {
        ...previous,
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.ipMode !== undefined ? { ipMode: patch.ipMode } : {}),
        ...(patch.botMode !== undefined ? { botMode: patch.botMode } : {}),
        ...(patch.clientGroups !== undefined ? { clientGroups: patch.clientGroups } : {}),
        ...(patch.timezone !== undefined
          ? { timezone: normalizeTimeZone(patch.timezone, "timezone") }
          : {}),
        updatedAt: iso(),
      };
      if (previous.createdAt === EPOCH) next.createdAt = next.updatedAt;
      return [next, previous];
    },

    async delete(id) {
      assertMutable(id);
      const project = await stored(id);
      if (!project) throw new UnknownProjectError(id);
      for (const key of await registry.listKeys(id)) {
        await storage.removeItem(writeKeyKey(key.key));
        cache.delete(key.key);
      }
      await storage.removeItem(projectKey(id));
      return project;
    },

    async createKey(project, input = {}) {
      const key = await registry.draftKey(project, input);
      await registry.saveKey(key);
      return key;
    },

    async saveKey(key) {
      await storage.setItem(writeKeyKey(key.key), key);
      cache.delete(key.key);
    },

    isStaticKey: (key) => staticKeys.has(key),

    async getKey(key) {
      if (typeof key !== "string" || key.length === 0) return null;
      return staticKeys.get(key) ?? ((await storage.getItem(writeKeyKey(key))) as WriteKey | null);
    },

    async draftKey(project, input = {}) {
      assertMutable(project);
      await registry.require(project);
      if (
        input.label !== undefined &&
        (typeof input.label !== "string" || input.label.length > 200)
      ) {
        throw new ValidationError([
          { path: "label", message: "must be a string of at most 200 characters" },
        ]);
      }
      const key: WriteKey = {
        key: generateWriteKey(),
        project,
        label: input.label ?? "",
        createdAt: iso(),
        revokedAt: null,
      };
      return key;
    },

    async listKeys(project) {
      const out: WriteKey[] = [...staticKeys.values()].filter((k) => k.project === project);
      const keys = await storage.getKeys(writeKeysPrefix());
      const items = await Promise.all(keys.map((k) => storage.getItem(k)));
      const mine = items
        .map((item) => item as WriteKey | null)
        .filter((k): k is WriteKey => !!k && k.project === project)
        .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
      return [...out, ...mine];
    },

    async revokeKey(key) {
      if (staticKeys.has(key)) {
        throw new ReadonlyError("A write key declared in code can't be revoked at runtime");
      }
      const found = (await storage.getItem(writeKeyKey(key))) as WriteKey | null;
      if (!found) throw new NotFoundError("Write key not found");
      cache.delete(key);
      if (found.revokedAt) return found;
      const next: WriteKey = { ...found, revokedAt: iso() };
      await storage.setItem(writeKeyKey(key), next);
      return next;
    },

    async lookupKey(key) {
      if (typeof key !== "string" || key.length === 0 || key.length > 200) return null;
      const fixed = staticKeys.get(key);
      if (fixed) return fixed;
      const t = now();
      const hit = cache.get(key);
      if (hit && hit.expires > t) return hit.value;
      const found = (await storage.getItem(writeKeyKey(key))) as WriteKey | null;
      const value = found && !found.revokedAt ? found : null;
      cache.set(key, { value, expires: t + ttl });
      if (cache.size > 10_000) cache.delete(cache.keys().next().value as string);
      return value;
    },
  };
  return registry;
}

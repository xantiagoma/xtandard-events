/**
 * `xtandard-events` CLI. Operates on the same event store and config storage your app uses:
 *
 * - the **event store** via `--store memory | sqlite:<file> | postgres:<url> | …` (see
 *   `openStore`; or `EVENTS_STORE`;
 *   with neither, `DATABASE_URL` / `POSTGRES_URL` selects Postgres, else
 *   `sqlite:./.events/events.db`). SQLite runs on `bun:sqlite` under Bun and on `@libsql/client`
 *   under Node;
 * - the **config storage** (projects, write keys) via `--storage` (or `STORAGE_DRIVER` + the
 *   driver env vars, like the siblings); default `store`: the event store's own KV table
 *   (`store.kv()`), memory for the memory store.
 *
 * Every command migrates the store first (idempotent). Commands: `serve` (ingest + API + panel),
 * `import` (Segment / Jitsu dumps → `ingest`), `export` (NDJSON), `projects list|create`,
 * `keys create|list|revoke`, `maintenance rebuild-rollups|reconcile` (ADR 0015), `migrate`.
 *
 * @module
 */

import {
  buildAuthFromEnv,
  describeStorage,
  env as kitEnv,
  isMainModule,
  isTruthy,
  parseArgs as kitParseArgs,
  pkgVersion as kitPkgVersion,
  serve as kitServe,
  storageFromEnv,
  storageRegistryFrom,
  type Env,
  type RunningServer,
  type StorageRole,
} from "@xtandard/kit/cli";
import type { Events } from "./engine.ts";
import type { EventType, StoredEvent } from "./schema.ts";
import type { EventsStorage } from "./storage/contract.ts";
import type { EventStore } from "./store/contract.ts";

/** Config-storage drivers the CLI can build (`store` = the event store's KV table). */
export type StorageDriver =
  | "store"
  | "memory"
  | "file"
  | "redis"
  | "postgres"
  | "mongodb"
  | "sqlite"
  | "libsql";

const STORAGE_DRIVERS: readonly StorageDriver[] = [
  "store",
  "memory",
  "file",
  "redis",
  "postgres",
  "mongodb",
  "sqlite",
  "libsql",
];

/** The storage role: the wrapped drivers' persisted defaults; each `STORAGE_*` env var overrides. */
const STORAGE_ROLE: StorageRole = {
  name: "STORAGE",
  defaults: {
    driver: "store",
    prefix: "xtandard:events",
    pgTable: "xtandard_events_kv",
    mongoDb: "xtandard_events",
    mongoCollection: "xtandard_events_kv",
    sqlitePath: "./.events/config.sqlite",
    sqliteTable: "xtandard_events_kv",
    libsqlUrl: "file:./.events/config.db",
    fileDir: "./.events/config",
  },
};

/** The default event store when nothing selects one. */
export const DEFAULT_STORE = "sqlite:./.events/events.db";

/**
 * This package's entries, loaded lazily so optional peers load only when chosen. From
 * TypeScript source (tests, the standalone app) the entries are `./entry-*.ts`; compiled, the
 * sibling `./entry-*.mjs`.
 */
const entry =
  (name: string) =>
  <T = unknown>(): Promise<T> => {
    const ext = import.meta.url.endsWith(".ts") ? ".ts" : ".mjs";
    return import(/* @vite-ignore */ new URL(`./entry-${name}${ext}`, import.meta.url).href);
  };
const STORAGE_REGISTRY = storageRegistryFrom({
  memory: entry("storage-memory"),
  file: entry("storage-file"),
  redis: entry("storage-redis"),
  postgres: entry("storage-postgres"),
  mongodb: entry("storage-mongodb"),
  sqlite: entry("storage-sqlite"),
  libsql: entry("storage-libsql"),
});

/** An opened event store, with what it needs to close. */
export interface OpenedStore {
  store: EventStore & { kv?: () => EventsStorage };
  /** The store spec, with any password redacted. */
  description: string;
  /**
   * The config storage `--storage store` means when the store has no `kv()`: `memory` for the
   * memory store (the default), `file` for DuckDB (persisted in `STORAGE_FILE_DIR`).
   */
  configFallback?: "memory" | "file";
  close(): Promise<void>;
}

const redact = (url: string): string => url.replace(/\/\/([^:/@]+):[^@]*@/, "//$1:***@");

/** Resolve the `--store` spec: flag, `EVENTS_STORE`, a Postgres URL in env, else the default. */
export function resolveStoreSpec(flag: string | undefined, source: Env): string {
  if (flag) return flag;
  const fromEnv = kitEnv("EVENTS_STORE", "", source);
  if (fromEnv) return fromEnv;
  const pg = kitEnv("DATABASE_URL", "", source) || kitEnv("POSTGRES_URL", "", source);
  if (pg) return `postgres:${pg}`;
  return DEFAULT_STORE;
}

/** Open an event store from a `--store` spec (see the usage text for the schemes). */
export async function openStore(spec: string): Promise<OpenedStore> {
  if (spec.startsWith("duckdb:")) {
    const file = spec.slice("duckdb:".length);
    if (!file)
      throw new UsageError('--store duckdb:<file> needs a file (e.g. "duckdb:./events.duckdb")');
    const { createDuckdbEventStore } = await loadDuckdbEntry();
    if (file !== ":memory:") {
      const [{ mkdir }, { dirname, resolve }] = await Promise.all([
        import("node:fs/promises"),
        import("node:path"),
      ]);
      await mkdir(dirname(resolve(file)), { recursive: true });
    }
    const store = createDuckdbEventStore({ path: file });
    return {
      store,
      description: `duckdb:${file}`,
      configFallback: "file",
      close: () => store.close(),
    };
  }
  if (spec === "memory") {
    const { createMemoryEventStore } =
      await entry("store-memory")<typeof import("./entry-store-memory.ts")>();
    return { store: createMemoryEventStore(), description: "memory", close: async () => {} };
  }
  if (spec.startsWith("sqlite:")) {
    const file = spec.slice("sqlite:".length);
    if (!file)
      throw new UsageError('--store sqlite:<file> needs a file (e.g. "sqlite:./events.db")');
    const { createSqliteEventStore } =
      await entry("store-sqlite")<typeof import("./entry-store-sqlite.ts")>();
    if (file !== ":memory:") {
      const [{ mkdir }, { dirname, resolve }] = await Promise.all([
        import("node:fs/promises"),
        import("node:path"),
      ]);
      await mkdir(dirname(resolve(file)), { recursive: true });
    }
    if ((globalThis as { Bun?: unknown }).Bun) {
      const { Database } = await import("bun:sqlite" as string);
      const { drizzle } = await import("drizzle-orm/bun-sqlite" as string);
      const sqlite = new Database(file, { create: true });
      sqlite.exec("PRAGMA journal_mode = WAL;");
      return {
        store: createSqliteEventStore({ db: drizzle(sqlite) }),
        description: `sqlite:${file}`,
        close: async () => sqlite.close(),
      };
    }
    const { createClient } = await import("@libsql/client" as string);
    const { drizzle } = await import("drizzle-orm/libsql" as string);
    const client = createClient({ url: file === ":memory:" ? ":memory:" : `file:${file}` });
    return {
      store: createSqliteEventStore({ db: drizzle(client) }),
      description: `sqlite:${file} (libsql)`,
      close: async () => client.close(),
    };
  }
  if (spec.startsWith("postgres:") || spec.startsWith("postgresql:")) {
    const url = spec.startsWith("postgres:postgres")
      ? spec.slice("postgres:".length)
      : spec.startsWith("postgres://") || spec.startsWith("postgresql://")
        ? spec
        : spec.slice(spec.indexOf(":") + 1);
    const { createPostgresEventStore } =
      await entry("store-postgres")<typeof import("./entry-store-postgres.ts")>();
    const pg = (await import("pg" as string)) as {
      default?: { Pool: new (o: object) => { end(): Promise<void> } };
      Pool?: new (o: object) => { end(): Promise<void> };
    };
    const Pool = (pg.Pool ?? pg.default?.Pool)!;
    const { drizzle } = await import("drizzle-orm/node-postgres" as string);
    const pool = new Pool({ connectionString: url });
    return {
      store: createPostgresEventStore({ db: drizzle(pool) }),
      description: `postgres:${redact(url)}`,
      close: async () => pool.end(),
    };
  }
  if (spec.startsWith("timescale:")) {
    const url = afterScheme(spec, "timescale", ["postgres:", "postgresql:"]);
    const { createTimescaleEventStore } =
      await entry("store-timescale")<typeof import("./entry-store-timescale.ts")>();
    const pg = (await import("pg" as string)) as {
      default?: { Pool: new (o: object) => { end(): Promise<void> } };
      Pool?: new (o: object) => { end(): Promise<void> };
    };
    const Pool = (pg.Pool ?? pg.default?.Pool)!;
    const { drizzle } = await import("drizzle-orm/node-postgres" as string);
    const pool = new Pool({ connectionString: url });
    return {
      store: createTimescaleEventStore({ db: drizzle(pool) }),
      description: `timescale:${redact(url)}`,
      close: async () => pool.end(),
    };
  }
  if (spec.startsWith("mysql:") || spec.startsWith("mariadb:")) {
    const scheme = spec.startsWith("mysql:") ? "mysql" : "mariadb";
    const url = afterScheme(spec, scheme, ["mysql:", "mariadb:"]).replace(/^mariadb:/, "mysql:");
    const { createMysqlEventStore } =
      await entry("store-mysql")<typeof import("./entry-store-mysql.ts")>();
    const mysql = (await import("mysql2/promise" as string)) as {
      default?: { createPool(o: object): { end(): Promise<void> } };
      createPool?: (o: object) => { end(): Promise<void> };
    };
    const createPool = (mysql.createPool ?? mysql.default?.createPool)!;
    const { drizzle } = await import("drizzle-orm/mysql2" as string);
    const pool = createPool({ uri: url });
    return {
      store: createMysqlEventStore({ db: drizzle({ client: pool }) }),
      description: `${scheme}:${redact(url)}`,
      close: async () => pool.end(),
    };
  }
  if (spec.startsWith("clickhouse:")) {
    const raw = afterScheme(spec, "clickhouse", ["http:", "https:"]);
    const parsed = new URL(raw);
    const username = decodeURIComponent(parsed.username) || undefined;
    const password = decodeURIComponent(parsed.password) || undefined;
    const database = parsed.pathname.replace(/^\/+/, "") || undefined;
    parsed.username = "";
    parsed.password = "";
    parsed.pathname = "/";
    const { createClickhouseEventStore } =
      await entry("store-clickhouse")<typeof import("./entry-store-clickhouse.ts")>();
    const store = createClickhouseEventStore({
      url: parsed.toString().replace(/\/$/, ""),
      ...(database ? { database } : {}),
      ...(username ? { username } : {}),
      ...(password ? { password } : {}),
    });
    return {
      store,
      description: `clickhouse:${redact(raw)}`,
      configFallback: "file",
      close: async () => {},
    };
  }
  if (spec.startsWith("mongodb:") || spec.startsWith("mongodb+srv:")) {
    const url = spec.startsWith("mongodb:mongodb") ? spec.slice("mongodb:".length) : spec;
    const dbName = new URL(url).pathname.replace(/^\/+/, "") || undefined;
    const { createMongoEventStore } =
      await entry("store-mongodb")<typeof import("./entry-store-mongodb.ts")>();
    const store = createMongoEventStore({ url, ...(dbName ? { dbName } : {}) });
    return {
      store,
      description: `mongodb:${redact(url)}`,
      close: () => store.close(),
    };
  }
  throw new UsageError(
    `Unknown --store "${spec}" (expected memory, sqlite:<file>, postgres:<url>, timescale:<url>, mysql:<url>, mariadb:<url>, clickhouse:<url>, mongodb:<url> or duckdb:<file>)`,
  );
}

/**
 * The URL in a `--store <scheme>:<url>` spec. `mysql:mysql://…` and `mysql://…` are the same;
 * `protocols` are the URL schemes that may follow the store scheme.
 */
function afterScheme(spec: string, scheme: string, protocols: readonly string[]): string {
  const rest = spec.slice(scheme.length + 1);
  if (protocols.some((p) => rest.startsWith(p))) return rest;
  if (protocols.some((p) => spec.startsWith(`${p}//`))) return spec;
  if (!rest) throw new UsageError(`--store ${scheme}:<url> needs a URL`);
  return `${protocols[0]}${rest.startsWith("//") ? "" : "//"}${rest}`;
}

/** `store/duckdb` (needs the optional `@duckdb/node-api` peer: a clear error without it). */
async function loadDuckdbEntry(): Promise<typeof import("./entry-store-duckdb.ts")> {
  try {
    return await entry("store-duckdb")<typeof import("./entry-store-duckdb.ts")>();
  } catch (error) {
    const message = (error as Error).message ?? "";
    if (/@duckdb\/node-api/.test(message)) {
      throw new UsageError(
        "DuckDB (the duckdb: store, Parquet files) needs the @duckdb/node-api package: npm install @duckdb/node-api",
      );
    }
    throw error;
  }
}

/** Build the config storage (`store` = the event store's KV table; memory for the memory store). */
export async function buildStorage(
  driver: StorageDriver,
  opened: OpenedStore,
  source: Env,
): Promise<EventsStorage> {
  if (driver === "store") {
    if (opened.store.kv) return opened.store.kv();
    if (opened.configFallback === "file") {
      return storageFromEnv<EventsStorage>({
        role: STORAGE_ROLE,
        drivers: STORAGE_REGISTRY as never,
        env: { ...source, STORAGE_DRIVER: "file" },
        allowed: ["file"],
      });
    }
    const { createMemoryStorage } =
      await entry("storage-memory")<typeof import("./entry-storage-memory.ts")>();
    return createMemoryStorage();
  }
  return storageFromEnv<EventsStorage>({
    role: STORAGE_ROLE,
    drivers: STORAGE_REGISTRY as never,
    env: { ...source, STORAGE_DRIVER: driver },
    allowed: STORAGE_DRIVERS.filter((d) => d !== "store"),
  });
}

/** Minimal flag/value argv parser: `--key value`, `--key=value` and boolean flags. */
export function parseArgs(argv: string[]): {
  _: string[];
  flags: Record<string, string | boolean>;
} {
  const { _, flags } = kitParseArgs(argv, {
    short: { h: "help", v: "version", o: "out", p: "project" },
    boolean: ["help", "version", "json", "dry-run"],
  });
  return { _: [..._], flags: { ...flags } };
}

const pkgVersion = (): Promise<string> => kitPkgVersion(import.meta.url);

function helpText(version: string): string {
  return `xtandard-events v${version} — Segment-compatible event tracking and product analytics

Usage:
  xtandard-events <command> [options]
  npx @xtandard/events <command> …     # or: bunx @xtandard/events …

Commands:
  serve [--port <n>]                  Run ingest (/v1/*) + the API (/api/*) + the admin panel.
  import --format segment|jitsu <file> --project <id> [--type <call>] [--dry-run]
                                      Import a Segment export (JSON / NDJSON messages, or
                                      warehouse rows) or Jitsu events. Idempotent (messageId).
  import --format parquet <file> --project <id>
                                      Load a Parquet export back (raw events, idempotent).
  export --project <id> [--from <iso>] [--to <iso>] [--format ndjson|parquet] [--out <file>]
                                      Every event in range as NDJSON (stdout by default), or
                                      Parquet (--out required; any store, via DuckDB).
  projects list [--json]              List projects.
  projects create <id> [--name <n>] [--ip-mode hash|drop|keep] [--bot-mode drop|keep]
  keys list --project <id> [--json]   List write keys.
  keys create --project <id> [--label <l>]
                                      Create a write key (printed).
  keys revoke <key>                   Revoke a write key.
  maintenance rebuild-rollups --project <id>
                                      Recount the daily rollups from the events (MongoDB,
                                      ClickHouse: a crash can leave them stale).
  maintenance reconcile --project <id> [--grace-ms <n>]
                                      Repair persons / identities left by racing writers or a
                                      crash (ClickHouse, MongoDB); counts unresolved events.
  migrate                            Create the event-store tables (every command does it too).

Global options:
  --store <spec>                      memory | sqlite:<file> | postgres:<url> | timescale:<url> |
                                      mysql:<url> | mariadb:<url> | clickhouse:<url> |
                                      mongodb:<url> | duckdb:<file>
                                      Env: EVENTS_STORE; else DATABASE_URL / POSTGRES_URL → postgres;
                                      else ${DEFAULT_STORE}.
  --storage <driver>                  Projects + write keys: ${STORAGE_DRIVERS.join(" | ")}
                                      (env STORAGE_DRIVER, default store = the event store's KV table).
  --json                              Machine-readable output.
  -h, --help                          Show this help.
  -v, --version                       Print the version.

Environment variables (\`serve\` / standalone):
  PORT            3000        Port to listen on (or --port).
  BASE_PATH       ""          URL prefix, e.g. "/events".
  TITLE                       Navbar wordmark.
  LOGO_URL                    Logo image URL.
  READONLY        1|true      Block admin writes (423). Ingest still works.
  WRITE_KEY                   A static write key for the project PROJECT (default "default").
  PROJECT         default     The project WRITE_KEY maps to (declared in code: read-only).
  VIEWER_SECRET               Enable viewer tokens (evt_…, the widget).
  TRUST_PROXY     1|true      Read client IP / host from X-Forwarded-* (behind a proxy only).
  PUBLIC_URL                  Public URL of the mount (analytics.js settings' apiHost).
  IP_SALT                     Secret of the daily IP hash salt (set it in production).
  AUTH_MODE       none|basic  Panel authentication (default none).
  AUTH_USERNAME   admin       Username for basic auth.
  AUTH_ROLE       admin       Panel role of that user (viewer | analyst | admin).
  AUTH_PASSWORD_HASH          scrypt hash (preferred).
  AUTH_PASSWORD               Plaintext password (dev only).
  Config storage drivers: REDIS_URL, STORAGE_PREFIX, STORAGE_PG_TABLE, MONGO_URL, MONGO_DB,
  STORAGE_FILE_DIR, STORAGE_SQLITE_PATH, LIBSQL_URL, LIBSQL_AUTH_TOKEN (see docs/CLI.md).

Examples:
  # Local panel + ingest on SQLite, one write key:
  WRITE_KEY=wk_dev npx @xtandard/events serve --port 3000

  # Move a Segment export in:
  xtandard-events import --format segment ./segment-export.ndjson --project app --store sqlite:./events.db

  # Back up a month as NDJSON, or as Parquet (needs @duckdb/node-api):
  xtandard-events export --project app --from 2026-11-01 --to 2026-12-01 --out nov.ndjson
  xtandard-events export --project app --format parquet --out app.parquet

Docs: https://me.xantiagoma.com/xtandard-events/
`;
}

const str = (v: string | boolean | undefined): string | undefined =>
  typeof v === "string" ? v : undefined;

function required(flags: Record<string, string | boolean>, keys: string[], usage: string): void {
  const missing = keys.filter((k) => typeof flags[k] !== "string");
  if (missing.length) {
    throw new UsageError(`Missing ${missing.map((k) => `--${k}`).join(", ")}\nUsage: ${usage}`);
  }
}

/** A usage problem: printed without the "Error:" prefix, exit code 1. */
class UsageError extends Error {}

/** Where the CLI writes, and its env (tests pass their own). */
export interface CliIo {
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  env?: Env;
  /** `serve`: resolve with the running server instead of never resolving. */
  returnServer?: boolean;
  /** `serve`: called with the running server (tests). */
  onServe?: (server: RunningServer) => void;
}

const COMMANDS = ["serve", "import", "export", "projects", "keys", "maintenance", "migrate"];
const CLI_ACTOR = { id: "cli", type: "system" as const, name: "xtandard-events CLI" };

/** Most bytes per ingest call (Segment's batch limit is 500 KB). */
const CHUNK_BYTES = 400 * 1024;
const CHUNK_MESSAGES = 1000;

/** Entry point. Returns the process exit code (0 ok, 1 error). */
export async function run(argv: string[], io: CliIo = {}): Promise<number> {
  const out = io.stdout ?? ((t: string) => void process.stdout.write(t));
  const err = io.stderr ?? ((t: string) => void process.stderr.write(t));
  const source: Env = io.env ?? (process.env as Env);
  const print = (value: unknown) => out(`${JSON.stringify(value, null, 2)}\n`);
  const { _, flags } = parseArgs(argv);
  const command = _[0];

  if (flags.version === true || command === "version") {
    out(`${await pkgVersion()}\n`);
    return 0;
  }
  const wantsHelp = flags.help === true || command === "help";
  if (!command || wantsHelp) {
    out(helpText(await pkgVersion()));
    return wantsHelp ? 0 : 1;
  }
  if (!COMMANDS.includes(command)) {
    err(`Unknown command: ${command}\n\n${helpText(await pkgVersion())}`);
    return 1;
  }

  let opened: OpenedStore | undefined;
  let events: Events | undefined;
  let serving = false;
  try {
    const rawStorage = str(flags.storage) ?? kitEnv("STORAGE_DRIVER", "", source);
    if (rawStorage && !(STORAGE_DRIVERS as readonly string[]).includes(rawStorage)) {
      throw new UsageError(
        `Unknown storage driver "${rawStorage}" (expected one of: ${STORAGE_DRIVERS.join(", ")})`,
      );
    }
    opened = await openStore(resolveStoreSpec(str(flags.store), source));
    await opened.store.migrate();
    if (command === "migrate") {
      out(`migrated ${opened.description}\n`);
      return 0;
    }
    const storageDriver = (rawStorage || "store") as StorageDriver;
    const storage = await buildStorage(storageDriver, opened, source);

    const writeKey = kitEnv("WRITE_KEY", "", source);
    const project = kitEnv("PROJECT", "default", source);
    const ipSalt = kitEnv("IP_SALT", "", source);
    const { createEvents } = await import("./engine.ts");
    events = createEvents({
      store: opened.store,
      storage,
      ...(writeKey ? { projects: [{ id: project, writeKeys: [writeKey] }] } : {}),
      ...(ipSalt ? { ip: { salt: ipSalt } } : {}),
    }) as Events;

    switch (command) {
      case "serve": {
        serving = true;
        const server = await serve(events, opened, storageDriver, flags, source, io);
        io.onServe?.(server);
        const stop = server.stop;
        const closeAll = { opened, events };
        return await new Promise<number>((resolve) => {
          if (io.returnServer) {
            server.stop = async () => {
              await stop();
              await closeAll.events.close();
              await closeAll.opened.close();
            };
            resolve(0);
          }
        });
      }
      case "import":
        return await importCommand(events, opened, _, flags, out);
      case "export": {
        const exportUsage =
          "xtandard-events export --project <id> [--from] [--to] [--format ndjson|parquet] [--out]";
        required(flags, ["project"], exportUsage);
        const from = str(flags.from);
        const to = str(flags.to);
        const { toNdjson } = await import("./engine.ts");
        const projectId = str(flags.project)!;
        if (!(await events.projects.get(projectId))) {
          throw new UsageError(`Unknown project "${projectId}"`);
        }
        const format = str(flags.format) ?? "ndjson";
        if (format !== "ndjson" && format !== "parquet") {
          throw new UsageError(`--format must be "ndjson" or "parquet", got "${format}"`);
        }
        if (format === "parquet") {
          const path = str(flags.out);
          if (!path)
            throw new UsageError(`--format parquet needs --out <file>\nUsage: ${exportUsage}`);
          const q = { project: projectId, ...(from ? { from } : {}), ...(to ? { to } : {}) };
          const result = opened.store.capabilities.parquet
            ? await events.exportParquet({ ...q, path })
            : await (await loadDuckdbEntry()).writeEventsParquet(events.export(q), { path });
          err(`exported ${result.rows} events to ${path} (parquet)\n`);
          return 0;
        }
        const stream = toNdjson(
          events.export({
            project: projectId,
            ...(from ? { from } : {}),
            ...(to ? { to } : {}),
          }),
        );
        const file = str(flags.out);
        let count = 0;
        const decoder = new TextDecoder();
        if (file) {
          const { createWriteStream } = await import("node:fs");
          const sink = createWriteStream(file);
          for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) {
            count++;
            if (!sink.write(chunk)) await new Promise((r) => sink.once("drain", r));
          }
          await new Promise<void>((resolve, reject) =>
            sink.end((e?: Error | null) => (e ? reject(e) : resolve())),
          );
          err(`exported ${count} events to ${file}\n`);
        } else {
          for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) {
            count++;
            out(decoder.decode(chunk));
          }
        }
        return 0;
      }
      case "projects": {
        const sub = _[1];
        if (sub === "list" || sub === undefined) {
          const projects = await events.projects.list();
          if (flags.json === true) print(projects);
          else for (const p of projects) out(`${p.id}\t${p.name}\t${p.ipMode}\t${p.botMode}\n`);
          return 0;
        }
        if (sub === "create") {
          const id = _[2] ?? str(flags.id);
          if (!id) throw new UsageError("Usage: xtandard-events projects create <id> [--name <n>]");
          const name = str(flags.name);
          const ipMode = str(flags["ip-mode"]);
          const botMode = str(flags["bot-mode"]);
          print(
            await events.projects.create(
              {
                id,
                ...(name ? { name } : {}),
                ...(ipMode ? { ipMode: ipMode as "hash" } : {}),
                ...(botMode ? { botMode: botMode as "drop" } : {}),
              },
              { actor: CLI_ACTOR },
            ),
          );
          return 0;
        }
        throw new UsageError(`Unknown subcommand "projects ${sub}" (list | create)`);
      }
      case "keys": {
        const sub = _[1];
        if (sub === "list") {
          required(flags, ["project"], "xtandard-events keys list --project <id>");
          const keys = await events.keys.list(str(flags.project)!);
          if (flags.json === true) print(keys);
          else {
            for (const k of keys) {
              out(
                `${k.key}\t${k.label}\t${k.createdAt}${k.revokedAt ? `\trevoked ${k.revokedAt}` : ""}\n`,
              );
            }
          }
          return 0;
        }
        if (sub === "create") {
          required(flags, ["project"], "xtandard-events keys create --project <id> [--label <l>]");
          const label = str(flags.label);
          print(
            await events.keys.create(str(flags.project)!, label ? { label } : {}, {
              actor: CLI_ACTOR,
            }),
          );
          return 0;
        }
        if (sub === "revoke") {
          const key = _[2] ?? str(flags.key);
          if (!key) throw new UsageError("Usage: xtandard-events keys revoke <key>");
          print(await events.keys.revoke(key, { actor: CLI_ACTOR }));
          return 0;
        }
        throw new UsageError(`Unknown subcommand "keys ${sub ?? ""}" (list | create | revoke)`);
      }
      case "maintenance": {
        const sub = _[1];
        const usage =
          "xtandard-events maintenance rebuild-rollups|reconcile --project <id> [--grace-ms <n>]";
        if (sub !== "rebuild-rollups" && sub !== "reconcile") {
          throw new UsageError(`Unknown subcommand "maintenance ${sub ?? ""}"\nUsage: ${usage}`);
        }
        required(flags, ["project"], usage);
        const projectId = str(flags.project)!;
        if (sub === "rebuild-rollups") {
          const result = await events.maintenance.rebuildRollups(projectId);
          if (flags.json === true) print(result);
          else out(`rollups of ${projectId}: ${result.rows} rows, ${result.fixed} fixed\n`);
          return 0;
        }
        const grace = str(flags["grace-ms"]);
        if (grace !== undefined && !/^\d+$/.test(grace)) {
          throw new UsageError(`--grace-ms must be a whole number of milliseconds, got "${grace}"`);
        }
        const result = await events.maintenance.reconcilePersons(
          projectId,
          grace === undefined ? {} : { graceMs: Number(grace) },
        );
        if (flags.json === true) print(result);
        else {
          out(
            `persons of ${projectId}: ${result.emptyPersons} empty removed, ${result.danglingIdentities} dangling identities fixed, ${result.unresolvedEvents} unresolved events\n`,
          );
        }
        return 0;
      }
    }
    return 1;
  } catch (error) {
    if (error instanceof UsageError) err(`${error.message}\n`);
    else err(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  } finally {
    if (!serving) {
      await events?.close().catch(() => undefined);
      await opened?.close().catch(() => undefined);
    }
  }
}

async function importCommand(
  events: Events,
  opened: OpenedStore,
  positional: string[],
  flags: Record<string, string | boolean>,
  out: (text: string) => void,
): Promise<number> {
  const usage =
    "xtandard-events import --format segment|jitsu|parquet <file> --project <id> [--type <call>] [--dry-run]";
  const file = positional[1] ?? str(flags.file);
  if (!file) throw new UsageError(`Missing <file>\nUsage: ${usage}`);
  required(flags, ["project", "format"], usage);
  const format = str(flags.format);
  if (format === "parquet") return importParquetCommand(events, opened, file, flags, out);
  if (format !== "segment" && format !== "jitsu") {
    throw new UsageError(`--format must be "segment", "jitsu" or "parquet", got "${format}"`);
  }
  const type = str(flags.type) as EventType | undefined;
  const project = str(flags.project)!;
  const [{ readFile }, importers] = await Promise.all([
    import("node:fs/promises"),
    import("./importers.ts"),
  ]);
  const records = importers.parseRecords(await readFile(file, "utf8"));
  const convert = (r: unknown) =>
    format === "segment" ? importers.fromSegment(r, type) : importers.fromJitsu(r);
  const messages = records.map(convert);
  const skipped = messages.filter((m) => m === null).length;
  const valid = messages.filter((m): m is Record<string, unknown> => m !== null);
  if (flags["dry-run"] === true) {
    out(`${JSON.stringify(valid.slice(0, 5), null, 2)}\n`);
    out(`dry run: ${valid.length} messages (${skipped} records skipped)\n`);
    return 0;
  }
  if (!(await events.projects.get(project))) throw new UsageError(`Unknown project "${project}"`);
  const totals = { accepted: 0, duplicates: 0, dropped: 0, rejected: 0 };
  const reasons = new Map<string, number>();
  let chunk: Record<string, unknown>[] = [];
  let bytes = 0;
  const flush = async () => {
    if (!chunk.length) return;
    const result = await events.ingest(chunk, { project });
    totals.accepted += result.accepted;
    totals.duplicates += result.duplicates;
    totals.dropped += result.dropped;
    totals.rejected += result.rejected.length;
    for (const r of result.rejected) reasons.set(r.reason, (reasons.get(r.reason) ?? 0) + 1);
    chunk = [];
    bytes = 0;
  };
  for (const m of valid) {
    const size = JSON.stringify(m).length;
    if (chunk.length && (bytes + size > CHUNK_BYTES || chunk.length >= CHUNK_MESSAGES)) {
      await flush();
    }
    chunk.push(m);
    bytes += size;
  }
  await flush();
  out(
    `imported ${totals.accepted} events into "${project}" (${totals.duplicates} duplicates, ${totals.dropped} bots dropped, ${totals.rejected} rejected, ${skipped} records skipped)\n`,
  );
  for (const [reason, n] of reasons) out(`  rejected ×${n}: ${reason}\n`);
  return 0;
}

/**
 * `import --format parquet`: raw events back into the store (a Parquet export, not Segment
 * messages: no re-ingest). Natively on a `parquet` store, else read through DuckDB and
 * `insertEvents` in batches.
 */
async function importParquetCommand(
  events: Events,
  opened: OpenedStore,
  file: string,
  flags: Record<string, string | boolean>,
  out: (text: string) => void,
): Promise<number> {
  const project = str(flags.project)!;
  if (!(await events.projects.get(project))) throw new UsageError(`Unknown project "${project}"`);
  let result = { inserted: 0, duplicates: 0 };
  if (opened.store.capabilities.parquet) {
    result = await events.importParquet(file, { project });
  } else {
    const { readEventsParquet } = await loadDuckdbEntry();
    let batch: StoredEvent[] = [];
    const flush = async () => {
      const r = await opened.store.insertEvents(batch);
      result.inserted += r.inserted.length;
      result.duplicates += r.duplicates.length;
      batch = [];
    };
    for await (const e of readEventsParquet(file, { project })) {
      batch.push(e);
      if (batch.length >= 500) await flush();
    }
    if (batch.length) await flush();
  }
  out(`imported ${result.inserted} events into "${project}" (${result.duplicates} duplicates)\n`);
  return 0;
}

/** The `serve` command: ingest + API + panel on `PORT`. */
async function serve(
  events: Events,
  opened: OpenedStore,
  storageDriver: StorageDriver,
  flags: Record<string, string | boolean>,
  source: Env,
  io: CliIo,
): Promise<RunningServer> {
  const portFlag = str(flags.port);
  const [{ createFetchHandler }, { DEFAULT_ROLE_POLICY }, { isMutatingAction }] = await Promise.all(
    [
      import("./server/create-fetch-handler.ts"),
      import("./authorization/roles.ts"),
      import("./authorization/contract.ts"),
    ],
  );
  const { auth, authorization } = await buildAuthFromEnv({
    realm: "xtandard-events",
    roles: { policy: DEFAULT_ROLE_POLICY, actions: { isMutatingAction } },
    name: "xtandard/events",
    env: source,
    ...(io.stderr ? { warn: (line: string) => io.stderr!(`${line}\n`) } : {}),
  });
  const viewerSecret = kitEnv("VIEWER_SECRET", "", source);
  const publicUrl = kitEnv("PUBLIC_URL", "", source);
  return await kitServe({
    name: "xtandard/events",
    env: source,
    returnServer: true,
    ...(io.stdout ? { stdout: (line: string) => io.stdout!(`${line}\n`) } : {}),
    ...(io.stderr ? { stderr: (line: string) => io.stderr!(`${line}\n`) } : {}),
    ...(portFlag ? { port: Number(portFlag) } : {}),
    buildPanel: async ({ basePath, title, logoUrl, readonly }) =>
      createFetchHandler({
        events,
        basePath,
        title: title ?? "@xtandard/events",
        ...(logoUrl ? { logoUrl } : {}),
        readonly,
        auth,
        authorization,
        trustProxy: isTruthy(kitEnv("TRUST_PROXY", "", source)),
        ...(publicUrl ? { publicUrl } : {}),
        ...(viewerSecret ? { viewer: { secret: viewerSecret } } : {}),
      }),
    banner: async () => [
      `event store: ${opened.description}`,
      `config storage: ${
        storageDriver === "store"
          ? opened.store.kv
            ? `the event store's KV table`
            : opened.configFallback === "file"
              ? await describeStorage(STORAGE_ROLE, {
                  env: { ...source, STORAGE_DRIVER: "file" },
                  allowed: ["file"],
                })
              : "memory"
          : await describeStorage(STORAGE_ROLE, {
              env: { ...source, STORAGE_DRIVER: storageDriver },
              allowed: STORAGE_DRIVERS.filter((d) => d !== "store"),
            })
      }`,
      `ingest: POST /v1/batch, /v1/{track,identify,page,screen,group,alias}, /v1/{t,i,p,s,g,a}, /v1/b`,
      `viewer tokens: ${viewerSecret ? "on" : "off (set VIEWER_SECRET)"}`,
    ],
  });
}

// Run when executed directly (`bun src/cli.ts`, `node dist/cli.mjs`); the bin wrapper, the
// standalone app and tests import `run` instead.
if (isMainModule({ url: import.meta.url })) {
  run(process.argv.slice(2)).then((code) => {
    if (code !== 0) process.exit(code);
  });
}

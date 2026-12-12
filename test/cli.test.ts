import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { DEFAULT_STORE, openStore, parseArgs, resolveStoreSpec, run } from "../src/cli.ts";
import { fromJitsu, fromSegment, parseRecords } from "../src/importers.ts";

const dir = mkdtempSync(join(tmpdir(), "xtandard-events-cli-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Run the CLI capturing output. `STORAGE_DRIVER` etc. come from `env` only (not process.env). */
async function cli(argv: string[], env: Record<string, string> = {}) {
  let stdout = "";
  let stderr = "";
  const code = await run(argv, {
    stdout: (t) => void (stdout += t),
    stderr: (t) => void (stderr += t),
    env,
  });
  return { code, stdout, stderr };
}

describe("CLI basics", () => {
  test("help, version, unknown command", async () => {
    const help = await cli(["--help"]);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("import --format segment|jitsu");
    expect(help.stdout).toContain("VIEWER_SECRET");
    expect((await cli([])).code).toBe(1);
    const version = await cli(["--version"]);
    expect(version.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
    const unknown = await cli(["frobnicate"]);
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain("Unknown command: frobnicate");
  });

  test("maintenance: usage errors; a store without repairs says so", async () => {
    expect((await cli(["--help"])).stdout).toContain("maintenance rebuild-rollups");
    const bad = await cli(["maintenance", "vacuum", "--store", "memory"]);
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain('Unknown subcommand "maintenance vacuum"');
    const noProject = await cli(["maintenance", "reconcile", "--store", "memory"]);
    expect(noProject.code).toBe(1);
    const grace = await cli([
      "maintenance",
      "reconcile",
      "--project",
      "app",
      "--grace-ms",
      "soon",
      "--store",
      "memory",
    ]);
    expect(grace.stderr).toContain("--grace-ms");
    const unsupported = await cli([
      "maintenance",
      "rebuild-rollups",
      "-p",
      "app",
      "--store",
      "memory",
    ]);
    expect(unsupported.code).toBe(1);
    expect(unsupported.stderr).toContain("nothing to rebuild");
  });

  test("parseArgs and store resolution", () => {
    expect(parseArgs(["import", "f.json", "--format=segment", "-p", "app", "--dry-run"])).toEqual({
      _: ["import", "f.json"],
      flags: { format: "segment", project: "app", "dry-run": true },
    });
    expect(resolveStoreSpec("memory", { EVENTS_STORE: "sqlite:x" })).toBe("memory");
    expect(resolveStoreSpec(undefined, { EVENTS_STORE: "sqlite:x" })).toBe("sqlite:x");
    expect(resolveStoreSpec(undefined, { POSTGRES_URL: "postgres://h/db" })).toBe(
      "postgres:postgres://h/db",
    );
    expect(resolveStoreSpec(undefined, {})).toBe(DEFAULT_STORE);
  });

  test("openStore: the network store specs (built lazily, no connection)", async () => {
    const cases: [spec: string, description: string][] = [
      ["mysql://u:secret@db:3306/app", "mysql:mysql://u:***@db:3306/app"],
      ["mysql:mysql://db/app", "mysql:mysql://db/app"],
      ["mariadb:db:3306/app", "mariadb:mysql://db:3306/app"],
      ["timescale:postgres://u:secret@db/ev", "timescale:postgres://u:***@db/ev"],
      ["clickhouse:http://u:secret@ch:8123/analytics", "clickhouse:http://u:***@ch:8123/analytics"],
      ["mongodb:mongodb://u:secret@mongo:27017/ev", "mongodb:mongodb://u:***@mongo:27017/ev"],
    ];
    for (const [spec, description] of cases) {
      const opened = await openStore(spec);
      expect(opened.description).toBe(description);
      expect(typeof opened.store.trends).toBe("function");
      await opened.close();
    }
    const ch = await openStore("clickhouse:http://ch:8123");
    expect(ch.configFallback).toBe("file");
    await expect(openStore("mysql:")).rejects.toThrow(/needs a URL/);
  });

  test("bad --store / --storage, missing flags → exit 1 with a message", async () => {
    const store = await cli(["migrate", "--store", "oracle:x"]);
    expect(store.code).toBe(1);
    expect(store.stderr).toContain('Unknown --store "oracle:x"');
    expect((await cli(["migrate", "--store", "sqlite:"])).stderr).toContain("needs a file");
    const storage = await cli(["projects", "list", "--store", "memory", "--storage", "nope"]);
    expect(storage.stderr).toContain('Unknown storage driver "nope"');
    const keys = await cli(["keys", "list", "--store", "memory"]);
    expect(keys.stderr).toContain("Missing --project");
    const sub = await cli(["keys", "rotate", "--store", "memory"]);
    expect(sub.stderr).toContain("Unknown subcommand");
    const exp = await cli(["export", "--project", "nope", "--store", "memory"]);
    expect(exp.stderr).toContain('Unknown project "nope"');
  });
});

describe("CLI on SQLite (persisted across runs)", () => {
  const store = `sqlite:${join(dir, "nested", "events.db")}`;

  test("migrate, projects, keys: create / list / revoke", async () => {
    const migrated = await cli(["migrate", "--store", store]);
    expect(migrated.code).toBe(0);
    expect(migrated.stdout).toContain("migrated sqlite:");
    const created = await cli([
      "projects",
      "create",
      "app",
      "--name",
      "App",
      "--ip-mode",
      "drop",
      "--store",
      store,
    ]);
    expect(created.code).toBe(0);
    expect(JSON.parse(created.stdout)).toMatchObject({ id: "app", name: "App", ipMode: "drop" });
    const dup = await cli(["projects", "create", "app", "--store", store]);
    expect(dup.code).toBe(1);
    const list = await cli(["projects", "list", "--json", "--store", store]);
    expect((JSON.parse(list.stdout) as { id: string }[]).map((p) => p.id)).toContain("app");
    const table = await cli(["projects", "--store", store]);
    expect(table.stdout).toContain("app\tApp\tdrop");

    const key = JSON.parse(
      (await cli(["keys", "create", "--project", "app", "--label", "web", "--store", store]))
        .stdout,
    ) as { key: string };
    expect(key.key).toMatch(/^wk_/);
    const keys = await cli(["keys", "list", "--project", "app", "--store", store]);
    expect(keys.stdout).toContain(`${key.key}\tweb`);
    const revoked = await cli(["keys", "revoke", key.key, "--store", store]);
    expect(JSON.parse(revoked.stdout)).toMatchObject({ key: key.key });
    expect((await cli(["keys", "list", "--project", "app", "--store", store])).stdout).toContain(
      "revoked",
    );
    expect((await cli(["keys", "revoke", "wk_nope", "--store", store])).code).toBe(1);
  });

  test("import segment (messages + warehouse rows) and jitsu; idempotent; export NDJSON", async () => {
    const segment = await cli([
      "import",
      "--format",
      "segment",
      "test/fixtures/segment-export.ndjson",
      "--project",
      "app",
      "--store",
      store,
    ]);
    expect(segment.code).toBe(0);
    expect(segment.stdout).toContain('imported 3 events into "app"');
    expect(segment.stdout).toContain("1 rejected");
    const again = await cli([
      "import",
      "--format",
      "segment",
      "test/fixtures/segment-export.ndjson",
      "--project",
      "app",
      "--store",
      store,
    ]);
    expect(again.stdout).toContain("imported 0 events");
    expect(again.stdout).toContain("3 duplicates");
    const warehouse = await cli([
      "import",
      "--format",
      "segment",
      "test/fixtures/segment-warehouse.json",
      "-p",
      "app",
      "--store",
      store,
    ]);
    expect(warehouse.stdout).toContain("imported 2 events");
    const jitsu = await cli([
      "import",
      "--format",
      "jitsu",
      "test/fixtures/jitsu-classic.ndjson",
      "--project",
      "app",
      "--store",
      store,
    ]);
    expect(jitsu.stdout).toContain("imported 4 events");
    const dry = await cli([
      "import",
      "--format",
      "jitsu",
      "test/fixtures/jitsu-classic.ndjson",
      "--project",
      "app",
      "--dry-run",
      "--store",
      "memory",
    ]);
    expect(dry.stdout).toContain("dry run: 4 messages");
    expect(
      (await cli(["import", "--format", "csv", "x", "--project", "app", "--store", store])).stderr,
    ).toContain("--format must be");
    expect(
      (await cli(["import", "--format", "segment", "--project", "app", "--store", store])).stderr,
    ).toContain("Missing <file>");

    const out = join(dir, "out.ndjson");
    const exported = await cli([
      "export",
      "--project",
      "app",
      "--from",
      "2026-11-30T00:00:00Z",
      "--to",
      "2026-12-01T00:00:00Z",
      "--out",
      out,
      "--store",
      store,
    ]);
    expect(exported.code).toBe(0);
    const lines = readFileSync(out, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(lines).toHaveLength(9);
    expect(lines.map((e: { event: string }) => e.event)).toEqual(
      expect.arrayContaining(["Signed Up", "Order Completed", "$page", "Clicked CTA", "Jitsu Two"]),
    );
    const order = lines.find((e: { event: string }) => e.event === "Order Completed");
    expect(order).toMatchObject({
      messageId: "w-1",
      properties: { revenue: 42, currency: "USD" },
      context: { page: { path: "/checkout" }, library: { name: "analytics.js" } },
    });
    const stdout = await cli(["export", "--project", "app", "--store", store]);
    expect(stdout.stdout.trim().split("\n")).toHaveLength(9);
  });

  test("--storage memory keeps projects in memory only", async () => {
    const created = await cli([
      "projects",
      "create",
      "ephemeral",
      "--store",
      store,
      "--storage",
      "memory",
    ]);
    expect(created.code).toBe(0);
    const list = await cli(["projects", "list", "--json", "--store", store]);
    expect(list.stdout).not.toContain("ephemeral");
  });
});

describe("CLI on DuckDB, Parquet export / import (any store)", () => {
  const duck = `duckdb:${join(dir, "duck", "events.duckdb")}`;
  const sqliteStore = `sqlite:${join(dir, "nested", "events.db")}`;
  const env = { STORAGE_FILE_DIR: join(dir, "duck-config") };

  test("duckdb store: projects persist in the file config storage; parquet round trips", async () => {
    expect((await cli(["projects", "create", "app", "--store", duck], env)).code).toBe(0);
    const list = await cli(["projects", "list", "--json", "--store", duck], env);
    expect(list.stdout).toContain('"app"');
    const imported = await cli(
      [
        "import",
        "--format",
        "segment",
        "test/fixtures/segment-export.ndjson",
        "--project",
        "app",
        "--store",
        duck,
      ],
      env,
    );
    expect(imported.stdout).toContain('imported 3 events into "app"');
    const native = join(dir, "duck.parquet");
    const exported = await cli(
      ["export", "--project", "app", "--format", "parquet", "--out", native, "--store", duck],
      env,
    );
    expect(exported.code).toBe(0);
    expect(exported.stderr).toContain(`exported 3 events to ${native} (parquet)`);

    // A store without Parquet (SQLite, from the suite above) converts through DuckDB.
    const converted = join(dir, "sqlite.parquet");
    const fromSqlite = await cli([
      "export",
      "--project",
      "app",
      "--format",
      "parquet",
      "--out",
      converted,
      "--store",
      sqliteStore,
    ]);
    expect(fromSqlite.stderr).toContain(`exported 9 events to ${converted} (parquet)`);
    // Same Segment messageIds on both sides: 3 duplicates.
    const intoDuck = await cli(
      ["import", "--format", "parquet", converted, "--project", "app", "--store", duck],
      env,
    );
    expect(intoDuck.stdout).toContain('imported 6 events into "app" (3 duplicates)');
    const intoSqlite = await cli([
      "import",
      "--format",
      "parquet",
      native,
      "--project",
      "app",
      "--store",
      sqliteStore,
    ]);
    expect(intoSqlite.stdout).toContain('imported 0 events into "app" (3 duplicates)');
    const ndjson = await cli(["export", "--project", "app", "--store", duck], env);
    expect(ndjson.stdout.trim().split("\n")).toHaveLength(9);
  });

  test("usage errors", async () => {
    const noOut = await cli(
      ["export", "--project", "app", "--format", "parquet", "--store", duck],
      env,
    );
    expect(noOut.stderr).toContain("--format parquet needs --out");
    const bad = await cli(["export", "--project", "app", "--format", "xml", "--store", duck], env);
    expect(bad.stderr).toContain('--format must be "ndjson" or "parquet"');
    expect((await cli(["migrate", "--store", "duckdb:"])).stderr).toContain("needs a file");
  });
});

describe("importers", () => {
  test("parseRecords: array, batch object, single object, NDJSON, bad line", () => {
    expect(parseRecords("")).toEqual([]);
    expect(parseRecords('[{"a":1}]')).toEqual([{ a: 1 }]);
    expect(parseRecords('{"batch":[{"a":1},{"a":2}]}')).toHaveLength(2);
    expect(parseRecords('{\n  "a": 1\n}')).toEqual([{ a: 1 }]);
    expect(parseRecords('{"a":1}\n\n{"a":2}\n')).toEqual([{ a: 1 }, { a: 2 }]);
    expect(() => parseRecords('{"a":1}\n{nope')).toThrow(/Line 2/);
  });

  test("fromSegment: messages pass through; warehouse rows map back", () => {
    expect(fromSegment({ type: "track", userId: "u", event: "x" })).toEqual({
      type: "track",
      userId: "u",
      event: "x",
    });
    expect(fromSegment({ userId: "u", event: "x" }, "track")).toMatchObject({ type: "track" });
    expect(fromSegment(null)).toBeNull();
    expect(
      fromSegment(
        {
          id: "p1",
          anonymous_id: "a",
          name: "Docs",
          category: "Guides",
          path: "/docs",
          context_campaign_source: "news",
          context_locale: "en-US",
        },
        "page",
      ),
    ).toEqual({
      type: "page",
      messageId: "p1",
      anonymousId: "a",
      name: "Docs",
      category: "Guides",
      properties: { path: "/docs" },
      context: { campaign: { source: "news" }, locale: "en-US" },
    });
    expect(
      fromSegment({ id: "g", user_id: "u", group_id: "acme", type: "group", plan: "x" }),
    ).toMatchObject({
      type: "group",
      groupId: "acme",
      traits: { plan: "x" },
    });
    expect(fromSegment({ id: "al", user_id: "u", previous_id: "old" }, "alias")).toMatchObject({
      previousId: "old",
    });
  });

  test("fromJitsu: classic page / identify / track; Jitsu 2 passes through", () => {
    const page = fromJitsu({
      event_type: "pageview",
      eventn_ctx: { event_id: "e1", user: { anonymous_id: "a" }, url: "https://x.test/" },
    });
    expect(page).toMatchObject({
      type: "page",
      messageId: "e1",
      anonymousId: "a",
      context: { page: { url: "https://x.test/" } },
    });
    const identify = fromJitsu({
      event_type: "identify",
      user: { id: "u", anonymous_id: "a", email: "e@x.test" },
    });
    expect(identify).toMatchObject({
      type: "identify",
      userId: "u",
      traits: { email: "e@x.test" },
    });
    expect(fromJitsu({ event_type: "Click", user: { email: "e@x.test" }, n: 1 })).toMatchObject({
      type: "track",
      event: "Click",
      userId: "e@x.test",
      properties: { n: 1 },
    });
    expect(fromJitsu({ type: "page", anonymousId: "a" })).toEqual({
      type: "page",
      anonymousId: "a",
    });
    expect(fromJitsu("x")).toBeNull();
  });
});

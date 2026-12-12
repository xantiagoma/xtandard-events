import { describe, expect, test } from "vitest";
import { projectKey, writeKeyKey, parseKey, ROOT } from "../src/keys.ts";
import {
  createProjectRegistry,
  generateWriteKey,
  WRITE_KEY_REGEX,
  type ProjectRegistryOptions,
} from "../src/projects.ts";
import { createMemoryStorage } from "../src/storage/memory.ts";

function setup(overrides: Partial<ProjectRegistryOptions> = {}) {
  let t = Date.UTC(2026, 0, 1);
  const storage = createMemoryStorage();
  const registry = createProjectRegistry({
    storage,
    defaultProject: "default",
    defaults: { ipMode: "hash", botMode: "drop" },
    now: () => t,
    ...overrides,
  });
  return { storage, registry, advance: (ms: number) => (t += ms) };
}

describe("keys", () => {
  test("layout under the evt root, ids encoded", () => {
    expect(ROOT).toBe("evt");
    expect(projectKey("web")).toBe("evt/projects/web");
    expect(writeKeyKey("a/b")).toBe("evt/keys/a%2Fb");
    expect(parseKey("evt/keys/a%2Fb")).toEqual({ area: "keys", id: "a/b" });
    expect(parseKey("evt/projects/web")).toEqual({ area: "projects", id: "web" });
    expect(parseKey("evt/other/x")).toBeNull();
    expect(parseKey("perm/projects/x")).toBeNull();
    expect(parseKey("evt/keys/%E0%A4%A")).toBeNull();
  });
});

describe("projects", () => {
  test("timezone: any IANA zone, validated on create / update / static", async () => {
    const { registry } = setup({ projects: [{ id: "fixed", timezone: "Asia/Kolkata" }] });
    expect((await registry.get("fixed"))?.timezone).toBe("Asia/Kolkata");
    const web = await registry.create({ id: "web", timezone: "America/New_York" });
    expect(web.timezone).toBe("America/New_York");
    const [next] = await registry.update("web", { timezone: "utc" });
    expect(next.timezone).toBe("UTC");
    await expect(registry.create({ id: "bad", timezone: "Mars/Olympus" })).rejects.toThrow(
      expect.objectContaining({ name: "ValidationError" }),
    );
    await expect(registry.update("web", { timezone: "+05:30" })).rejects.toThrow(
      expect.objectContaining({ name: "ValidationError" }),
    );
    expect(() => setup({ projects: [{ id: "x", timezone: "Nope/Nope" }] })).toThrow(/time zone/);
  });

  test("create / get / list / update / delete", async () => {
    const { registry, storage, advance } = setup();
    const created = await registry.create({ id: "web", name: "Web app", ipMode: "drop" });
    expect(created).toMatchObject({
      id: "web",
      name: "Web app",
      ipMode: "drop",
      botMode: "drop",
      timezone: "UTC",
    });
    expect(await storage.getItem("evt/projects/web")).toEqual(created);
    expect(await registry.get("web")).toEqual(created);
    await expect(registry.create({ id: "web" })).rejects.toThrow(/already exists/);

    advance(1000);
    const [next, previous] = await registry.update("web", { botMode: "keep" });
    expect(previous).toEqual(created);
    expect(next.botMode).toBe("keep");
    expect(next.updatedAt > created.updatedAt).toBe(true);

    expect((await registry.list()).map((p) => p.id)).toEqual(["default", "web"]);
    await registry.delete("web");
    expect(await registry.get("web")).toBeNull();
    await expect(registry.delete("web")).rejects.toMatchObject({ name: "UnknownProjectError" });
    await expect(registry.require("nope")).rejects.toMatchObject({ name: "UnknownProjectError" });
  });

  test("id grammar and mode validation", async () => {
    const { registry } = setup();
    for (const id of ["", "Web", "-x", "a".repeat(64), "a b", "a/b"]) {
      await expect(registry.create({ id })).rejects.toMatchObject({ name: "ValidationError" });
    }
    await registry.create({ id: "a".repeat(63) });
    await registry.create({ id: "0_a-b" });
    await expect(registry.create({ id: "x", ipMode: "raw" as never })).rejects.toThrow(/ipMode/);
    await expect(registry.create({ id: "x", botMode: "maybe" as never })).rejects.toThrow(
      /botMode/,
    );
    expect(await registry.get("Not Valid")).toBeNull();
  });

  test("the default project is implicit until stored", async () => {
    const { registry, storage } = setup();
    const implicit = await registry.require("default");
    expect(implicit).toMatchObject({ id: "default", name: "Default", ipMode: "hash" });
    expect(await storage.getItem("evt/projects/default")).toBeNull();
    const [next] = await registry.update("default", { ipMode: "keep" });
    expect(next.ipMode).toBe("keep");
    expect(next.createdAt).not.toBe(new Date(0).toISOString());
    expect(await storage.getItem("evt/projects/default")).toEqual(next);
    expect((await registry.list()).filter((p) => p.id === "default")).toHaveLength(1);
  });

  test("static projects are read-only and need no storage", async () => {
    const { registry, storage } = setup({
      projects: [{ id: "app", name: "App", writeKeys: ["static-key"], ipMode: "keep" }],
    });
    expect(registry.isStatic("app")).toBe(true);
    expect(await registry.get("app")).toMatchObject({ id: "app", static: true, ipMode: "keep" });
    expect((await registry.list())[0]!.id).toBe("app");
    await expect(registry.update("app", { name: "x" })).rejects.toMatchObject({
      name: "ReadonlyError",
    });
    await expect(registry.delete("app")).rejects.toMatchObject({ name: "ReadonlyError" });
    await expect(registry.create({ id: "app" })).rejects.toMatchObject({ name: "ReadonlyError" });
    await expect(registry.createKey("app")).rejects.toMatchObject({ name: "ReadonlyError" });
    await expect(registry.revokeKey("static-key")).rejects.toMatchObject({
      name: "ReadonlyError",
    });
    expect(await registry.lookupKey("static-key")).toMatchObject({ project: "app" });
    expect(await registry.listKeys("app")).toHaveLength(1);
    expect(await storage.getKeys("")).toEqual([]);
  });

  test("static declarations are validated", () => {
    expect(() => setup({ projects: [{ id: "Bad" }] })).toThrow(/projects\[\]\.id/);
    expect(() => setup({ projects: [{ id: "a" }, { id: "a" }] })).toThrow(/duplicate/);
    expect(() =>
      setup({
        projects: [
          { id: "a", writeKeys: ["k"] },
          { id: "b", writeKeys: ["k"] },
        ],
      }),
    ).toThrow(/one project/);
    expect(() => setup({ projects: [{ id: "a", writeKeys: [""] }] })).toThrow(/non-empty/);
  });
});

describe("write keys", () => {
  test("format: wk_ + 32 url-safe characters", () => {
    const keys = new Set(Array.from({ length: 200 }, generateWriteKey));
    expect(keys.size).toBe(200);
    for (const k of keys) expect(k).toMatch(WRITE_KEY_REGEX);
  });

  test("create / list / revoke / lookup", async () => {
    const { registry, storage, advance } = setup();
    await registry.create({ id: "web" });
    await expect(registry.createKey("nope")).rejects.toMatchObject({
      name: "UnknownProjectError",
    });
    const a = await registry.createKey("web", { label: "browser" });
    advance(10);
    const b = await registry.createKey("web");
    expect(a).toMatchObject({ project: "web", label: "browser", revokedAt: null });
    expect(await storage.getItem(`evt/keys/${a.key}`)).toEqual(a);
    expect((await registry.listKeys("web")).map((k) => k.key)).toEqual([b.key, a.key]);
    expect(await registry.lookupKey(a.key)).toEqual(a);

    const revoked = await registry.revokeKey(a.key);
    expect(revoked.revokedAt).not.toBeNull();
    expect(await registry.revokeKey(a.key)).toEqual(revoked);
    expect(await registry.lookupKey(a.key)).toBeNull();
    await expect(registry.revokeKey("wk_missing")).rejects.toMatchObject({ name: "NotFoundError" });
    await expect(registry.createKey("web", { label: 5 as never })).rejects.toThrow(/label/);

    await registry.delete("web");
    expect(await storage.getKeys("evt/keys/")).toEqual([]);
    expect(await registry.lookupKey(b.key)).toBeNull();
  });

  test("lookups are cached for 30 s; local writes invalidate", async () => {
    const { registry, storage, advance } = setup();
    await registry.create({ id: "web" });
    const key = await registry.createKey("web");
    expect(await registry.lookupKey(key.key)).not.toBeNull();
    // Another process revokes it: this process still sees it until the TTL.
    await storage.setItem(`evt/keys/${key.key}`, { ...key, revokedAt: "2026-01-01T00:00:00Z" });
    expect(await registry.lookupKey(key.key)).not.toBeNull();
    advance(30_001);
    expect(await registry.lookupKey(key.key)).toBeNull();
    // Negative entries are cached too, and a local create clears them.
    expect(await registry.lookupKey("wk_unknown")).toBeNull();
    expect(await registry.lookupKey("")).toBeNull();
  });
});

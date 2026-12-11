import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, test } from "vitest";
import { isCompareAndSwap, isWatchable } from "../src/storage/contract.ts";
import { clearFileStorage, createFileStorage } from "../src/storage/file.ts";
import { runStorageContractTests } from "./storage-contract.ts";

const roots: string[] = [];

function freshDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "xtandard-events-file-"));
  roots.push(dir);
  return join(dir, "store");
}

afterAll(async () => {
  await Promise.all(roots.map((dir) => clearFileStorage({ dir })));
});

runStorageContractTests("file", () => createFileStorage({ dir: freshDir() }), {
  t: { describe, test, expect },
  capabilities: { compareAndSwap: true, watch: { settleMs: 150 } },
});

describe("file storage (events entry)", () => {
  it("is watchable and compare-and-swap capable", () => {
    const storage = createFileStorage({ dir: freshDir() });
    expect(isWatchable(storage)).toBe(true);
    expect(isCompareAndSwap(storage)).toBe(true);
  });

  it("clearFileStorage removes everything", async () => {
    const dir = freshDir();
    const storage = createFileStorage({ dir });
    await storage.setItem("evt/projects/a", { v: 1 });
    await clearFileStorage({ dir });
    expect(await storage.getKeys("evt/")).toEqual([]);
  });

  it("maps keys to encoded, case-distinct files", async () => {
    const dir = freshDir();
    await createFileStorage({ dir }).setItem("evt/projects/Ann", { v: 7 });
    const { readdir } = await import("node:fs/promises");
    expect(await readdir(join(dir, "evt", "projects"))).toEqual(["^ann.json"]);
    expect(await createFileStorage({ dir }).getItem("evt/projects/Ann")).toEqual({ v: 7 });
  });
});

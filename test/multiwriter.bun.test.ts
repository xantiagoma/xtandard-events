/**
 * Multi-writer identity on SQLite (ADR 0015): 4 Bun processes share one database file (WAL),
 * each with its own connection and engine. SQLite's write lock (`BEGIN IMMEDIATE` + busy
 * timeout) serializes each batch's identity steps + insert across them.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkInvariants,
  determinedViolations,
  openStore,
  runWriters,
  scenarioIds,
} from "./multiwriter-harness.ts";

const dir = mkdtempSync(join(tmpdir(), "xtandard-events-mw-"));
const file = join(dir, "events.db");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function migrated() {
  const opened = await openStore("sqlite", file);
  await opened.store.migrate();
  return opened;
}

describe("multi-writer: SQLite file, 4 processes", () => {
  test("determined scenario: the sequential outcome, invariants hold", async () => {
    const { store, close } = await migrated();
    try {
      for (const seed of [1, 2]) {
        const project = `det_${seed}`;
        await runWriters({ kind: "sqlite", url: file, project, scenario: "determined", seed }, 4);
        const report = await checkInvariants(store, project, scenarioIds("determined"));
        expect(report.violations).toEqual([]);
        expect(determinedViolations(report)).toEqual([]);
      }
    } finally {
      await close();
    }
  }, 120_000);

  test("chaos scenario (identify / alias / group / erase): invariants hold", async () => {
    const { store, close } = await migrated();
    try {
      for (const seed of [11, 12]) {
        const project = `chaos_${seed}`;
        await runWriters({ kind: "sqlite", url: file, project, scenario: "chaos", seed }, 4);
        const report = await checkInvariants(store, project, scenarioIds("chaos"));
        expect(report.violations).toEqual([]);
      }
    } finally {
      await close();
    }
  }, 120_000);
});

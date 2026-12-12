/**
 * Multi-writer identity against live servers (ADR 0015): 4 Bun processes, each with its own
 * engine and connection pool, ingest into one project at once (interleaved identify / alias /
 * group / track and `persons.delete`). Each suite skips when its URL is unset: `POSTGRES_URL`,
 * `MYSQL_URL` and `MONGO_URL` (the kit CI services), `TIMESCALE_URL` and `MARIADB_URL` (the
 * `stores` workflow). SQLite (one file, 4 processes) is `multiwriter.bun.test.ts`.
 */
import { describe, expect, test, vi } from "vitest";
import {
  checkInvariants,
  determinedViolations,
  openStore,
  runWriters,
  scenarioIds,
  type StoreKind,
} from "./multiwriter-harness.ts";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 120_000 });

const TARGETS: [StoreKind, string | undefined][] = [
  ["postgres", process.env.POSTGRES_URL],
  ["timescale", process.env.TIMESCALE_URL],
  ["mysql", process.env.MYSQL_URL],
  ["mariadb", process.env.MARIADB_URL],
  ["mongodb", process.env.MONGO_URL],
];

const run = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;

test("the harness plans every message exactly once over the writers", async () => {
  const { planSteps } = await import("./multiwriter-harness.ts");
  for (const scenario of ["determined", "chaos"] as const) {
    const ids = Array.from({ length: 4 }, (_, writer) =>
      planSteps({ scenario, writer, writers: 4, seed: 7 }).flatMap((s) =>
        s.kind === "ingest" ? s.messages.map((m) => String(m.messageId)) : [],
      ),
    ).flat();
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length > 0).toBe(true);
  }
});

for (const [kind, url] of TARGETS) {
  describe.skipIf(!url)(`multi-writer: ${kind} (live), 4 processes`, () => {
    const migrated = async () => {
      const opened = await openStore(kind, url!);
      await opened.store.migrate();
      return opened;
    };

    test("determined scenario: the sequential outcome, invariants hold", async () => {
      const { store, close } = await migrated();
      try {
        for (const seed of [1, 2]) {
          const project = `mw_${run}_det_${seed}`;
          await runWriters({ kind, url: url!, project, scenario: "determined", seed }, 4);
          const report = await checkInvariants(store, project, scenarioIds("determined"));
          expect(report.violations).toEqual([]);
          expect(determinedViolations(report)).toEqual([]);
          await store.deleteProject(project);
        }
      } finally {
        await close();
      }
    });

    test("chaos scenario (identify / alias / group / erase): invariants hold", async () => {
      const { store, close } = await migrated();
      try {
        for (const seed of [11, 12]) {
          const project = `mw_${run}_chaos_${seed}`;
          await runWriters({ kind, url: url!, project, scenario: "chaos", seed }, 4);
          const report = await checkInvariants(store, project, scenarioIds("chaos"));
          expect(report.violations).toEqual([]);
          await store.deleteProject(project);
        }
      } finally {
        await close();
      }
    });
  });
}

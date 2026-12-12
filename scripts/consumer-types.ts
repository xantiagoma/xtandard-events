/**
 * Type-check a consumer of the BUILT package (`test/consumer/`). Run after `bun run build`.
 *
 * Packs the package (`bun pm pack`, so exactly what `files` ships) and installs the tarball into a
 * copy of the fixture in a temp dir, with an isolated layout (as pnpm / `bun install --linker
 * isolated` make it): the package's own dependencies (`@xtandard/kit`, …) are nested under
 * `node_modules/@xtandard/events/node_modules`, so the consumer cannot import them directly, and
 * the peers the fixture uses sit at its top level. Then `tsc` runs on:
 *
 * - `tsconfig.json`: a root-created engine into every adapter's `eventsPanel({ events })`, and the
 *   React embed beside root types (one copy of each type, nothing degraded to `any`);
 * - `tsconfig.elysia2.json`: the same for `/elysia2`, with `elysia` = Elysia 2;
 * - `tsconfig.declarations.json`, once per file of `src/declarations/`: `declaration: true` over
 *   the schema helpers of one entry (no TS2883).
 *
 *   bun run test:consumer
 *
 * @module
 */

import { cp, mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { $ } from "bun";

const ROOT = resolve(import.meta.dirname, "..");
const FIXTURE = join(ROOT, "test/consumer");
const CONFIGS = ["tsconfig.json", "tsconfig.elysia2.json", "tsconfig.declarations.json"];
/** Peers (and their types) the fixture imports, linked at the consumer's top level. */
const PEERS = [
  "@types/express",
  "@types/react",
  "@types/react-dom",
  "drizzle-orm",
  "elysia",
  "elysia-v2",
  "express",
  "hono",
  "react",
  "react-dom",
];

if (!(await Bun.file(join(ROOT, "dist/index.d.mts")).exists())) {
  console.error("consumer-types: no dist/ — run `bun run build` first");
  process.exit(1);
}

const pkg = (await Bun.file(join(ROOT, "package.json")).json()) as {
  dependencies: Record<string, string>;
};
const work = await mkdtemp(join(tmpdir(), "xtandard-events-consumer-"));
const link = async (name: string, into: string): Promise<void> => {
  const target = join(into, name);
  await mkdir(dirname(target), { recursive: true });
  await symlink(join(ROOT, "node_modules", name), target, "dir");
};

let failed = 0;
try {
  for (const file of ["package.json", "src", ...CONFIGS]) {
    await cp(join(FIXTURE, file), join(work, file), { recursive: true });
  }
  const modules = join(work, "node_modules");
  const installed = join(modules, "@xtandard/events");
  await mkdir(installed, { recursive: true });
  const tarball = (
    await $`bun pm pack --ignore-scripts --quiet --destination ${work}`.cwd(ROOT).text()
  )
    .trim()
    .split("\n")
    .pop()!;
  await $`tar -xzf ${join(work, basename(tarball))} -C ${installed} --strip-components=1`;
  for (const name of Object.keys(pkg.dependencies))
    await link(name, join(installed, "node_modules"));
  for (const name of PEERS) await link(name, modules);

  // One program per declaration file: a re-export one entry adds must not name a type for another.
  const declarations = (await readdir(join(work, "src/declarations")))
    .filter((f) => f.endsWith(".ts"))
    .sort();
  const programs = ["tsconfig.json", "tsconfig.elysia2.json"];
  for (const file of declarations) {
    const config = `tsconfig.declarations.${file.slice(0, -3)}.json`;
    await Bun.write(
      join(work, config),
      JSON.stringify({
        extends: "./tsconfig.declarations.json",
        include: [`src/declarations/${file}`],
      }),
    );
    programs.push(config);
  }

  const tsc = join(ROOT, "node_modules/.bin/tsc");
  for (const config of programs) {
    const result = await $`${tsc} -p ${config}`.cwd(work).nothrow();
    console.log(`consumer-types: ${config} ${result.exitCode === 0 ? "ok" : "FAILED"}`);
    if (result.exitCode !== 0) failed++;
  }
} finally {
  await rm(work, { recursive: true, force: true });
}
process.exit(failed === 0 ? 0 : 1);

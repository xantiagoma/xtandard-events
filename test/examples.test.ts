/**
 * The examples stay wired and working: every package.json export resolves to source in the
 * examples' tsconfig `paths` (what lets them typecheck and run without a build), every example
 * folder is runnable through scripts/example.ts with a README and a demo, and every demo — the
 * non-interactive end-to-end script `bun run examples:<name> --demo` runs — exits 0 against the
 * code in the working tree.
 */
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, test } from "vitest";
import { EXAMPLES } from "../scripts/example.ts";

const root = resolve(import.meta.dirname, "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
  exports: Record<string, unknown>;
  scripts: Record<string, string>;
};

/** Every import specifier the package exports (CSS, assets and package.json aside). */
const specifiers = Object.keys(pkg.exports)
  .filter((key) => key !== "./package.json" && !key.endsWith(".css") && !key.includes("*"))
  .map((key) => `@xtandard/events${key.slice(1)}`);

function tsconfigOf(tsconfig: string): {
  compilerOptions: { baseUrl?: string; paths: Record<string, string[]> };
} {
  const file = join(root, tsconfig);
  const { config, error } = ts.parseConfigFileTextToJson(file, readFileSync(file, "utf8"));
  expect(error).toBeUndefined();
  return config;
}

const pathsOf = (tsconfig: string) => tsconfigOf(tsconfig).compilerOptions.paths;

/** Mappings of the package whose target file is missing (built `dist/` targets aside). */
const missingTargets = (tsconfig: string) =>
  Object.entries(pathsOf(tsconfig))
    .filter(([s]) => s.startsWith("@xtandard/events"))
    .filter(([, [target]]) => !target!.includes("/dist/"))
    .filter(([, [target]]) => !existsSync(join(root, dirname(tsconfig), target!)));

describe.each([
  "examples/tsconfig.json",
  "examples/docs-snippets/tsconfig.json",
  "examples/widget/tsconfig.json",
])("%s", (tsconfig) => {
  const paths = pathsOf(tsconfig);

  test("maps every package.json export", () => {
    expect(specifiers.filter((s) => !paths[s])).toEqual([]);
  });

  test("every mapping points at an existing source file", () => {
    expect(missingTargets(tsconfig)).toEqual([]);
  });
});

test("examples/next/tsconfig.json maps the subpaths it uses to existing source files", () => {
  expect(Object.keys(pathsOf("examples/next/tsconfig.json")).length).toBeGreaterThan(0);
  expect(missingTargets("examples/next/tsconfig.json")).toEqual([]);
});

describe("example runner", () => {
  const dirs = readdirSync(join(root, "examples"), { withFileTypes: true })
    // shared/ is imported by every example; docs-snippets/ holds the docs' typechecked samples.
    .filter((d) => d.isDirectory() && !["shared", "docs-snippets", "node_modules"].includes(d.name))
    .map((d) => d.name);

  test("every example folder is registered, and every registration exists", () => {
    expect(
      Object.values(EXAMPLES)
        .map((e) => e.dir.replace("examples/", ""))
        .sort(),
    ).toEqual([...dirs].sort());
  });

  test.each(Object.entries(EXAMPLES))(
    "%s: package.json, README, demo, root script",
    (name, cfg) => {
      for (const file of ["package.json", "README.md", "src/demo.ts"]) {
        expect(existsSync(join(root, cfg.dir, file)), `${cfg.dir}/${file}`).toBe(true);
      }
      expect(pkg.scripts[`examples:${name}`]).toBe(`bun scripts/example.ts ${name}`);
      const examplePkg = JSON.parse(readFileSync(join(root, cfg.dir, "package.json"), "utf8"));
      expect(examplePkg.dependencies["@xtandard/events"]).toBe("file:../..");
    },
  );

  test("examples/README.md lists every example", () => {
    const readme = readFileSync(join(root, "examples/README.md"), "utf8");
    for (const name of Object.keys(EXAMPLES)) expect(readme).toContain(`examples:${name}`);
  });
});

/** Run a command in `cwd`; resolve with its exit code and combined output. */
function run(cmd: string[], cwd: string): Promise<{ code: number | null; output: string }> {
  return new Promise((done, fail) => {
    const child = spawn(cmd[0]!, cmd.slice(1), { cwd, env: process.env });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("error", fail);
    child.on("close", (code) => done({ code, output }));
  });
}

describe("demos", () => {
  // Each demo is a script that exits 0 when every step holds.
  test.each(Object.keys(EXAMPLES))(
    "%s --demo exits 0",
    async (name) => {
      const { demo, dir } = EXAMPLES[name]!;
      if (!demo) throw new Error(`${name} has no demo command`);
      const { code, output } = await run(demo, join(root, dir));
      expect(code, output).toBe(0);
      expect(output).toContain("✔ demo complete");
    },
    180_000,
  );
});

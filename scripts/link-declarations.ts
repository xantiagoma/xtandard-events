/**
 * Post-build step for the declaration trees `tsc` emits outside the pack build
 * (`dist/types-react` for `/react/embed`, `dist/types-elysia2` for `/elysia2`).
 *
 * `tsc` writes its own copy of every module those entries reach (the engine, the schema, the store
 * contract…). Those copies are different declarations from the ones the root entry ships, so a
 * value typed from `@xtandard/events` is "not assignable" to the same-named type from the copy
 * ("Two different types with this name exist"). This step links the tree to the package's own
 * entries instead:
 *
 * 1. every import / re-export / `import("…")` type of a declaration that a public entry exports
 *    is rewritten to that entry (`@xtandard/events`, `@xtandard/events/store/postgres`…), under
 *    the name the entry exports it as;
 * 2. files no longer reachable from the tree's entry are deleted, so no stray copy ships;
 * 3. relative specifiers lose their `.ts`/`.tsx` extensions (→ `.js`) and stylesheet side-effect
 *    imports are dropped (the `.css` files are not in the tree).
 *
 * Declarations no public entry exports (UI internals, the Elysia-specific types) stay as emitted.
 * The tree is ESM-only (`.d.ts` under `"type": "module"`), so the rewritten specifiers resolve to
 * the `.d.mts` entries.
 *
 *   bun scripts/link-declarations.ts <tree-dir> <entry-source>
 *   bun scripts/link-declarations.ts dist/types-react src/entry-react-embed.ts
 *
 * @module
 */

import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import ts from "typescript";

const ROOT = resolve(import.meta.dirname, "..");
const SRC = join(ROOT, "src");

/**
 * Subpaths never linked to: framework adapters (their declarations import the framework, which a
 * consumer of another entry may not have, or have at another major) and the trees this step fixes.
 */
const SKIP = new Set([
  "./bun",
  "./elysia",
  "./elysia2",
  "./express",
  "./hono",
  "./next",
  "./react/embed",
]);

/** A public spelling of a declaration: the specifier and the name that entry exports it under. */
interface PublicName {
  specifier: string;
  name: string;
}

/** A text replacement in one declaration file. */
interface Edit {
  start: number;
  end: number;
  text: string;
}

/** Public entries, root first: `[specifier, source file]`. */
async function publicEntries(): Promise<Array<[string, string]>> {
  const pkg = (await Bun.file(join(ROOT, "package.json")).json()) as {
    name: string;
    exports: Record<string, string | { import?: { types?: string } }>;
  };
  const entries: Array<[string, string]> = [];
  for (const [subpath, target] of Object.entries(pkg.exports)) {
    if (SKIP.has(subpath) || typeof target === "string") continue;
    const types = target.import?.types;
    const m = types?.match(/^\.\/dist\/([\w-]+)\.d\.mts$/);
    if (!m) continue;
    const source = join(SRC, `${m[1]}.ts`);
    if (!(await Bun.file(source).exists())) continue;
    entries.push([subpath === "." ? pkg.name : `${pkg.name}/${subpath.slice(2)}`, source]);
  }
  return entries.sort(([a], [b]) => Number(b === pkg.name) - Number(a === pkg.name));
}

function compilerOptions(): ts.CompilerOptions {
  const parsed = ts.getParsedCommandLineOfConfigFile(
    join(ROOT, "tsconfig.react.json"),
    {},
    { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} },
  );
  if (!parsed) throw new Error("link-declarations: cannot read tsconfig.react.json");
  return { ...parsed.options, noEmit: true };
}

function resolveAlias(checker: ts.TypeChecker, symbol: ts.Symbol): ts.Symbol {
  return symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
}

async function main(): Promise<void> {
  const [treeArg, entryArg] = process.argv.slice(2);
  if (!treeArg || !entryArg) {
    console.error("usage: bun scripts/link-declarations.ts <tree-dir> <entry-source>");
    process.exit(2);
  }
  const tree = resolve(ROOT, treeArg);
  const entrySource = resolve(ROOT, entryArg);
  const entries = await publicEntries();
  const program = ts.createProgram({
    rootNames: [...entries.map(([, file]) => file), entrySource],
    options: compilerOptions(),
  });
  const checker = program.getTypeChecker();

  // declaration → its first public spelling (root wins: it is listed first).
  const publicNames = new Map<ts.Symbol, PublicName>();
  for (const [specifier, file] of entries) {
    const source = program.getSourceFile(file);
    const module = source && checker.getSymbolAtLocation(source);
    if (!module) continue;
    for (const exported of checker.getExportsOfModule(module)) {
      const target = resolveAlias(checker, exported);
      if (!publicNames.has(target)) publicNames.set(target, { specifier, name: exported.name });
    }
  }

  /** The public spelling of `name` exported by the source module `module`, if any. */
  const lookup = (module: string, name: string): PublicName | undefined => {
    const source =
      program.getSourceFile(`${module}.ts`) ??
      program.getSourceFile(`${module}.tsx`) ??
      program.getSourceFile(module);
    const symbol = source && checker.getSymbolAtLocation(source);
    const member = symbol && checker.tryGetMemberInModuleExports(name, symbol);
    return member ? publicNames.get(resolveAlias(checker, member)) : undefined;
  };

  const files = (await readdir(tree, { recursive: true }))
    .filter((f) => f.endsWith(".d.ts"))
    .map((f) => join(tree, f));
  const texts = new Map<string, string>();
  let linked = 0;
  for (const file of files) {
    const text = await readFile(file, "utf8");
    const result = link(text, file, tree, lookup);
    linked += result.linked;
    texts.set(file, result.text);
  }

  // Keep only what the entry still reaches through relative specifiers.
  const entryDecl = join(tree, `${relative(SRC, entrySource).replace(/\.tsx?$/, "")}.d.ts`);
  const reachable = new Set<string>();
  const queue = [entryDecl];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (reachable.has(file) || !texts.has(file)) continue;
    reachable.add(file);
    for (const spec of relativeSpecifiers(texts.get(file)!)) {
      queue.push(join(dirname(file), spec.replace(/\.(?:tsx?|js)$/, "") + ".d.ts"));
    }
  }
  if (!reachable.has(entryDecl)) throw new Error(`link-declarations: no ${entryDecl}`);

  // A kept file must not declare what a public entry ships: that would be a second copy.
  const copies: string[] = [];
  for (const file of reachable) {
    const module = join(SRC, relative(tree, file)).replace(/\.d\.ts$/, "");
    const source = program.getSourceFile(`${module}.ts`) ?? program.getSourceFile(`${module}.tsx`);
    const symbol = source && checker.getSymbolAtLocation(source);
    for (const exported of symbol ? checker.getExportsOfModule(symbol) : []) {
      const target = resolveAlias(checker, exported);
      const local = target.declarations?.some((d) => d.getSourceFile() === source);
      if (local && publicNames.has(target))
        copies.push(`${relative(tree, file)}: ${exported.name}`);
    }
  }
  if (copies.length > 0) {
    throw new Error(
      `link-declarations: public declarations still copied:\n  ${copies.join("\n  ")}`,
    );
  }
  for (const file of files) {
    if (reachable.has(file)) await writeFile(file, texts.get(file)!);
    else await rm(file);
  }
  await removeEmptyDirs(tree);
  const kept = [...reachable].map((f) => relative(tree, f).split(sep).join("/")).sort();
  console.log(
    `link-declarations: ${linked} name(s) linked to the package's entries; kept ${kept.length} file(s) in ${relative(ROOT, tree)}: ${kept.join(", ")}`,
  );
}

/** Rewrite one declaration file: public names to their entries, specifiers to `.js`. */
function link(
  text: string,
  file: string,
  tree: string,
  lookup: (module: string, name: string) => PublicName | undefined,
): { text: string; linked: number } {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  // The source module a relative specifier of this declaration file names.
  const sourceDir = join(SRC, relative(tree, dirname(file)));
  const moduleOf = (spec: string) => join(sourceDir, spec).replace(/\.(?:tsx?|js)$/, "");
  const edits: Edit[] = [];
  let linked = 0;

  for (const statement of source.statements) {
    const spec = moduleSpecifier(statement);
    if (spec === undefined || !spec.startsWith(".")) continue;
    if (ts.isImportDeclaration(statement) && spec.endsWith(".css") && !statement.importClause) {
      edits.push({ start: statement.getFullStart(), end: statement.getEnd(), text: "" });
      continue;
    }
    const split = splitNamed(statement, moduleOf(spec), lookup);
    if (!split) continue;
    linked += split.linked;
    edits.push({ start: statement.getStart(source), end: statement.getEnd(), text: split.text });
  }

  const visit = (node: ts.Node): void => {
    if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal) &&
      node.argument.literal.text.startsWith(".") &&
      node.qualifier
    ) {
      const first = leftmost(node.qualifier);
      const found = lookup(moduleOf(node.argument.literal.text), first.text);
      if (found) {
        linked++;
        edits.push({
          start: node.argument.literal.getStart(source),
          end: node.argument.literal.getEnd(),
          text: JSON.stringify(found.specifier),
        });
        if (found.name !== first.text) {
          edits.push({ start: first.getStart(source), end: first.getEnd(), text: found.name });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);

  let out = "";
  let at = 0;
  for (const edit of edits.sort((a, b) => a.start - b.start)) {
    out += text.slice(at, edit.start) + edit.text;
    at = edit.end;
  }
  out += text.slice(at);
  // `./x.ts` / `./x.tsx` → `./x.js` (resolves to `./x.d.ts` in every resolution mode).
  out = out.replace(/(["'])(\.\.?\/[^"']*?)\.tsx?\1/g, "$1$2.js$1");
  return { text: out, linked };
}

/**
 * Split `import { a, b } from "./m"` / `export { a, b } from "./m"` into one declaration per
 * public entry plus the remainder; `undefined` when no name is public.
 */
function splitNamed(
  statement: ts.Statement,
  module: string,
  lookup: (module: string, name: string) => PublicName | undefined,
): { text: string; linked: number } | undefined {
  let keyword: "import" | "export";
  let typeOnly: boolean;
  let elements: ReadonlyArray<ts.ImportSpecifier | ts.ExportSpecifier>;
  let spec: string;
  if (
    ts.isImportDeclaration(statement) &&
    statement.importClause &&
    !statement.importClause.name &&
    statement.importClause.namedBindings &&
    ts.isNamedImports(statement.importClause.namedBindings)
  ) {
    keyword = "import";
    typeOnly = statement.importClause.isTypeOnly;
    elements = statement.importClause.namedBindings.elements;
    spec = (statement.moduleSpecifier as ts.StringLiteral).text;
  } else if (
    ts.isExportDeclaration(statement) &&
    statement.exportClause &&
    ts.isNamedExports(statement.exportClause) &&
    statement.moduleSpecifier
  ) {
    keyword = "export";
    typeOnly = statement.isTypeOnly;
    elements = statement.exportClause.elements;
    spec = (statement.moduleSpecifier as ts.StringLiteral).text;
  } else {
    return undefined;
  }

  const groups = new Map<string, string[]>();
  const local: string[] = [];
  let linked = 0;
  for (const el of elements) {
    const imported = (el.propertyName ?? el.name).text;
    const found = lookup(module, imported);
    const type = el.isTypeOnly ? "type " : "";
    if (!found) {
      local.push(el.getText());
      continue;
    }
    linked++;
    const binding = found.name === el.name.text ? found.name : `${found.name} as ${el.name.text}`;
    const list = groups.get(found.specifier) ?? [];
    list.push(type + binding);
    groups.set(found.specifier, list);
  }
  if (linked === 0) return undefined;
  const head = typeOnly ? `${keyword} type` : keyword;
  const parts = [...groups].map(
    ([specifier, list]) => `${head} { ${list.join(", ")} } from ${JSON.stringify(specifier)};`,
  );
  if (local.length > 0) parts.push(`${head} { ${local.join(", ")} } from ${JSON.stringify(spec)};`);
  return { text: parts.join("\n"), linked };
}

function moduleSpecifier(statement: ts.Statement): string | undefined {
  if (
    (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) &&
    statement.moduleSpecifier &&
    ts.isStringLiteral(statement.moduleSpecifier)
  ) {
    return statement.moduleSpecifier.text;
  }
  return undefined;
}

function leftmost(name: ts.EntityName): ts.Identifier {
  return ts.isIdentifier(name) ? name : leftmost(name.left);
}

/** Every relative module specifier in a declaration file (statements and `import("…")` types). */
function relativeSpecifiers(text: string): string[] {
  const source = ts.createSourceFile("x.d.ts", text, ts.ScriptTarget.Latest, true);
  const specs: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isStatement(node)) {
      const spec = moduleSpecifier(node);
      if (spec?.startsWith(".")) specs.push(spec);
    }
    if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal) &&
      node.argument.literal.text.startsWith(".")
    ) {
      specs.push(node.argument.literal.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return specs;
}

async function removeEmptyDirs(dir: string): Promise<boolean> {
  let empty = true;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory() && (await removeEmptyDirs(path))) await rm(path, { recursive: true });
    else empty = false;
  }
  return empty;
}

await main();

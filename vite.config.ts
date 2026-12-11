import { defineConfig } from "vite-plus";
import { defineXtandardConfig } from "@xtandard/kit/build";

// The family skeleton (test projects, retry, v8 coverage, lint/fmt ignores, the staged
// formatter, ESM + CJS pack with bun:* never bundled) is the kit's; events passes its entries,
// its type tests and its Bun-only drivers. A new subpath adds its entry here (ADR 0001).
export default defineConfig(
  defineXtandardConfig({
    entries: [
      "src/index.ts",
      "src/catalog.ts",
      "src/testing.ts",
      "src/entry-store-memory.ts",
      "src/entry-store-postgres.ts",
      "src/entry-store-sqlite.ts",
    ],
    typecheck: true,
    coverage: {
      // bun:sqlite only exists under Bun — covered by `bun run test:bun`, not vitest.
      exclude: ["src/storage/sqlite.ts"],
    },
  }),
);

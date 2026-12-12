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
      "src/entry-store-mysql.ts",
      "src/entry-store-timescale.ts",
      "src/entry-store-duckdb.ts",
      "src/entry-store-clickhouse.ts",
      "src/entry-store-mongodb.ts",
      "src/entry-hooks-log.ts",
      "src/entry-bridges-audit.ts",
      "src/entry-bridges-webhooks.ts",
      "src/entry-bridges-flags.ts",
      "src/entry-storage-memory.ts",
      "src/entry-storage-file.ts",
      "src/entry-storage-redis.ts",
      "src/entry-storage-postgres.ts",
      "src/entry-storage-drizzle.ts",
      "src/entry-storage-mongodb.ts",
      "src/entry-storage-sqlite.ts",
      "src/entry-storage-libsql.ts",
      "src/entry-storage-unstorage.ts",
      "src/entry-storage-cloudflare-kv.ts",
      "src/entry-drizzle-pg.ts",
      "src/entry-drizzle-mysql.ts",
      "src/entry-drizzle-sqlite.ts",
      "src/entry-auth-none.ts",
      "src/entry-auth-basic.ts",
      "src/entry-auth-delegated.ts",
      "src/entry-authorization-none.ts",
      "src/entry-authorization-roles.ts",
      "src/entry-authorization-delegated.ts",
      "src/entry-bun.ts",
      "src/entry-elysia.ts",
      "src/entry-elysia2.ts",
      "src/entry-express.ts",
      "src/entry-hono.ts",
      "src/entry-next.ts",
      "src/cli.ts",
      "src/entry-react.ts",
    ],
    typecheck: true,
    coverage: {
      // bun:sqlite only exists under Bun — covered by `bun run test:bun`, not vitest.
      exclude: ["src/storage/sqlite.ts"],
    },
  }),
);

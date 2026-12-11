import { definePlaywrightConfig } from "@xtandard/kit/build";

/**
 * Browser e2e for the admin SPA and the React embed + hooks. Builds the library
 * (the `/react` hooks entry), the UI bundle and the embed (dist/react-embed.js +
 * scoped react.css), then boots the e2e server — the real handler over an in-memory
 * engine seeded with the demo dataset (e2e/server.ts, scripts/seed-demo.ts).
 *
 *   bun run test:e2e
 */
export default definePlaywrightConfig({
  port: 3412,
  serverCmd: "bun run build && bun e2e/server.ts",
  workers: 1,
  timeout: 300_000,
});

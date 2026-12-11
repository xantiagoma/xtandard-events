import { definePlaywrightConfig } from "@xtandard/kit/build";

/**
 * Browser e2e for the admin SPA and the React embed + hooks. Builds the library
 * (the `/react` hooks entry), the UI bundle and the embed (dist/react-embed.js +
 * scoped react.css), then boots the e2e server — the real panel over a seeded
 * in-memory demo engine (see e2e/server.ts).
 *
 *   bun run test:e2e
 */
export default definePlaywrightConfig({
  port: 3412,
  serverCmd: "bun run build && bun e2e/server.ts",
  workers: 1,
  timeout: 300_000,
});

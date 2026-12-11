import { defineUiConfig } from "@xtandard/kit/build";

// Separate build for the bundled admin SPA: src/ui → dist/ui (emptied first), served by the panel
// handler. `base: "./"` keeps asset URLs relative so the SPA works under any mount path via the
// injected <base> tag. `src/ui/public/` (the favicon) is copied as-is.
//
// `bun run dev:ui` serves the SPA with HMR and proxies `/config` and `/api` to an events panel:
// the e2e server by default (`bun e2e/server.ts`, the real handler over the seeded demo on :3412), or any panel via
// `EVENTS_API=http://localhost:3000`.
const target = process.env.EVENTS_API ?? "http://localhost:3412";

export default defineUiConfig().then((config) => ({
  ...config,
  server: {
    proxy: {
      "/config": { target, changeOrigin: true },
      "/api": { target, changeOrigin: true },
      "/v1": { target, changeOrigin: true },
    },
  },
}));

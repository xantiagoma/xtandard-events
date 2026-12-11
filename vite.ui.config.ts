import { defineUiConfig } from "@xtandard/kit/build";

// Separate build for the bundled admin SPA: src/ui → dist/ui (emptied first),
// served by the panel handler. `base: "./"` keeps asset URLs relative so the SPA
// works under any mount path via the injected <base> tag. `src/ui/public/`
// (the favicon) is copied as-is.
export default defineUiConfig();

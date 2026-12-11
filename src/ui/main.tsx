import { bootSpa } from "@xtandard/kit/ui";
import { App } from "./App.tsx";
import * as api from "./api.ts";
import { themeStore } from "./theme.ts";
import "./styles.css";

// The standalone SPA: the persisted theme on <html> before first paint, browser-history routing
// under the injected basePath, and a viewer token taken from `#token=` (the widget in an iframe).
bootSpa({ App, configGlobal: "__EVENTS_CONFIG__", themeKey: themeStore, tokenFromUrl: true, api });

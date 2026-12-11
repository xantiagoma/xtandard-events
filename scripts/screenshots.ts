/**
 * Docs screenshots of the real UI against the e2e server (real handler, seeded demo), light and dark:
 * docs/assets/screenshots/ui-{insights,funnels,retention,people,person,accounts,account,live,
 * projects,empty,widget,embed,hooks}-{light,dark}.png.
 *
 *   bun run build && bun run screenshots
 *
 * Boots the e2e server (panel + seeded data) on a spare port, drives Chromium with Playwright,
 * then stops the server. Every capture is full height (charts and tables are never cropped). `BASE_URL=…` targets an already-running one instead; `ONLY=insights,live`
 * captures a subset.
 *
 * @module
 */

import { mkdir } from "node:fs/promises";
import { chromium, type Page } from "playwright";

const PORT = process.env.PORT ?? "3498";
const BASE = process.env.BASE_URL?.replace(/\/$/, "") ?? `http://localhost:${PORT}`;
const OUT = new URL(process.env.OUT_DIR ?? "../docs/assets/screenshots/", import.meta.url);
const ONLY = process.env.ONLY?.split(",");
const VIEWPORT = { width: 1280, height: 860 };

const server = process.env.BASE_URL
  ? null
  : Bun.spawn(["bun", new URL("../e2e/server.ts", import.meta.url).pathname], {
      env: { ...process.env, PORT },
      stdout: "ignore",
      stderr: "inherit",
    });

async function waitForServer(timeoutMs = 30_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      if ((await fetch(`${BASE}/healthcheck`)).ok) return;
    } catch {
      // not up yet
    }
    await Bun.sleep(200);
  }
  throw new Error(`e2e server did not start on ${BASE}`);
}

interface Shot {
  name: string;
  /** Path, or a function of the theme (the embed host takes the theme in its URL). */
  path: (theme: "light" | "dark") => string;
  /** Wait for this text before capturing. */
  ready: string;
  /** Drive the page after it is ready. */
  act?: (page: Page) => Promise<void>;
  /** Capture the full height (default). `false` keeps the viewport. */
  fullPage?: boolean;
}

const q = (state: unknown) => `?q=${encodeURIComponent(JSON.stringify(state))}`;

const SHOTS: Shot[] = [
  {
    name: "insights",
    path: () =>
      `/${q({
        series: [
          { event: "$page", math: "total" },
          { event: "$any", math: "uniques" },
        ],
        interval: "day",
        range: { preset: "30d" },
        breakdown: "",
        where: [],
        chart: "line",
      })}`,
    ready: "Results",
  },
  {
    name: "insights-breakdown",
    path: () =>
      `/${q({ series: [{ event: "$any", math: "uniques" }], interval: "week", range: { preset: "90d" }, breakdown: "country", where: [], chart: "bar" })}`,
    ready: "Results",
  },
  {
    name: "funnels",
    path: () =>
      `/funnels${q({ steps: ["Signed Up", "Project Created", "Report Viewed", "Order Completed"], windowMs: 2592000000, unit: "person", breakdown: "", where: [], range: { preset: "90d" } })}`,
    ready: "Step details",
  },
  { name: "retention", path: () => "/retention", ready: "Average" },
  { name: "people", path: () => "/people", ready: "Grace Knuth" },
  { name: "person", path: () => "/people/prs_rs", ready: "Timeline" },
  { name: "accounts", path: () => "/accounts", ready: "Acme Corp" },
  { name: "account", path: () => "/accounts/acme", ready: "Members" },
  { name: "live", path: () => "/live", ready: "Streaming" },
  {
    name: "projects",
    path: () => "/projects?project=default",
    ready: "Write keys",
  },
  { name: "empty", path: () => "/?project=marketing", ready: "No events yet" },
  {
    name: "widget",
    path: (theme) => `/e2e/embed?view=widget&group=acme&theme=${theme}`,
    ready: "Viewer",
  },
  {
    name: "embed",
    path: (theme) => `/e2e/embed?view=dashboard&theme=${theme}`,
    ready: "Results",
  },
  {
    name: "hooks",
    path: (theme) => `/e2e/embed?view=hooks${theme === "dark" ? "&host=class" : ""}`,
    ready: "Sign-ups, 30 days",
  },
];

async function capture(page: Page, shot: Shot, theme: "light" | "dark"): Promise<void> {
  await page.goto(BASE + shot.path(theme));
  await page.getByText(shot.ready).first().waitFor({ timeout: 15_000 });
  await shot.act?.(page);
  // Let fonts, charts and transitions settle.
  await page.waitForTimeout(700);
  // Full height: grow the viewport to the tallest scroll area (the app shell scrolls inside its
  // main pane, which `fullPage` alone would crop), then let the layout reflow.
  const height = await page.evaluate(() => {
    let max = document.documentElement.scrollHeight;
    for (const el of document.querySelectorAll<HTMLElement>("*")) {
      if (el.scrollHeight > el.clientHeight + 1) {
        const style = getComputedStyle(el);
        if (/(auto|scroll)/.test(style.overflowY)) {
          max = Math.max(max, el.scrollHeight - el.clientHeight + window.innerHeight);
        }
      }
    }
    return Math.ceil(max);
  });
  if (shot.fullPage !== false && height > VIEWPORT.height) {
    await page.setViewportSize({ width: VIEWPORT.width, height: Math.min(height, 4000) });
    await page.waitForTimeout(400);
  }
  const file = new URL(`ui-${shot.name}-${theme}.png`, OUT);
  await page.screenshot({ path: file.pathname, fullPage: shot.fullPage !== false });
  await page.setViewportSize(VIEWPORT);
  console.log(`  ${file.pathname.split("/docs/")[1] ?? file.pathname}`);
}

try {
  await mkdir(OUT, { recursive: true });
  await waitForServer();
  const browser = await chromium.launch();
  for (const theme of ["light", "dark"] as const) {
    const context = await browser.newContext({
      viewport: VIEWPORT,
      deviceScaleFactor: 2,
      colorScheme: theme,
    });
    const page = await context.newPage();
    for (const shot of SHOTS)
      if (!ONLY || ONLY.includes(shot.name)) await capture(page, shot, theme);
    await context.close();
  }
  await browser.close();
} finally {
  server?.kill();
}

import { expect, test, type Locator, type Page } from "@playwright/test";

const nav = (page: Page) => page.getByRole("navigation", { name: "Main navigation" });

// The React embed + hooks on a themed host page (e2e/server.ts → /e2e/embed, mounting the built
// dist/react-embed.js + scoped react.css and the built hooks entry).

const wrapper = (page: Page): Locator => page.locator(".xtandard-events").first();

/** WCAG relative luminance of a computed CSS color (any syntax, incl. oklch). */
async function luminance(locator: Locator, prop: "color" | "background-color"): Promise<number> {
  return locator.evaluate((el, p) => {
    const value = getComputedStyle(el).getPropertyValue(p);
    const ctx = document.createElement("canvas").getContext("2d")!;
    ctx.fillStyle = value;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data).map((c) => {
      const s = c / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  }, prop);
}

const contrast = (a: number, b: number): number =>
  (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

async function expectPanelTheme(page: Page, theme: "light" | "dark") {
  const title = page.getByRole("heading", { name: "Insights" });
  await expect(title).toBeVisible();
  await expect
    .poll(async () => {
      const surface = await luminance(wrapper(page), "background-color");
      const text = await luminance(title, "color");
      return {
        surface: theme === "dark" ? surface < 0.05 : surface > 0.8,
        readable: contrast(text, surface) > 7,
      };
    })
    .toEqual({ surface: true, readable: true });
  await expect(wrapper(page)).toHaveAttribute("data-theme", theme);
}

test("dashboard embed inherits a dark host (class) and a light host", async ({ page }) => {
  await page.goto("/e2e/embed?view=dashboard&theme=inherit&host=class");
  await expectPanelTheme(page, "dark");
  await page.goto("/e2e/embed?view=dashboard&theme=inherit");
  await expectPanelTheme(page, "light");
});

test("dashboard embed follows a live host theme change (data-theme)", async ({ page }) => {
  await page.goto("/e2e/embed?view=dashboard&theme=inherit&host=attr");
  await expectPanelTheme(page, "dark");
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
  await expectPanelTheme(page, "light");
});

test("dashboard embed navigates in memory without touching the host URL", async ({ page }) => {
  await page.goto("/e2e/embed?view=dashboard&theme=dark");
  await expectPanelTheme(page, "dark");
  const url = page.url();
  await nav(page).getByRole("button", { name: "Funnels", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Funnels" })).toBeVisible();
  await nav(page).getByRole("button", { name: "People", exact: true }).click();
  await expect(page.getByRole("table", { name: "People" })).toBeVisible();
  expect(page.url()).toBe(url);
});

test("the embed's styles stay inside its wrapper", async ({ page }) => {
  await page.goto("/e2e/embed?view=dashboard&theme=dark");
  await expectPanelTheme(page, "dark");
  // The host bar keeps the host's light styling.
  const bar = page.locator(".host-bar");
  expect(await luminance(bar, "color")).toBeLessThan(0.05);
});

test("hooks render the host's own charts from the API", async ({ page }) => {
  await page.goto("/e2e/embed?view=hooks");
  await expect(page.getByTestId("hook-trends")).toContainText(/\d+/);
  await expect(page.getByTestId("hook-funnel")).toContainText("%");
  await expect(page.getByTestId("hook-names").getByRole("listitem").first()).toBeVisible();
});

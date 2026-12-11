import { expect, test, type Page } from "@playwright/test";

const nav = (page: Page) => page.getByRole("navigation", { name: "Main navigation" });

// The viewer widget: a token scoped to a project (and optionally an account), reduced chrome.

test("the widget shows the token's scope and only the read views", async ({ page }) => {
  await page.goto("/e2e/embed?view=widget&group=acme&theme=light");
  await expect(page.getByTestId("viewer-scope")).toContainText("acme");
  await expect(page.getByRole("heading", { name: "Insights" })).toBeVisible();
  for (const tab of ["Insights", "Funnels", "Retention", "Live"]) {
    await expect(nav(page).getByRole("button", { name: tab, exact: true })).toBeVisible();
  }
  for (const tab of ["People", "Accounts", "Projects"]) {
    await expect(nav(page).getByRole("button", { name: tab, exact: true })).toHaveCount(0);
  }
  await expect(page.getByRole("combobox", { name: "Project" })).toHaveCount(0);
});

test("widget requests carry the bearer token and stay on its project", async ({ page }) => {
  const seen: { url: string; auth: string | null }[] = [];
  page.on("request", (r) => {
    if (r.url().includes("/api/"))
      seen.push({ url: r.url(), auth: r.headers().authorization ?? null });
  });
  await page.goto("/e2e/embed?view=widget&theme=light");
  await expect(page.getByRole("img", { name: /Trends/ })).toBeVisible();
  expect(seen.length).toBeGreaterThan(0);
  for (const r of seen) {
    expect(r.auth).toMatch(/^Bearer evt_/);
    expect(r.url).toMatch(/\/api\/projects\/default\//);
  }
});

test("the widget's live view streams for the token's project", async ({ page }) => {
  await page.goto("/e2e/embed?view=widget&group=acme&theme=dark");
  await nav(page).getByRole("button", { name: "Live", exact: true }).click();
  await expect(page.getByTestId("event-row").first()).toBeVisible();
});

test("the panel itself opens in viewer mode with ?token=", async ({ page, request }) => {
  const { token } = (await (await request.get("/e2e/token?group=globex")).json()) as {
    token: string;
  };
  await page.goto(`/?token=${token}`);
  await expect(page.getByTestId("viewer-scope")).toContainText("globex");
  await expect(nav(page).getByRole("button", { name: "Projects", exact: true })).toHaveCount(0);
});

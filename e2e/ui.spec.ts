import { expect, test, type Page } from "@playwright/test";

// The admin SPA served by the real handler over the seeded demo (e2e/server.ts). Panels:
// `/` (every action), `/readonly/` (readonly: writes hidden) and `/analyst/` (read actions only).

/** Pick `option` in the kit dropdown labelled `label`. */
async function pick(page: Page, label: string, option: string | RegExp) {
  await page.getByRole("combobox", { name: label }).click();
  await page.getByRole("option", { name: option }).first().click();
}

const trendsRows = (page: Page) =>
  page.getByRole("table", { name: "Trends results" }).getByTestId("trends-row");

test("insights: series, breakdown and interval drive the chart, table and URL", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Insights" })).toBeVisible();
  await expect(page.getByRole("img", { name: /Trends, daily/ })).toBeVisible();
  await expect(trendsRows(page)).toHaveCount(1);

  await pick(page, "Series A event", "Page view");
  await page.getByRole("button", { name: "Add series" }).click();
  await expect(page.getByTestId("series-row")).toHaveCount(2);
  await pick(page, "Series B math", "Unique people");
  await expect(trendsRows(page)).toHaveCount(2);
  await expect(page).toHaveURL(/q=/);

  await page.getByRole("button", { name: "Week", exact: true }).click();
  await expect(page.getByRole("img", { name: /Trends, weekly/ })).toBeVisible();

  await page.getByLabel("Breakdown", { exact: true }).fill("country");
  await expect.poll(async () => trendsRows(page).count()).toBeGreaterThan(4);
  await expect(trendsRows(page).first()).toContainText("US");

  // The state is in the URL: a reload restores it.
  await page.reload();
  await expect(page.getByTestId("series-row")).toHaveCount(2);
  await expect(page.getByLabel("Breakdown", { exact: true })).toHaveValue("country");
});

test("insights: a property filter narrows the result", async ({ page }) => {
  await page.goto("/");
  const total = async () =>
    Number((await trendsRows(page).first().locator("td").nth(2).textContent())?.replace(/\D/g, ""));
  await expect(trendsRows(page)).toHaveCount(1);
  const before = await total();
  await page.getByRole("button", { name: "Add filter" }).click();
  await page.getByLabel("Filter 1 field").fill("country");
  await page.getByLabel("Filter 1 value").fill("US");
  await expect.poll(total).toBeLessThan(before);
  await expect(page).toHaveURL(/country/);
});

test("funnels: steps produce conversion bars and a step table", async ({ page }) => {
  await page.goto("/funnels");
  await expect(page.getByRole("heading", { name: "Funnels" })).toBeVisible();
  await pick(page, "Step 1 event", "Signed Up");
  await pick(page, "Step 2 event", "Project Created");
  await page.getByRole("button", { name: "Add step" }).click();
  await pick(page, "Step 3 event", "Order Completed");
  await expect(page.getByTestId("funnel-step-1")).toContainText("100%");
  await expect(page.getByTestId("funnel-step-3")).toContainText("converted");
  await expect(page.getByRole("table", { name: "Funnel results" })).toBeVisible();
});

test("funnels: any-order steps and a saved-cohort picker (ADR 0016)", async ({ page }) => {
  await page.goto("/funnels");
  await pick(page, "Step 1 event", "Signed Up");
  await pick(page, "Step 2 event", "Project Created");
  await page.getByRole("button", { name: "Any order", exact: true }).click();
  await expect(page).toHaveURL(/unordered/);
  await expect(page.getByTestId("funnel-step-1")).toContainText("100%");
  await expect(page.getByRole("combobox", { name: "Cohort" })).toBeVisible();
});

test("paths: a Sankey after an event, with a transitions table", async ({ page }) => {
  await page.goto("/paths");
  await expect(page.getByRole("heading", { name: "Paths" })).toBeVisible();
  await pick(page, "Anchor event", "Signed Up");
  await expect(page.getByRole("img", { name: /Paths after Signed Up/ })).toBeVisible();
  await expect(page.getByTestId("sankey-node").first()).toBeVisible();
  await expect(page.getByRole("table", { name: "Path transitions" })).toBeVisible();
  await page.getByRole("button", { name: "Before", exact: true }).click();
  await expect(page.getByRole("img", { name: /Paths before Signed Up/ })).toBeVisible();
});

test("cohorts: build, size, save, members, pick in a report, delete", async ({ page }) => {
  await page.goto("/cohorts");
  await expect(page.getByRole("heading", { name: "Cohorts" })).toBeVisible();
  await page.getByRole("button", { name: "New cohort" }).click();
  await page.getByLabel("Name").fill("E2E buyers");
  await pick(page, "Condition 1 event", "Order Completed");
  await pick(page, "Condition 1 time window", "ever");
  await expect(page.getByTestId("cohort-size")).toContainText(/\d+ (people|person) today/);
  await page.getByRole("button", { name: "Save cohort" }).click();
  await expect(page.getByRole("list", { name: "Saved cohorts" })).toContainText("E2E buyers");
  await expect(page.getByRole("list", { name: "Cohort members" })).toBeVisible();

  await page.goto("/");
  await pick(page, "Cohort", "E2E buyers");
  await expect(page).toHaveURL(/coh_/);

  await page.goto("/cohorts");
  await page.getByRole("button", { name: /E2E buyers/ }).click();
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await page.getByRole("button", { name: "Delete cohort" }).click();
  await expect(page.getByRole("list", { name: "Saved cohorts" })).toHaveCount(0);
});

test("retention: the cohort heatmap renders with an average row", async ({ page }) => {
  await page.goto("/retention");
  const table = page.getByRole("table", { name: "Retention by cohort" });
  await expect(table).toBeVisible();
  await expect(table.getByText("Average", { exact: true })).toBeVisible();
  await expect(table.getByRole("columnheader", { name: "Week 0" })).toBeVisible();
});

test("people: search, person page, export and a typed-confirm delete", async ({ page }) => {
  await page.goto("/people");
  await page.getByLabel("Search people").fill("Ada Hopper");
  const people = page.getByRole("table", { name: "People" });
  await expect(people.getByRole("row")).toHaveCount(2);
  await people.getByRole("button", { name: /Ada Hopper/ }).click();
  await expect(page.getByRole("heading", { name: "Ada Hopper" })).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Distinct ids" }).getByText("user_128"),
  ).toBeVisible();
  await expect(page.getByTestId("event-row").first()).toBeVisible();

  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export data" }).click();
  expect((await download).suggestedFilename()).toMatch(/prs_sk.*\.json$/);

  await page.getByRole("button", { name: "Delete" }).click();
  const dialog = page.getByRole("dialog");
  const confirm = dialog.getByRole("button", { name: /Delete/ });
  await expect(confirm).toBeDisabled();
  await dialog.getByLabel("Person id to confirm").fill("prs_sk");
  await confirm.click();
  await expect(page).toHaveURL(/\/people$/);
  await page.getByLabel("Search people").fill("Ada Hopper");
  await expect(page.getByText(/Nobody matches/)).toBeVisible();
});

test("accounts: list and account page with members", async ({ page }) => {
  await page.goto("/accounts");
  await page.getByLabel("Search accounts").fill("acme");
  await page
    .getByRole("table", { name: "Accounts" })
    .getByRole("button", { name: /Acme Corp/ })
    .click();
  await expect(
    page.getByRole("list", { name: "Members" }).getByRole("listitem").first(),
  ).toBeVisible();
  await expect(page.getByTestId("event-row").first()).toBeVisible();
});

test("live: new events stream in, pause stops them", async ({ page }) => {
  await page.goto("/live");
  await expect(page.getByTestId("event-row").first()).toBeVisible();
  await expect(page.getByTestId("live-received")).toContainText(/[1-9]\d* new/, {
    timeout: 10_000,
  });
  await page.getByRole("button", { name: "Pause" }).click();
  const paused = await page.getByTestId("live-received").textContent();
  await page.waitForTimeout(4500);
  await expect(page.getByTestId("live-received")).toHaveText(paused!);
  await expect(page.getByRole("button", { name: "Resume" })).toBeVisible();
});

test("projects: create a key, copy it, revoke it", async ({ page }) => {
  await page.goto("/projects?project=default");
  const keysTable = page.getByRole("table", { name: "Write keys" });
  await expect(keysTable).toBeVisible();
  const before = await keysTable.getByRole("row").count();
  await page.getByRole("button", { name: "New key" }).click();
  await page.getByLabel("Label").fill("E2E key");
  await page.getByRole("button", { name: "Create key" }).click();
  await expect(keysTable.getByRole("row")).toHaveCount(before + 1);
  const row = keysTable.getByRole("row", { name: /E2E key/ });
  await row.getByRole("button", { name: "Revoke" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Revoke key" }).click();
  await expect(row.getByText("Revoked")).toBeVisible();
  await expect(page.getByText("@segment/analytics-next")).toBeVisible();
});

test("an empty project teaches how to send the first event", async ({ page, request }) => {
  const { keys } = (await (await request.get("/api/projects/marketing/keys")).json()) as {
    keys: { key: string }[];
  };
  await page.goto("/?project=marketing");
  await expect(page.getByTestId("no-events")).toContainText("No events yet");
  await expect(page.getByText(keys[0]!.key, { exact: false }).first()).toBeVisible();
});

test("project switcher keeps the view and moves the data", async ({ page }) => {
  await page.goto("/people");
  await pick(page, "Project", "Marketing site");
  await expect(page).toHaveURL(/project=marketing/);
  await expect(page.getByTestId("no-events")).toBeVisible();
});

test("readonly hides every write", async ({ page }) => {
  await page.goto("/readonly/projects?project=default");
  await expect(page.getByRole("table", { name: "Write keys" })).toBeVisible();
  await expect(page.getByRole("button", { name: "New key" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Revoke" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "New project" })).toHaveCount(0);
  await page.goto("/readonly/people/prs_rs");
  await expect(page.getByRole("heading", { name: "Margaret Lovelace" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Delete" })).toHaveCount(0);
});

test("allowed actions gate writes for a read-only principal", async ({ page }) => {
  await page.goto("/analyst/people/prs_rs");
  await expect(page.getByRole("heading", { name: "Margaret Lovelace" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Delete" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Export data" })).toHaveCount(0);
});

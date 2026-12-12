import { expect, test, type Page } from "@playwright/test";

// The Experiments view over the seeded demo A/B test (scripts/seed-demo.ts `DEMO_EXPERIMENT`):
// `new-onboarding` exposures — `control` 8 of 23 converted, `checklist` 16 of 23 — with
// `Onboarding Completed` as the conversion. Counts are not pinned exactly: the people spec deletes
// a control user ("Ada Hopper") when it runs first.

/** Pick `option` in the kit dropdown labelled `label`. */
async function pick(page: Page, label: string, option: string | RegExp) {
  await page.getByRole("combobox", { name: label }).click();
  await page.getByRole("option", { name: option }).first().click();
}

test("experiments: flags from exposures, a variant readout with significance", async ({ page }) => {
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("button", { name: "Experiments" })
    .click();
  await expect(page.getByRole("heading", { name: "Experiments" })).toBeVisible();

  // The flags seen in `Experiment Viewed`, with their exposed people.
  const flags = page.getByRole("table", { name: "Flags with exposures" });
  const row = flags.getByRole("row", { name: /new-onboarding/ });
  await expect(row).toContainText(/\d+/);
  await row.getByRole("button", { name: "new-onboarding" }).click();
  await expect(page.getByText("Pick the conversion event.")).toBeVisible();

  await pick(page, "Conversion event", "Onboarding Completed");
  const variants = page.getByRole("table", { name: "Experiment variants" });
  await expect(variants.getByRole("row")).toHaveCount(3); // header + two variants
  const control = variants.getByRole("row", { name: /^control/ });
  const checklist = variants.getByRole("row", { name: /^checklist/ });
  await expect(control).toContainText("control");
  await expect(checklist).toContainText("23"); // exposed
  await expect(checklist).toContainText("16"); // converted
  await expect(checklist).toContainText("significant");
  await expect(
    page.getByRole("figure", { name: /Conversion to Onboarding Completed/ }),
  ).toBeVisible();
  await expect(page.getByText(/each variant needs/)).toBeVisible();

  // The state is in the URL: a reload restores the readout; the control can be switched.
  await expect(page).toHaveURL(/q=/);
  await page.reload();
  await expect(variants.getByRole("row")).toHaveCount(3);
  await pick(page, "Control variant", "checklist");
  await expect(variants.getByRole("row", { name: /^checklist/ })).toContainText("control");
  await expect(variants.getByRole("row", { name: /^control/ })).toContainText("significant");
});

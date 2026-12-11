import { expect, test } from "@playwright/test";

test("UX020 moves through committed project visits using the existing navigation route", async ({ page }) => {
  await page.setViewportSize({ width: 944, height: 640 });
  await page.goto("/?locale=en&theme=light");
  const open = async (id: number, name: string) => {
    await page.getByTestId(`project-card-${id}`).locator(".handoff-row-main").click();
    await expect(page.locator("#detail-title")).toHaveText(name);
  };
  await open(1, "debrief");
  await open(2, "api-console");
  await open(3, "proposal-portal");
  const back = page.getByRole("button", { name: /^Previous inspected project/ });
  const forward = page.getByRole("button", { name: /^Next inspected project/ });
  await expect(back).toHaveAccessibleName("Previous inspected project: api-console");
  await back.focus(); await page.keyboard.press("Enter");
  await expect(page.locator("#detail-title")).toHaveText("api-console");
  await expect(page.getByRole("button", { name: "Close details", exact: true })).toBeFocused();
  await back.click();
  await expect(page.locator("#detail-title")).toHaveText("debrief");
  await expect(back).toBeDisabled();
  await forward.focus(); await page.keyboard.press("Enter");
  await expect(page.locator("#detail-title")).toHaveText("api-console");
  await page.locator(".inspector-actions .primary-button").click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain("api-console");
  await open(4, "research-catalog");
  await expect(forward).toBeDisabled();
  await back.click();
  await expect(page.locator("#detail-title")).toHaveText("api-console");
  await page.getByLabel("Show full project location", { exact: true }).click();
  await expect(page.locator(".inspector-location p")).toHaveText("/Users/demo/Projects/api-console");
  await expect(page.locator(".inspector-location").getByRole("button")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: "../../artifacts/qa/UX020-en-944.png" });
});

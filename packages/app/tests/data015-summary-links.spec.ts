import { expect, test } from "@playwright/test";

test("DATA015 visible summary references use the demo safe opener, with no external request", async ({ page }) => {
  const externalRequests: string[] = [];
  page.on("request", request => {
    if (/^https?:/.test(request.url()) && !request.url().startsWith("http://127.0.0.1:1420/")) externalRequests.push(request.url());
  });
  let popups = 0;
  page.on("popup", popup => { popups += 1; void popup.close(); });
  await page.route("https://example.com/**", route => route.abort());
  await page.goto("/?fixture=summary-links&locale=en&theme=light");
  await page.getByTestId("project-card-1510").locator(".handoff-row-main").click();
    await page.locator(".inspector-context > summary").click();
  const current = page.locator(".inspector-summary").getByRole("link", { name: /visible reference/ });
  await expect(current).toHaveAttribute("href", "https://example.com/current?source=summary#evidence");
  await current.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/fixture=summary-links/);
  await page.locator('[data-session-id="1510"] .session-context > summary').click();
  const historical = page.locator('[data-session-id="1510"] .summary-disclosure');
  await expect(historical.getByRole("link")).toHaveCount(0);
  await expect(historical.locator("a, img, iframe, script")).toHaveCount(0);
  const toggle = historical.getByRole("button", { name: "Show more", exact: true });
  await toggle.focus();
  await page.keyboard.press("Enter");
  const reference = historical.getByRole("link", { name: /Expanded reference/ });
  await expect(reference).toHaveAttribute("href", "https://example.com/history");
  await reference.focus();
  await page.keyboard.press("Enter");
  await historical.getByRole("button", { name: "Show less", exact: true }).focus();
  await page.keyboard.press("Enter");
  await expect(historical.getByRole("link")).toHaveCount(0);
  await expect(historical.getByRole("button", { name: "Show more", exact: true })).toBeFocused();
  expect(externalRequests).toEqual([]);
  expect(popups).toBe(0);
  await page.screenshot({ path: "../../artifacts/qa/DATA015-en-1280.png" });
});

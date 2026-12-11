import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

const locales = [
  { locale: "en", retry: "Try Again", dismiss: "Dismiss notice", success: "Recap copied" },
  { locale: "zh-Hant", retry: "再試一次", dismiss: "關閉通知", success: "交接摘要已複製" },
  { locale: "zh-Hans", retry: "再试一次", dismiss: "关闭通知", success: "交接摘要已复制" },
] as const;
for (const locale of locales) {
  for (const width of [944, 1280]) {
    test(`UX014 recovery ${locale.locale} ${width}`, async ({ page }) => {
      await page.setViewportSize({ width, height: width === 944 ? 640 : 800 });
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.addInitScript(() => {
        let attempts = 0;
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
          writeText: async () => {
            attempts += 1;
            if (attempts === 1) throw new Error("PRIVATE_PATH SQL_PROVIDER https://private.invalid REQUEST_ID");
            await new Promise<void>((resolve) => window.setTimeout(resolve, 200));
          },
        } });
      });
      await page.goto(`/?locale=${locale.locale}&theme=${width === 944 ? "dark" : "light"}`);
      const row = page.getByTestId("project-card-1").locator(".handoff-row-main");
      await row.focus();
      await page.keyboard.press("Meta+Enter");
      const surface = page.locator(".action-notice");
      await expect(surface.getByRole("alert")).toBeVisible();
      await expect(surface).not.toContainText(/PRIVATE_PATH|SQL_PROVIDER|private.invalid|REQUEST_ID/);
      await page.waitForTimeout(2_700);
      await expect(surface.getByRole("alert")).toBeVisible();
      const retry = surface.getByRole("button", { name: locale.retry, exact: true });
      await retry.focus();
      await page.keyboard.press("Enter");
      await expect(surface.locator("button").first()).toHaveAttribute("aria-disabled", "true");
      await expect(surface.getByRole("status")).toHaveText(locale.success);
      await expect(surface.locator("button").first()).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(surface.getByRole("button", { name: locale.dismiss })).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(surface).toHaveCount(0);
      await expect(row).toBeFocused();
      // Recreate an error for the review image and unobstructed-flow assertions.
      await page.evaluate(() => {
        navigator.clipboard.writeText = async () => { throw new Error("PRIVATE_PATH SQL_PROVIDER REQUEST_ID"); };
      });
      await page.keyboard.press("Meta+Enter");
      await expect(surface.getByRole("alert")).toBeVisible();
      const noticeBox = await surface.boundingBox();
      const headerBox = await page.locator(".handoff-content-header").boundingBox();
      expect(noticeBox!.y + noticeBox!.height).toBeLessThanOrEqual(headerBox!.y);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      const axe = await new AxeBuilder({ page }).include(".action-notice").analyze();
      expect(axe.violations).toEqual([]);
      await row.click();
      await expect(surface).toHaveCount(0);
      await expect(page.locator(".handoff-inspector")).toBeVisible();
      await page.keyboard.press("Meta+Enter");
      await expect(surface.getByRole("alert")).toBeVisible();
      const inspectorBox = await page.locator(".detail-inspector").boundingBox();
      const scopedNoticeBox = await surface.boundingBox();
      expect(scopedNoticeBox!.y + scopedNoticeBox!.height).toBeLessThanOrEqual(inspectorBox!.y);
      await page.screenshot({ path: `../../artifacts/qa/UX014-${locale.locale}-${width}.png` });
    });
  }
}

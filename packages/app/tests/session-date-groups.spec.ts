import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

test.use({ timezoneId: "Asia/Taipei" });

for (const locale of ["en", "zh-Hant", "zh-Hans"] as const) {
  for (const theme of ["light", "dark"] as const) {
    for (const width of [944, 1280]) {
      test(`session date disclosures ${locale} ${theme} ${width}`, async ({ page }) => {
        const errors: string[] = [];
        const failures: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        page.on("requestfailed", (request) => failures.push(request.url()));
        await page.setViewportSize({ width, height: 800 });
        await page.goto(`/?fixture=long-history&locale=${locale}&theme=${theme}`);
        await page.evaluate(async () => {
          const path = "/src/data/demo-repository.ts";
          const { DemoRepository } = await import(path);
          const original = DemoRepository.prototype.loadProjectDetail;
          DemoRepository.prototype.loadProjectDetail = async function (id: number) {
            const detail = await original.call(this, id);
            detail.sessions.slice(0, 6).forEach((session: { endedAt: string }, index: number) => {
              session.endedAt = new Date(2026, 10, 9 - Math.floor(index / 2), 12 - index % 2).toISOString();
            });
            return detail;
          };
        });
        await page.getByTestId("project-card-1600").locator(".handoff-row-main").click();
        const timeline = page.locator(".inspector-timeline");
        const dates = timeline.locator(".session-date-toggle");
        const newest = dates.nth(0);
        const older = dates.nth(1);
        const firstEntry = timeline.locator('[data-session-id="16000"]');
        const secondEntry = timeline.locator('[data-session-id="15999"]');
        const olderEntry = timeline.locator('[data-session-id="15998"]');
        await expect(dates).toHaveCount(17);
        await expect(newest).toContainText(/Nov 9, 2026|2026年11月9日/);
        await expect(newest).toContainText(/2 sessions|2 個 session|2 个会话/);
        await expect(newest).toHaveAttribute("aria-expanded", "true");
        await expect(older).toHaveAttribute("aria-expanded", "false");
        await expect(firstEntry).toBeVisible();
        await expect(secondEntry).toBeVisible();
        await expect(olderEntry).toBeHidden();
        const context = firstEntry.locator(".session-context");
        await context.locator(":scope > summary").click();
        await newest.focus();
        await page.keyboard.press("Enter");
        await expect(newest).toBeFocused();
        await expect(firstEntry).toBeHidden();
        await expect(secondEntry).toBeHidden();
        await older.focus();
        await page.keyboard.press("Space");
        await expect(olderEntry).toBeVisible();
        await expect(newest).toHaveAttribute("aria-expanded", "false");
        await newest.click();
        await expect(context).toHaveAttribute("open", "");
        await expect(firstEntry).toBeVisible();
        await expect(olderEntry).toBeVisible();
        await newest.click();
        await older.click();
        const date = timeline.locator('input[type="date"]');
        await date.fill("2026-11-08");
        await date.press("Enter");
        await expect(timeline.locator("[data-session-id]").first()).toHaveAttribute("data-session-id", "15998");
        await expect(dates.first()).toHaveAttribute("aria-expanded", "true");
        await expect(olderEntry).toBeVisible();
        const accessibility = await new AxeBuilder({ page }).include(".handoff-inspector").analyze();
        expect(accessibility.violations).toEqual([]);
        expect(await page.locator(".handoff-inspector").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        expect(errors).toEqual([]);
        expect(failures).toEqual([]);
        await page.screenshot({ path: `../../artifacts/qa/session-date-groups-2026-11-09/${locale}-${theme}-${width}.png` });
      });
    }
  }
}

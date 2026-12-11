import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import path from "node:path";

const directory = "/Users/demo/Projects/10-07-Library-Launch";
const screenshotsDirectory = path.resolve(
  import.meta.dirname,
  "../../../reports/2026-10-07_Running-Directory-Search/evidence/screenshots",
);
const locales = [
  { locale: "en", running: /^Running/, attention: /^Needs Attention/, overview: "Handoff Overview", search: "Search projects, branches, and summaries", clear: "Clear Filters", path: "Project path" },
  { locale: "zh-Hant", running: /^執行中/, attention: /^待處理/, overview: "接手總覽", search: "搜尋專案、分支與摘要", clear: "清除篩選", path: "專案路徑" },
  { locale: "zh-CN", running: /^运行中/, attention: /^待处理/, overview: "交接总览", search: "搜索项目、分支与摘要", clear: "清除筛选", path: "项目路径" },
] as const;

for (const viewport of [{ width: 944, height: 640 }, { width: 1_280, height: 800 }]) {
  for (const locale of locales) {
    for (const theme of ["light", "dark"] as const) {
      test(`SEARCH010 live directory ${locale.locale} ${theme} ${viewport.width}x${viewport.height}`, async ({ page }) => {
        await page.setViewportSize(viewport);
        await page.emulateMedia({ reducedMotion: "reduce" });
        await page.goto(`/?fixture=running-directory&locale=${locale.locale}&theme=${theme}`);
        const running = page.getByRole("button", { name: locale.running });
        await expect(running).toContainText("2");
        await running.click();
        const rows = page.locator(".handoff-project-row");
        await expect(rows).toHaveCount(2);
        await expect(page.getByTestId("project-card-2001")).toHaveAttribute("data-status", "attention");
        await expect(page.getByTestId("project-card-2003")).toHaveCount(0);
        await expect(page.getByTestId("project-card-2004")).toHaveCount(0);

        await page.keyboard.press("Meta+f");
        const search = page.getByRole("searchbox", { name: locale.search });
        await expect(search).toBeFocused();
        for (const query of ["10-07-Library-Launch", directory, `${directory}/`]) {
          await search.fill(query);
          await expect(rows).toHaveCount(1);
          await expect(rows.first()).toHaveAttribute("data-testid", "project-card-2001");
          await expect(search).toHaveValue(query);
        }
        const row = rows.first();
        await expect(row.locator(".handoff-row-search-match")).toContainText(locale.path);
        await expect(row.locator(".handoff-row-search-snippet mark")).toHaveText(directory);
        await expect(row.locator(".agent-usage-row")).toHaveText("Claude");
        await expect(row).not.toContainText("fixture-historical-codex");

        await page.getByRole("button", { name: "Claude", exact: true }).click();
        await expect(rows).toHaveCount(1);
        await page.getByRole("button", { name: "Codex", exact: true }).click();
        await expect(rows).toHaveCount(0);
        await page.getByRole("button", { name: locale.clear, exact: true }).click();
        await expect(rows).toHaveCount(4);
        await expect(page.getByRole("heading", { level: 1, name: locale.overview, exact: true })).toBeVisible();
        await expect(search).toBeFocused();
        await running.click();
        await expect(rows).toHaveCount(2);
        await search.fill("/Users/demo/Projects/missing-directory/");
        await expect(rows).toHaveCount(0);
        await page.getByRole("button", { name: locale.clear, exact: true }).click();
        await expect(rows).toHaveCount(4);
        await expect(page.getByRole("heading", { level: 1, name: locale.overview, exact: true })).toBeVisible();
        await expect(search).toBeFocused();
        await running.click();
        await expect(rows).toHaveCount(2);
        await page.getByRole("button", { name: locale.attention }).click();
        await expect(rows).toHaveCount(2);
        await expect(page.getByTestId("project-card-2001")).toBeVisible();
        await expect(page.getByTestId("project-card-2005")).toBeVisible();
        await running.click();
        await search.fill(`${directory}/`);

        expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
        const snippetGeometry = await row
          .locator(".handoff-row-search-snippet")
          .evaluate((element) => {
            const style = window.getComputedStyle(element);
            const bounds = element.getBoundingClientRect();
            const rowBounds = element.closest(".handoff-project-row")!.getBoundingClientRect();
            return {
              overflowX: style.overflowX,
              textOverflow: style.textOverflow,
              whiteSpace: style.whiteSpace,
              width: bounds.width,
              height: bounds.height,
              containedByRow:
                bounds.left >= rowBounds.left &&
                bounds.right <= rowBounds.right &&
                bounds.top >= rowBounds.top &&
                bounds.bottom <= rowBounds.bottom,
              containedByViewport:
                bounds.left >= 0 &&
                bounds.right <= document.documentElement.clientWidth &&
                bounds.top >= 0 &&
                bounds.bottom <= document.documentElement.clientHeight,
            };
          });
        expect(snippetGeometry).toMatchObject({
          overflowX: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
          containedByRow: true,
          containedByViewport: true,
        });
        expect(snippetGeometry.width).toBeGreaterThan(0);
        expect(snippetGeometry.height).toBeGreaterThan(0);
        expect(await page.evaluate(() => document.getAnimations().filter((animation) => animation.playState === "running").length)).toBe(0);
        const axe = await new AxeBuilder({ page }).analyze();
        expect(axe.violations.filter((violation) => violation.impact === "critical" || violation.id === "color-contrast")).toEqual([]);
        await page.screenshot({ path: path.join(screenshotsDirectory, `SEARCH010-${locale.locale}-${theme}-${viewport.width}x${viewport.height}.png`), animations: "disabled" });
        await row.locator(".handoff-row-main").click();
        await expect(page.getByRole("dialog")).toBeVisible();
        await expect(page.getByRole("dialog")).toContainText("Launch notes");
      });
    }
  }
}

import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import path from "node:path";

const screenshotsDirectory = path.resolve(
  import.meta.dirname,
  "../../../artifacts/qa/screenshots",
);

const candidates = [
  { locale: "zh-Hant", nav: "用量統計", heading: "用量總覽", range30: "30 天" },
  { locale: "zh-CN", nav: "用量统计", heading: "用量总览", range30: "30 天" },
  { locale: "en", nav: "Usage", heading: "Usage Dashboard", range30: "30 days" },
] as const;

for (const [index, candidate] of candidates.entries()) {
  for (const theme of ["light", "dark"] as const) {
    const width = (index + (theme === "dark" ? 1 : 0)) % 2 === 0 ? 944 : 1_280;
    test(`USAGE-004 ${candidate.locale} ${theme} at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: width === 944 ? 640 : 800 });
      await page.goto(`/?locale=${candidate.locale}&theme=${theme}`);

      const usageDestination = page.getByRole("button", {
        name: candidate.nav,
        exact: true,
      });
      await usageDestination.focus();
      await page.keyboard.press("Enter");
      await expect(page.getByRole("heading", {
        name: candidate.heading,
        level: 1,
      })).toBeVisible();
      await expect(page.locator(".usage-summary-grid > div")).toHaveCount(4);
      const localTools = page.locator(".usage-local-tool-panel");
      const accounts = page.locator(
        ".usage-account-panel:not(.usage-local-tool-panel)",
      );
      await expect(localTools.locator(".usage-account-list > li")).toHaveCount(4);
      await expect(localTools).toContainText("Grok");
      await expect(localTools).toContainText("Meta Muse / Spark");
      await expect(localTools).toContainText("Gemini Antigravity");
      await expect(accounts.locator(".usage-account-list > li")).toHaveCount(4);
      await expect(accounts.locator(".usage-account-list")).toContainText(
        "example.invalid",
      );
      await expect(
        accounts.locator(".usage-account-source-state"),
      ).toBeVisible();
      await expect(page.locator(".usage-account-unattributed")).toBeVisible();
      await expect(page.locator(".usage-chart > li")).toHaveCount(7);
      await expect(page.locator(".usage-model-list > li").first()).toBeVisible();

      const range30 = page.getByRole("button", { name: candidate.range30 });
      await range30.focus();
      await expect(range30).toBeFocused();
      await page.keyboard.press("Space");
      await expect(page.locator(".usage-chart > li")).toHaveCount(30);
      await assertContained(page);
      await assertAccessible(page);

      await page.screenshot({
        path: path.join(
          screenshotsDirectory,
          `USAGE-004-${candidate.locale}-${theme}-${width}x${width === 944 ? 640 : 800}.png`,
        ),
        animations: "disabled",
      });
    });
  }
}

async function assertContained(page: Page) {
  const geometry = await page.evaluate(() => {
    const root = document.documentElement;
    const workspace = document.querySelector<HTMLElement>(".handoff-workspace");
    const dashboard = document.querySelector<HTMLElement>(".usage-dashboard");
    const chart = document.querySelector<HTMLElement>(".usage-chart");
    const accountTables = Array.from(
      document.querySelectorAll<HTMLElement>(".usage-account-table"),
    );
    const unattributed = document.querySelector<HTMLElement>(
      ".usage-account-unattributed",
    );
    return {
      root: root.scrollWidth <= root.clientWidth,
      workspace: Boolean(workspace && workspace.scrollWidth <= workspace.clientWidth),
      dashboard: Boolean(dashboard && dashboard.scrollWidth <= dashboard.clientWidth),
      chart: Boolean(chart && chart.scrollWidth <= chart.clientWidth),
      accounts: accountTables.length === 2 && accountTables.every(
        (table) => table.scrollWidth <= table.clientWidth,
      ),
      unattributed: Boolean(
        unattributed && unattributed.scrollWidth <= unattributed.clientWidth
      ),
    };
  });
  expect(geometry).toEqual({
    root: true,
    workspace: true,
    dashboard: true,
    chart: true,
    accounts: true,
    unattributed: true,
  });
}

async function assertAccessible(page: Page) {
  const results = await new AxeBuilder({ page }).analyze();
  const blockers = results.violations.filter(
    (violation) =>
      violation.impact === "critical" || violation.id === "color-contrast",
  );
  expect(
    blockers,
    blockers.map((violation) => violation.id).join(", "),
  ).toEqual([]);
}

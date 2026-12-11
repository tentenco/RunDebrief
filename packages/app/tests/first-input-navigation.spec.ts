import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

const labels = {
  en: { first: "View first input", latest: "Back to latest inputs" },
  "zh-Hant": { first: "查看最早輸入", latest: "回到最新輸入" },
  "zh-Hans": { first: "查看最早输入", latest: "返回最新输入" },
};

for (const locale of ["en", "zh-Hant", "zh-Hans"] as const) {
  for (const theme of ["light", "dark"]) {
    for (const width of [944, 1280]) {
      test(`direct first input ${locale} ${theme} ${width}`, async ({ page }) => {
        const errors: string[] = [];
        const failures: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        page.on("requestfailed", (request) => failures.push(request.url()));
        await page.setViewportSize({ width, height: 800 });
        await page.goto(`/?fixture=original-inputs&locale=${locale}&theme=${theme}`);
        await page.evaluate(async () => {
          const path = "/src/data/demo-repository.ts";
          const { DemoRepository } = await import(path);
          const original = DemoRepository.prototype.loadSessionTurnLog;
          const calls: Array<string | null> = [];
          (window as unknown as { inputCursorCalls: Array<string | null> }).inputCursorCalls = calls;
          DemoRepository.prototype.loadSessionTurnLog = async function (id: number, limit: number, cursor?: string) {
            calls.push(cursor ?? null);
            return original.call(this, id, limit, cursor);
          };
        });
        await page.getByTestId("project-card-1201").locator(".handoff-row-main").click();
        const log = page.locator(".turn-log-container").first();
        await expect(log.locator(".turn-log-inputs > li")).toHaveCount(20);
        const first = log.getByRole("button", { name: labels[locale].first, exact: true });
        await first.focus();
        await page.keyboard.press("Enter");
        await expect(log.locator(".turn-log-inputs > li")).toHaveCount(1);
        const originalInput = log.locator('.turn-log-inputs > li[value="1"]');
        await expect(originalInput.locator(".turn-log-meta")).toBeFocused();
        await expect(originalInput).toBeInViewport();
        await expect(originalInput.locator("time")).toHaveAttribute("datetime", "2026-11-09T00:01:00.000Z");
        const calls = await page.evaluate(() => (window as unknown as { inputCursorCalls: Array<string | null> }).inputCursorCalls);
        expect(calls).toHaveLength(2);
        expect(calls[1]).toMatch(/:1$/);
        await originalInput.locator("button[data-copy-state]").click();
        const text = await originalInput.locator(".turn-log-prompt").textContent();
        await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(text);
        await expect(log.locator(".turn-response")).toHaveCount(0);
        const accessibility = await new AxeBuilder({ page }).include(".handoff-inspector").analyze();
        expect(accessibility.violations).toEqual([]);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        await page.screenshot({ path: `../../artifacts/qa/claude-input-recovery-2026-11-11/${locale}-${theme}-${width}.png` });
        await log.getByRole("button", { name: labels[locale].latest, exact: true }).click();
        await expect(log.locator(".turn-log-inputs > li")).toHaveCount(20);
        expect(errors).toEqual([]);
        expect(failures).toEqual([]);
      });
    }
  }

  test(`global project selection clears incompatible filters ${locale}`, async ({ page }) => {
    await page.goto(`/?fixture=long-history&locale=${locale}&theme=dark`);
    const search = page.getByRole("searchbox").first();
    await search.fill("cannot-match-this-project");
    await page.getByRole("button", { name: "Claude", exact: true }).click();
    await expect(page.getByTestId("project-card-1600")).toHaveCount(0);
    await page.keyboard.press("Meta+k");
    const command = page.getByRole("dialog").getByRole("combobox");
    await command.fill("long-history-fixture");
    await page.getByRole("option", { name: /long-history-fixture/ }).click();
    await expect(page.getByTestId("project-card-1600")).toBeVisible();
    await expect(search).toHaveValue("");
  });
}

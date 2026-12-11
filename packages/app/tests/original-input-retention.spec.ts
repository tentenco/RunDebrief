import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

test.use({ timezoneId: "Asia/Taipei" });

for (const locale of ["en", "zh-Hant", "zh-Hans"]) {
  test(`child session opens original parent inputs ${locale}`, async ({ page }) => {
    await page.setViewportSize({ width: 944, height: 800 });
    await page.goto(`/?fixture=long-history&locale=${locale}&theme=dark`);
    await page.evaluate(async () => {
      const path = "/src/data/demo-repository.ts";
      const { DemoRepository } = await import(path);
      const originalDetail = DemoRepository.prototype.loadProjectDetail;
      const originalLog = DemoRepository.prototype.loadSessionTurnLog;
      DemoRepository.prototype.loadProjectDetail = async function (id: number) {
        const detail = await originalDetail.call(this, id);
        detail.sessions = detail.sessions.slice(0, 4);
        return detail;
      };
      DemoRepository.prototype.loadSessionTurnLog = async function (id: number, limit: number, cursor?: string) {
        const page = await originalLog.call(this, id, limit, cursor);
        page.inputsOnly = true;
        if (id === 16000) {
          page.turns = [];
          page.totalTurns = 0;
          page.parentSessionId = 15997;
        }
        return page;
      };
    });
    await page.getByTestId("project-card-1600").locator(".handoff-row-main").click();
    const parent = page.locator('[data-session-id="15997"] .session-entry');
    await expect(parent).toBeHidden();
    await page.getByRole("button", { name: /View parent inputs|查看主對話輸入|查看主对话输入/ }).click();
    await expect(parent).toBeVisible();
    await expect(parent).toBeFocused();
    await expect(parent.locator(".turn-log-inputs > li")).toHaveCount(2);
    await expect(parent.locator(".turn-response")).toHaveCount(0);
    const accessibility = await new AxeBuilder({ page }).include(".handoff-inspector").analyze();
    expect(accessibility.violations).toEqual([]);
  });
}

for (const locale of ["en", "zh-Hant", "zh-Hans"]) {
  for (const theme of ["light", "dark"]) {
    for (const width of [944, 1280]) {
      test(`original inputs and timestamps ${locale} ${theme} ${width}`, async ({ page }) => {
        const errors: string[] = [];
        const failures: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        page.on("requestfailed", (request) => failures.push(request.url()));
        await page.setViewportSize({ width, height: 800 });
        await page.goto(`/?fixture=earlier-turns&locale=${locale}&theme=${theme}`);
        await page.evaluate(async () => {
          const path = "/src/data/demo-repository.ts";
          const { DemoRepository } = await import(path);
          const original = DemoRepository.prototype.loadSessionTurnLog;
          DemoRepository.prototype.loadSessionTurnLog = async function (id: number, limit: number, cursor?: string) {
            const page = await original.call(this, id, limit, cursor);
            page.inputsOnly = true;
            page.turns.forEach((turn: { ordinal: number; timestamp: string; promptSource: string; userPrompt: string; assistantResponse: string }) => {
              turn.timestamp = new Date(Date.UTC(2026, 10, 9, 0, turn.ordinal)).toISOString();
              turn.promptSource = turn.ordinal % 2 ? "user" : "unconfirmed";
              turn.userPrompt = `  Original input ${turn.ordinal}\n\n保留原文與空白 🌏\t  `;
              turn.assistantResponse = "AGENT_OUTPUT_MUST_STAY_OUT";
            });
            return page;
          };
        });
        await page.getByTestId("project-card-1201").locator(".handoff-row-main").click();
        const root = page.locator(".turn-log-container").first();
        await expect(root.locator(".turn-log-inputs > li")).toHaveCount(20);
        await expect(root.locator(".turn-response")).toHaveCount(0);
        const newest = root.locator(".turn-log-inputs > li").first();
        await expect(newest.locator("time")).toHaveAttribute("datetime", "2026-11-09T01:27:00.000Z");
        await newest.locator("button[data-copy-state]").click();
        await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("  Original input 87\n\n保留原文與空白 🌏\t  ");
        const earlier = root.locator(".turn-log-earlier-controls > button");
        for (let index = 0; index < 4; index += 1) { await earlier.click(); }
        await expect(root.locator(".turn-log-inputs > li").last()).toHaveAttribute("value", "1");
        await root.locator(".turn-log-toolbar button").click();
        const copied = await page.evaluate(() => navigator.clipboard.readText());
        expect(copied).toContain("2026-11-09T00:01:00.000Z");
        expect(copied).toContain("  Original input 1\n\n保留原文與空白 🌏\t  ");
        expect(copied).not.toContain("AGENT_OUTPUT_MUST_STAY_OUT");
        const ordinals = [...copied.matchAll(/Original input (\d+)/g)].map((match) => Number(match[1]));
        expect(ordinals).toEqual([...ordinals].sort((a, b) => a - b));
        expect(new Set(ordinals).size).toBe(ordinals.length);
        const accessibility = await new AxeBuilder({ page }).include(".handoff-inspector").analyze();
        expect(accessibility.violations).toEqual([]);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        expect(errors).toEqual([]);
        expect(failures).toEqual([]);
        await page.locator(".inspector-scroll").evaluate((el) => { el.scrollTop = 0; });
        await page.screenshot({ path: `../../artifacts/qa/original-input-retention-2026-11-09/${locale}-${theme}-${width}.png` });
      });
    }
  }
}

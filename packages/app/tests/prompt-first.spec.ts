import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

const raw = "  # Find my original input\n\n```ts\nconst example = '<environment_context>';\n```\n\t保留空白與標點 🌏  \n";
for (const locale of ["en", "zh-Hant", "zh-Hans"] as const) {
  for (const theme of ["light", "dark"] as const) {
    for (const width of [944, 1280]) {
      test(`prompt-first exact original input ${locale} ${theme} ${width}`, async ({ page }) => {
        const errors: string[] = [];
        const failures: string[] = [];
        page.on("pageerror", error => errors.push(error.message));
        page.on("requestfailed", request => failures.push(request.url()));
        await page.setViewportSize({ width, height: width === 944 ? 640 : 800 });
        await page.emulateMedia({ reducedMotion: "reduce" });
        await page.goto(`/?fixture=prompt-provenance&locale=${locale}&theme=${theme}`);
        await page.evaluate(async ({ raw }) => {
          const path = "/src/data/demo-repository.ts";
          const { DemoRepository } = await import(path);
          const original = DemoRepository.prototype.loadSessionTurnLog;
          (window as any).promptReads = 0;
          DemoRepository.prototype.loadSessionTurnLog = async function (id: number, limit: number) {
            (window as any).promptReads += 1;
            const page = await original.call(this, id, limit);
            page.turns[3].userPrompt = raw;
            page.turns[3].timestamp = "2026-09-16T07:27:00Z";
            page.turns[3].assistantResponse = "Response for input four. assistant-only-needle";
            return page;
          };
        }, { raw });
        await page.getByTestId("project-card-1201").locator(".handoff-row-main").click();
        const detail = page.getByRole("dialog");
        const log = detail.locator("details.turn-log").first();
        await expect(log).toHaveAttribute("open", "");
        await expect(detail.locator(".inspector-context")).not.toHaveAttribute("open", "");
        const inputs = log.locator(".turn-log-inputs > li");
        expect(await inputs.evaluateAll(items => items.map(item => item.getAttribute("value")))).toEqual(["4", "3", "2"]);
        const prompt = inputs.first().locator(".turn-log-prompt-card");
        await expect(prompt).toBeVisible();
        await expect(prompt.locator("time")).toHaveAttribute("datetime", "2026-09-16T07:27:00Z");
        await expect(prompt.locator("time")).toBeInViewport();
        const copy = prompt.getByRole("button");
        await expect(copy).toBeInViewport();
        expect(await prompt.locator(".turn-log-prompt").textContent()).toBe(raw);
        await expect(prompt.locator(".turn-log-prompt a, .turn-log-prompt pre")).toHaveCount(0);
        await copy.focus();
        await page.keyboard.press("Enter");
        await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(raw);
        await expect(copy).toHaveAttribute("data-copy-state", "copied");
        await expect(copy).toBeFocused();
        const response = inputs.first().locator(".turn-response");
        await expect(response).not.toHaveAttribute("open", "");
        await response.locator(":scope > summary").click();
        await expect(response).toContainText("Response for input four.");
        await response.locator(":scope > summary").click();
        const system = log.locator(".turn-log-system-context");
        await expect(system).not.toHaveAttribute("open", "");
        await expect(system.locator(".turn-log-prompt").first()).not.toBeVisible();
        await log.locator(".turn-log-filter-disclosure > summary").click();
        const filter = log.getByRole("searchbox");
        await expect(filter).toHaveAccessibleName(/Filter loaded inputs|篩選已載入的輸入|筛选已加载的输入/);
        await filter.fill("assistant-only-needle");
        await expect(inputs).toHaveCount(0);
        await expect(log.getByText(/No loaded inputs match|已載入的輸入沒有符合結果|已加载的输入没有匹配结果/)).toBeVisible();
        await filter.fill("保留空白");
        await expect(inputs).toHaveCount(1);
        expect(await inputs.first().locator(".turn-log-prompt").textContent()).toBe(raw);
        await log.locator(".turn-log-filter button").click();
        await expect(filter).toHaveValue("");
        await expect(filter).toBeFocused();
        await expect(inputs).toHaveCount(3);
        expect(await page.evaluate(() => (window as any).promptReads)).toBe(1);
        await system.locator(":scope > summary").click();
        await system.locator(".turn-log-system-prompt > summary").first().click();
        await expect(system.locator(".turn-log-prompt").first()).toBeVisible();
        await system.locator(":scope > summary").click();
        await filter.fill("Find my original input");
        const accessibility = await new AxeBuilder({ page }).include(".handoff-inspector").analyze();
        expect(accessibility.violations).toEqual([]);
        expect(await detail.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        await filter.fill("");
        await log.locator(".turn-log-filter-disclosure > summary").click();
        await detail.locator(".inspector-scroll").evaluate(el => { el.scrollTop = 0; });
        await page.screenshot({ path: `../../artifacts/qa/prompt-first-2026-09-16/${locale}-${theme}-${width}.png` });
        expect(errors).toEqual([]);
        expect(failures).toEqual([]);
      });
    }
  }
}

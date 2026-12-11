import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

for (const candidate of [
  { locale: "en", refresh: "Refresh conversation", width: 1280 },
  { locale: "zh-Hant", refresh: "重新載入對話", width: 944 },
  { locale: "zh-Hans", refresh: "重新加载对话", width: 944 },
]) {
  test(`DATA010 keyboard refresh retains disclosure and readable content ${candidate.locale}`, async ({ page }) => {
    await page.setViewportSize({ width: candidate.width, height: candidate.width === 944 ? 640 : 800 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(`/?fixture=prompt-source&locale=${candidate.locale}&theme=${candidate.width === 944 ? "dark" : "light"}`);
    // Test-only replacement of the demo method: real React/hook behavior, no
    // native source writes or production fault switch.
    await page.evaluate(async () => {
      const source = "/src/data/demo-repository.ts";
      const { DemoRepository } = await import(source);
      const original = DemoRepository.prototype.loadSessionTurnLog;
      let attempts = 0;
      DemoRepository.prototype.loadSessionTurnLog = async function (sessionId: number, limit: number) {
        attempts += 1;
        const page = await original.call(this, sessionId, limit);
        if (attempts === 2) await new Promise<void>((resolve) => window.addEventListener("data010-release", () => resolve(), { once: true }));
        if (attempts === 3) throw new Error("PRIVATE_TRANSCRIPT_PATH PROVIDER_SQL REQUEST_ID");
        if (attempts >= 2) {
          page.turns.push({ ordinal: 3, timestamp: null, promptSource: "user", userPrompt: "DATA010 new source message", assistantResponse: "DATA010 updated response" });
          page.totalTurns += 1;
        }
        return page;
      };
    });
    await page.getByTestId("project-card-1201").locator(".handoff-row-main").click();
    const container = page.locator(".turn-log-container").first();
    const disclosure = container.locator("details.turn-log");
    await expect(disclosure).toHaveAttribute("open", "");
    const response = disclosure.locator("li[value='2'] details.turn-response");
    await response.locator(":scope > summary").click();
    const system = disclosure.locator("details.turn-log-system-prompt");
    await expect(system).not.toHaveAttribute("open", "");
    const refresh = container.getByRole("button", { name: candidate.refresh, exact: true });
    await refresh.focus();
    await page.keyboard.press("Enter");
    await expect(container.locator(".turn-log-refresh-controls button")).toHaveAttribute("aria-busy", "true");
    await expect(disclosure).toHaveAttribute("open", "");
    await expect(response).toHaveAttribute("open", "");
    await expect(disclosure).toContainText("Validate");
    await page.evaluate(() => window.dispatchEvent(new Event("data010-release")));
    await expect(disclosure).toContainText("DATA010 new source message");
    await expect(refresh).toBeFocused();
    await expect(response).toHaveAttribute("open", "");
    await expect(system).not.toHaveAttribute("open", "");
    await page.keyboard.press("Enter");
    await expect(container.getByRole("alert")).toBeVisible();
    await expect(container).not.toContainText(/PRIVATE_TRANSCRIPT_PATH|PROVIDER_SQL|REQUEST_ID/);
    await expect(disclosure).toContainText("DATA010 new source message");
    await expect(refresh).toBeFocused();
    await expect(disclosure).toHaveAttribute("open", "");
    await expect(response).toHaveAttribute("open", "");
    await page.keyboard.press("Enter");
    await expect(container.getByRole("alert")).toHaveCount(0);
    await expect(refresh).toBeFocused();
    await expect(system).not.toHaveAttribute("open", "");
    const accessibility = await new AxeBuilder({ page }).include(".turn-log-container").analyze();
    expect(accessibility.violations).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: `../../artifacts/qa/DATA010-${candidate.locale}-${candidate.width}.png` });
  });
}

import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

for (const candidate of [
  { locale: "en", label: "Prompt · unconfirmed source", width: 1280 },
  { locale: "zh-Hant", label: "Prompt · 來源未確認", width: 944 },
  { locale: "zh-Hans", label: "提示词 · 来源未确认", width: 944 },
]) {
  test(`DATA011 mixed provenance stays readable and copies original order ${candidate.locale}`, async ({ page }) => {
    await page.setViewportSize({ width: candidate.width, height: 800 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(`/?fixture=prompt-provenance&locale=${candidate.locale}&theme=${candidate.width === 944 ? "dark" : "light"}`);
    await page.getByTestId("project-card-1201").locator(".handoff-row-main").click();
    const container = page.locator(".turn-log-container").first();
    const log = container.locator("details.turn-log");
    await expect(log).toHaveAttribute("open", "");
    const unknown = log.locator('[data-prompt-source="unconfirmed"]');
    await expect(unknown).toHaveCount(2);
    await expect(unknown.last()).toBeVisible();
    await expect(unknown.last()).toContainText(candidate.label);
    await expect(unknown.last()).toContainText("Why does the conversation stop refreshing?");
    expect(await log.locator(".turn-log-list > li").evaluateAll(items => items.map(item => item.getAttribute("value")))).toEqual(["4", "3", "2", "1", "5"]);
    for (const system of await log.locator('[data-prompt-source="system"]').all()) {
      await expect(system).not.toHaveAttribute("open", "");
    }
    const colors = await log.evaluate(el => {
      const read = (source: string) => getComputedStyle(el.querySelector(`[data-prompt-source="${source}"]`)!).backgroundColor;
      return { user: read("user"), unknown: read("unconfirmed") };
    });
    expect(colors.unknown).not.toEqual(colors.user);
    await unknown.last().getByRole("button").click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("Why does the conversation stop refreshing?\nPlease keep the current answer visible.");
    await container.locator(".turn-log-toolbar button").click();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied.indexOf("# AGENTS.md instructions")).toBeLessThan(copied.indexOf("Why does"));
    expect(copied.indexOf("Why does")).toBeLessThan(copied.indexOf("Keep the confirmed request"));
    expect(copied).toContain(candidate.label);
    expect(copied).toContain("Explain this quoted example:");
    const accessibility = await new AxeBuilder({ page }).include(".turn-log-container").analyze();
    expect(accessibility.violations).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: `../../artifacts/qa/DATA011-${candidate.locale}-${candidate.width}.png` });
  });
}

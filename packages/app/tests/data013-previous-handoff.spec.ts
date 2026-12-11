import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

for (const candidate of [
  { locale: "en", heading: "Previous available handoff", pending: "waiting for the background service", evidence: "View evidence from the previous handoff", prior: "Blocker recorded in the previous handoff", width: 1280 },
  { locale: "zh-Hant", heading: "上一份可用交接摘要", pending: "等待背景服務", evidence: "檢視上一份摘要的其他紀錄", prior: "上一份摘要記錄的阻塞", width: 944 },
  { locale: "zh-Hans", heading: "上一份可用交接摘要", pending: "等待后台服务", evidence: "查看上一份摘要的其他记录", prior: "上一份摘要记录的阻塞", width: 944 },
]) {
  test(`DATA013 pending latest preserves explicitly previous handoff ${candidate.locale}`, async ({ page }) => {
    await page.setViewportSize({ width: candidate.width, height: candidate.width === 944 ? 640 : 800 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(`/?fixture=previous-handoff&locale=${candidate.locale}&theme=${candidate.width === 944 ? "dark" : "light"}`);
    await page.getByTestId("project-card-1310").locator(".handoff-row-main").click();
    await page.locator(".inspector-context > summary").click();
    const prior = page.locator(".previous-handoff");
    await expect(prior.getByRole("heading", { name: candidate.heading, exact: true })).toBeVisible();
    await expect(page.locator(".inspector-summary")).toContainText(candidate.pending);
    await expect(prior).toContainText("The previous checkpoint restored conversation refresh");
    await expect(prior).toContainText("Review the retained conversation");
    await expect(prior.locator("time")).toHaveAttribute("datetime", /T/);
    await expect(prior.locator(".previous-handoff-source")).toContainText("Claude");
    await expect(prior.locator(".previous-handoff-source")).toContainText("handoff/previous-checkpoint");
    await expect(page.locator(".inspector-live-strip")).toContainText("Codex");
    await expect(page.locator(".inspector-live-strip")).toContainText("handoff/new-work");
    await expect(page.locator(".inspector-blocker")).toHaveCount(0);
    const copy = prior.getByRole("button");
    await copy.click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain("branch handoff/previous-checkpoint");
    const exactCopy = await page.evaluate(() => navigator.clipboard.readText());
    expect(exactCopy).toContain("claude-code");
    expect(exactCopy).not.toContain("handoff/new-work");
    const footerCopy = page.locator(".inspector-actions .inspector-recap");
    await expect(footerCopy).toHaveAttribute("aria-describedby", "previous-handoff-copy-cue");
    await footerCopy.click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(exactCopy);
    await prior.getByText(candidate.evidence, { exact: true }).click();
    await expect(prior.getByRole("heading", { name: candidate.prior, exact: true })).toBeVisible();
    await expect(prior).toContainText("Previous session was waiting for fixture feedback.");
    await expect(prior.getByRole("alert")).toHaveCount(0);
    await prior.getByText(candidate.evidence, { exact: true }).click();
    const accessibility = await new AxeBuilder({ page }).include(".previous-handoff").analyze();
    expect(accessibility.violations).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await prior.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `../../artifacts/qa/DATA013-${candidate.locale}-${candidate.width}.png` });
  });
}

import { expect, test } from "@playwright/test";
for (const candidate of [
  { locale: "en", title: "Session history", older: "Older sessions", latest: "Back to latest sessions", range: "21–40 of 105 sessions", width: 1280 },
  { locale: "zh-Hant", title: "工作紀錄", older: "較早紀錄", latest: "回到最新紀錄", range: "第 21–40 筆，共 105 筆", width: 944 },
  { locale: "zh-Hans", title: "工作记录", older: "较早记录", latest: "返回最新记录", range: "第 21–40 条，共 105 条", width: 944 },
]) {
  test(`UX016 bounded metadata history ${candidate.locale}`, async ({ page }) => {
    await page.setViewportSize({ width: candidate.width, height: 800 });
    await page.goto(`/?fixture=long-history&locale=${candidate.locale}&theme=light`);
    await page.getByTestId("project-card-1600").locator(".handoff-row-main").click();
    const timeline = page.locator(".inspector-timeline");
    await expect(timeline.getByRole("heading", { name: candidate.title, exact: true })).toBeVisible();
    await expect(timeline.locator(".session-entry")).toHaveCount(20);
    const older = timeline.getByRole("button", { name: candidate.older, exact: true });
    await older.focus();
    await page.keyboard.press("Enter");
    await expect(timeline.locator(".session-history-range")).toHaveText(candidate.range);
    await expect(timeline.locator(".session-history-range")).toBeFocused();
    expect(await timeline.locator(".session-history-range").evaluate(el => getComputedStyle(el).outlineStyle)).toBe("solid");
    await expect(timeline.locator("[data-session-id]").first()).toHaveAttribute("data-session-id", "15980");
    await expect(timeline.locator(".session-entry")).toHaveCount(20);
    await timeline.locator(".session-entry").first().locator(".session-context > summary").click();
    await timeline.locator(".session-entry").first().locator("button[data-copy-state]").click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain("branch history/checkpoint-21");
    const workspaceScroll = await page.locator(".handoff-workspace").evaluate(el => el.scrollTop);
    await timeline.locator(".session-date-toggle").last().click();
    await timeline.locator(".session-entry").last().scrollIntoViewIfNeeded();
    await expect(timeline.getByRole("button", { name: candidate.latest, exact: true })).toBeVisible();
    await timeline.getByRole("button", { name: candidate.latest, exact: true }).focus();
    await page.keyboard.press("Enter");
    await expect(timeline.locator(".session-entry").first()).toBeInViewport();
    expect(await page.locator(".handoff-workspace").evaluate(el => el.scrollTop)).toBe(workspaceScroll);
    await older.click();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: `../../artifacts/qa/UX016-${candidate.locale}-${candidate.width}.png` });
    await timeline.getByRole("button", { name: candidate.latest, exact: true }).focus();
    await page.keyboard.press("Enter");
    await expect(timeline.locator("[data-session-id]").first()).toHaveAttribute("data-session-id", "16000");
    await expect(timeline.locator(".session-entry")).toHaveCount(20);
  });
}

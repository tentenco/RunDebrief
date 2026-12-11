import { expect, test } from "@playwright/test";
test.use({ timezoneId: "Asia/Taipei" });
for (const candidate of [
  { locale: "en", group: "Session history tools", all: "All tools", date: "Go to date", range: "1–20 of 52 sessions; 105 in this project", nearest: "nearest older session", width: 1280 },
  { locale: "zh-Hant", group: "工作紀錄工具", all: "所有工具", date: "前往日期", range: "第 1–20 筆，共 52 筆；專案共 105 筆", nearest: "最近的較早紀錄", width: 944 },
  { locale: "zh-Hans", group: "工作记录工具", all: "所有工具", date: "前往日期", range: "第 1–20 条，共 52 条；项目共 105 条", nearest: "最近的较早记录", width: 944 },
]) {
  test(`UX018 history-only tool filtering ${candidate.locale}`, async ({ page }) => {
    await page.setViewportSize({ width: candidate.width, height: 800 });
    await page.goto(`/?fixture=long-history&locale=${candidate.locale}&theme=light`);
    await page.getByTestId("project-card-1600").locator(".handoff-row-main").click();
    const timeline = page.locator(".inspector-timeline");
    const filter = timeline.getByRole("group", { name: candidate.group });
    const claude = filter.getByRole("button", { name: "Claude", exact: true });
    await claude.focus();
    await page.keyboard.press("Enter");
    await expect(claude).toBeFocused();
    await expect(claude).toHaveAttribute("aria-pressed", "true");
    await expect(timeline.locator(".session-history-range")).toHaveText(candidate.range);
    await expect(timeline.locator(".session-entry")).toHaveCount(20);
    await expect(timeline.locator("[data-session-id]").first()).toHaveAttribute("data-session-id", "15999");
    const ids = await timeline.locator("[data-session-id]").evaluateAll(els => els.map(el => Number(el.getAttribute("data-session-id"))));
    expect(ids.every(id => id % 2 === 1)).toBe(true);
    await expect(page.locator(".inspector-live-strip")).toContainText("Codex");
    await expect(page.getByTestId("project-card-1600")).toContainText("Checkpoint 1:");
    const date = timeline.getByLabel(candidate.date, { exact: true });
    await date.fill("2026-08-14");
    await date.press("Enter");
    await expect(timeline.locator("[data-session-id]").first()).toHaveAttribute("data-session-id", "15977");
    await expect(timeline.locator(".session-history-date-result")).toContainText(candidate.nearest);
    await timeline.locator(".session-entry").first().locator(".session-context > summary").click();
    await timeline.locator(".session-entry").first().locator("button[data-copy-state]").click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain("branch history/checkpoint-24");
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain("claude-code");
    await page.screenshot({ path: `../../artifacts/qa/UX018-${candidate.locale}-${candidate.width}.png` });
    await filter.getByRole("button", { name: "Codex", exact: true }).click();
    await expect(date).toHaveValue("");
    await expect(timeline.locator(".session-history-date-result")).toHaveCount(0);
    await expect(timeline.locator("[data-session-id]").first()).toHaveAttribute("data-session-id", "16000");
    await filter.getByRole("button", { name: candidate.all, exact: true }).click();
    await expect(timeline.locator(".session-entry")).toHaveCount(20);
    await expect(filter.getByRole("button", { name: candidate.all, exact: true })).toHaveAttribute("aria-pressed", "true");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
}

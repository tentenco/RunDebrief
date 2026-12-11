import { expect, test } from "@playwright/test";
test.use({ timezoneId: "Asia/Taipei" });
for (const candidate of [
  { locale: "en", label: "Go to date", older: "Older sessions", newer: "Newer sessions", missing: "No sessions on or before", nearest: "nearest older session", width: 1280 },
  { locale: "zh-Hant", label: "前往日期", older: "較早紀錄", newer: "較新紀錄", missing: "此日期及之前沒有", nearest: "最近的較早紀錄", width: 944 },
  { locale: "zh-Hans", label: "前往日期", older: "较早记录", newer: "较新记录", missing: "此日期及之前没有", nearest: "最近的较早记录", width: 944 },
]) {
  test(`UX017 explicit calendar navigation ${candidate.locale}`, async ({ page }) => {
    await page.setViewportSize({ width: candidate.width, height: 800 });
    await page.goto(`/?fixture=long-history&locale=${candidate.locale}&theme=light`);
    await page.getByTestId("project-card-1600").locator(".handoff-row-main").click();
    const timeline = page.locator(".inspector-timeline");
    const date = timeline.getByLabel(candidate.label, { exact: true });
    const first = timeline.locator("[data-session-id]").first();
    await date.fill("2026-08-13");
    await expect(first).toHaveAttribute("data-session-id", "16000");
    await date.press("Enter");
    await expect(first).toHaveAttribute("data-session-id", "15977");
    await expect(timeline.locator(".session-entry")).toHaveCount(20);
    await expect(timeline.locator(".session-history-range")).toBeFocused();
    await timeline.locator(".session-entry").first().locator(".session-context > summary").click();
    await timeline.locator(".session-entry").first().locator("button[data-copy-state]").click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain("branch history/checkpoint-24");
    await timeline.getByRole("button", { name: candidate.newer, exact: true }).click();
    await expect(first).toHaveAttribute("data-session-id", "15997");
    await timeline.getByRole("button", { name: candidate.newer, exact: true }).click();
    await expect(timeline.locator(".session-entry")).toHaveCount(3);
    await timeline.getByRole("button", { name: candidate.older, exact: true }).click();
    await expect(first).toHaveAttribute("data-session-id", "15997");
    await date.fill("2026-07-27");
    await date.press("Enter");
    await expect(first).toHaveAttribute("data-session-id", "15960");
    await expect(timeline.locator(".session-history-date-result")).toContainText(candidate.nearest);
    await page.screenshot({ path: `../../artifacts/qa/UX017-${candidate.locale}-${candidate.width}.png` });
    await date.fill("2020-01-01");
    await date.press("Enter");
    await expect(first).toHaveAttribute("data-session-id", "15960");
    await expect(timeline.locator(".session-history-date-result")).toContainText(candidate.missing);
    await date.fill("");
    await date.press("Enter");
    await expect(date).toHaveAttribute("aria-invalid", "true");
    await expect(first).toHaveAttribute("data-session-id", "15960");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
}

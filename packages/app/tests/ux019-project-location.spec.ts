import { expect, test } from "@playwright/test";
const rawPath = "/Users/demo/客戶 專案/研究與開發/Long folder with spaces/$(echo inert);[draft] 'quotes' & more/保留完整資料夾位置/";
for (const candidate of [
  { locale: "en", disclosure: "Show full project location", copy: "Copy project location", retry: "Retry copying project location", close: "Close details" },
  { locale: "zh-Hant", disclosure: "顯示完整專案位置", copy: "複製專案位置", retry: "重新複製專案位置", close: "關閉詳情" },
  { locale: "zh-Hans", disclosure: "显示完整项目位置", copy: "复制项目位置", retry: "重新复制项目位置", close: "关闭详情" },
]) {
  test(`UX019 exact location copy and readable header ${candidate.locale}`, async ({ page }) => {
    await page.setViewportSize({ width: 944, height: 640 });
    await page.addInitScript(() => {
      const writeText = navigator.clipboard.writeText.bind(navigator.clipboard);
      let calls = 0;
      navigator.clipboard.writeText = async value => {
        if (++calls === 1) throw new Error("PRIVATE_CLIPBOARD_PATH_SENTINEL");
        await writeText(value);
      };
    });
    await page.goto(`/?fixture=project-location&locale=${candidate.locale}&theme=light`);
    await page.getByTestId("project-card-1910").locator(".handoff-row-main").click();
    const location = page.locator(".inspector-location");
    const disclosure = page.getByLabel(candidate.disclosure, { exact: true });
    await disclosure.focus();
    await page.keyboard.press("Enter");
    await expect(location.locator("details")).toHaveAttribute("open", "");
    expect(await location.locator("p").textContent()).toBe(rawPath);
    const copy = location.getByRole("button");
    await expect(copy).toHaveAccessibleName(candidate.copy);
    await copy.focus();
    await page.keyboard.press("Enter");
    await expect(copy).toHaveAttribute("data-copy-state", "failed");
    await expect(copy).toBeFocused();
    await expect(page.locator("body")).not.toContainText("PRIVATE_CLIPBOARD_PATH_SENTINEL");
    await page.keyboard.press("Enter");
    await expect(copy).toHaveAttribute("data-copy-state", "copied");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(rawPath);
    await expect(page.getByRole("button", { name: candidate.close, exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    const header = await page.locator(".inspector-identity").boundingBox();
    expect(header!.height).toBeLessThan(320);
    await page.screenshot({ path: `../../artifacts/qa/UX019-${candidate.locale}-944.png` });
    await page.getByRole("button", { name: candidate.close, exact: true }).focus();
    await page.keyboard.press("Enter");
    await expect(page.locator(".handoff-inspector")).toHaveCount(0);
  });
}

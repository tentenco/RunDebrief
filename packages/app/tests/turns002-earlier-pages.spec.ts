import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

for (const candidate of [
  { locale: "en", earlier: "Load earlier turns", retry: "Retry earlier turns", latest: "Back to latest", width: 1280, height: 800 },
  { locale: "zh-Hant", earlier: "載入較早對話", retry: "重試載入較早對話", latest: "回到最新對話", width: 944, height: 640 },
  { locale: "zh-Hans", earlier: "加载更早对话", retry: "重试加载更早对话", latest: "返回最新对话", width: 944, height: 640 },
]) {
  test(`TURNS002 earlier pages retain anchor, retry and bounded source order ${candidate.locale}`, async ({ page }) => {
    await page.setViewportSize({ width: candidate.width, height: candidate.height });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(`/?fixture=earlier-turns&locale=${candidate.locale}&theme=${candidate.locale === "en" ? "light" : "dark"}`);
    await page.evaluate(async () => {
      const path = "/src/data/demo-repository.ts";
      const { DemoRepository } = await import(path);
      const original = DemoRepository.prototype.loadSessionTurnLog;
      let attempts = 0;
      (window as any).earlierCursors = [];
      DemoRepository.prototype.loadSessionTurnLog = async function (id: number, limit: number, cursor?: string) {
        if (cursor) {
          attempts += 1;
          (window as any).earlierCursors.push(cursor);
          if (attempts === 1) await new Promise<void>(resolve => window.addEventListener("turns002-release", () => resolve(), { once: true }));
          if (attempts === 2) throw new Error("PRIVATE_PROVIDER_PATH_SQL_PAYLOAD");
        }
        return original.call(this, id, limit, cursor);
      };
    });
    await page.getByTestId("project-card-1201").locator(".handoff-row-main").click();
    const root = page.locator(".turn-log-container").first();
    const log = root.locator("details.turn-log");
    await expect(log).toHaveAttribute("open", "");
    const items = log.locator(".turn-log-list > li");
    await expect(items).toHaveCount(20);
    const earlier = root.getByRole("button", { name: candidate.earlier, exact: true });
    await earlier.scrollIntoViewIfNeeded();
    await earlier.focus();
    const anchor = await items.evaluateAll(nodes => {
      let scroll = nodes[0]!.parentElement?.parentElement as HTMLElement | null;
      while (scroll && !/(auto|scroll)/.test(getComputedStyle(scroll).overflowY)) scroll = scroll.parentElement;
      const view = (scroll ?? document.documentElement).getBoundingClientRect();
      const node = nodes.find(node => { const r = node.getBoundingClientRect(); return r.bottom > view.top && r.top < view.bottom; }) ?? nodes[0]!;
      return { key: (node as HTMLElement).dataset.turnKey!, top: node.getBoundingClientRect().top };
    });
    await page.keyboard.press("Enter");
    const pendingButton = root.locator(".turn-log-earlier-controls button");
    await expect(pendingButton).toHaveAttribute("aria-busy", "true");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Space");
    await expect.poll(() => page.evaluate(() => (window as any).earlierCursors.length)).toBe(1);
    await expect(items).toHaveCount(20);
    await page.evaluate(() => window.dispatchEvent(new Event("turns002-release")));
    await expect(items).toHaveCount(40);
    await expect(earlier).toBeFocused();
    const after = await log.locator(`[data-turn-key="${anchor.key}"]`).evaluate(node => node.getBoundingClientRect().top);
    expect(Math.abs(after - anchor.top)).toBeLessThanOrEqual(2);
    await expect(earlier).toBeInViewport();
    await page.keyboard.press("Space");
    const retry = root.getByRole("button", { name: candidate.retry, exact: true });
    await expect(retry).toBeFocused();
    await expect(root.getByRole("alert")).toBeVisible();
    await expect(root).not.toContainText("PRIVATE_PROVIDER");
    await expect(items).toHaveCount(40);
    await page.keyboard.press("Enter");
    await expect(items).toHaveCount(60);
    const cursors = await page.evaluate(() => (window as any).earlierCursors as string[]);
    expect(cursors[1]).toBe(cursors[2]);
    await earlier.click();
    await expect(items).toHaveCount(60);
    await expect(log.locator(":scope > summary")).toContainText(/8[–-]67/);
    await earlier.click();
    await expect(items).toHaveCount(47);
    await expect(root.getByRole("button", { name: candidate.earlier, exact: true })).toHaveCount(0);
    expect(await page.evaluate(() => document.activeElement?.classList.contains("turn-log-meta") || document.activeElement?.classList.contains("turn-log-summary"))).toBe(true);
    await expect(log.locator(":scope > summary")).toContainText(/1[–-]47/);
    await expect(root.locator(".turn-log-toolbar button")).toHaveAccessibleName(/1[–-]47/);
    await expect(root.locator(".turn-log-toolbar button")).not.toHaveAccessibleName(/latest|最新/);
    await root.locator(".turn-log-toolbar button").click();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied).toMatch(/1[–-]47/);
    const ordinals = [...copied.matchAll(/Original turn (\d+)/g)].map(match => Number(match[1]));
    expect(ordinals).toEqual([...ordinals].sort((a, b) => a - b));
    expect(new Set(ordinals).size).toBe(ordinals.length);
    expect(copied).not.toContain("Original turn 68");
    const accessibility = await new AxeBuilder({ page }).include(".turn-log-container").analyze();
    expect(accessibility.violations).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await root.getByRole("button", { name: candidate.latest, exact: true }).click();
    await expect(items).toHaveCount(20);
    await expect(log.locator(":scope > summary")).toContainText(/68[–-]87/);
    await expect(root.locator(".turn-log-toolbar button")).toHaveAttribute("data-copy-state", "idle");
    await page.evaluate(async () => {
      const repositoryPath = "/src/data/demo-repository.ts";
      const errorPath = "/src/lib/turn-log-pages.ts";
      const { DemoRepository } = await import(repositoryPath);
      const { TurnLogPageError } = await import(errorPath);
      const original = DemoRepository.prototype.loadSessionTurnLog;
      DemoRepository.prototype.loadSessionTurnLog = async function (id: number, limit: number, cursor?: string) {
        if (cursor) throw new TurnLogPageError("stale");
        return original.call(this, id, limit, cursor);
      };
    });
    await earlier.click();
    await expect(items).toHaveCount(20);
    await expect(root.getByRole("alert")).toBeVisible();
    await expect(earlier).toHaveCount(0);
    await expect(root.getByRole("button", { name: candidate.latest, exact: true })).toBeFocused();
    await root.getByRole("button", { name: candidate.latest, exact: true }).click();
    await expect(earlier).toBeVisible();
    await earlier.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `../../artifacts/qa/TURNS002-${candidate.locale}-${candidate.width}.png` });
  });
}

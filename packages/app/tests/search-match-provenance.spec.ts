import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

const locales = [
  {
    locale: "zh-Hant",
    searchName: "搜尋專案、分支與摘要",
    fieldLabel: "目前進度",
  },
  {
    locale: "zh-CN",
    searchName: "搜索项目、分支与摘要",
    fieldLabel: "目前进度",
  },
  {
    locale: "en",
    searchName: "Search projects, branches, and summaries",
    fieldLabel: "Current state",
  },
] as const;

for (const width of [944, 1_280] as const) {
  for (const candidate of locales) {
    test(`SEARCH-002 provenance ${candidate.locale} at ${width}px`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: width === 944 ? 640 : 800 });
      await page.goto(
        `/?fixture=d013&locale=${candidate.locale}&theme=light`,
      );

      await page.keyboard.press("Meta+f");
      const search = page.getByRole("searchbox", {
        name: candidate.searchName,
      });
      await expect(search).toBeFocused();
      await search.fill("provider-native");

      const rows = page.locator(".handoff-project-row");
      await expect(rows).toHaveCount(6);
      const firstRow = rows.first();
      const provenance = firstRow.locator(".handoff-row-search-match");
      await expect(provenance).toContainText(candidate.fieldLabel);
      await expect(provenance.locator("mark")).toHaveText("provider-native");
      await expect(firstRow.locator(".handoff-row-meta code")).toHaveCount(0);
      await expect(provenance.locator("a, button, input, [tabindex]"))
        .toHaveCount(0);
      const provenanceId = await provenance.getAttribute("id");
      expect(provenanceId).not.toBeNull();
      await expect(firstRow.locator(".handoff-row-main")).toHaveAttribute(
        "aria-describedby",
        provenanceId!,
      );
      expect(
        await provenance.locator(".handoff-row-search-snippet").evaluate(
          (element) => Array.from(element.textContent ?? "").length,
        ),
      ).toBeLessThanOrEqual(96);

      await assertRowContainment(page);
      await assertNoHorizontalOverflow(page);

      const rowButton = firstRow.locator(".handoff-row-main");
      await rowButton.focus();
      await page.keyboard.press("Space");
      await expect(page.getByRole("dialog")).toBeVisible();
      await expect(provenance).toBeVisible();
      await assertRowContainment(page);
      await assertNoHorizontalOverflow(page);

      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(rowButton).toBeFocused();
      await assertAccessible(page);

      await search.fill("");
      await expect(firstRow.locator(".handoff-row-search-match")).toHaveCount(0);
      await expect(firstRow.locator(".handoff-row-meta code")).toBeVisible();
    });
  }
}

async function assertRowContainment(page: Page) {
  const geometry = await page
    .locator(".handoff-project-row")
    .evaluateAll((rows) =>
      rows.map((row) => {
        const main = row.querySelector<HTMLElement>(".handoff-row-main");
        const action = row.querySelector<HTMLElement>(".handoff-row-action");
        const provenance = row.querySelector<HTMLElement>(
          ".handoff-row-search-match",
        );
        const mainBox = main?.getBoundingClientRect();
        const actionBox = action?.getBoundingClientRect();
        return {
          noActionOverlap:
            Boolean(mainBox) &&
            Boolean(actionBox) &&
            mainBox!.right <= actionBox!.left,
          provenanceContained:
            !provenance || provenance.scrollWidth <= provenance.clientWidth,
        };
      }),
    );
  expect(geometry.every((row) => row.noActionOverlap)).toBe(true);
  expect(geometry.every((row) => row.provenanceContained)).toBe(true);
}

async function assertNoHorizontalOverflow(page: Page) {
  expect(
    await page.evaluate(
      () =>
        document.documentElement.scrollWidth <=
        document.documentElement.clientWidth,
    ),
  ).toBe(true);
}

async function assertAccessible(page: Page) {
  const results = await new AxeBuilder({ page }).analyze();
  const blockers = results.violations.filter(
    (violation) =>
      violation.impact === "critical" || violation.id === "color-contrast",
  );
  expect(
    blockers,
    blockers.map((violation) => violation.id).join(", "),
  ).toEqual([]);
}

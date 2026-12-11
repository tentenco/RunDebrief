import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

const localeCases = [
  {
    locale: "en",
    theme: "light",
    viewport: { width: 1_280, height: 800 },
    openCommand: "Open Quick Switcher",
    command: "Quick Switcher",
    commandSearch: "Search pages or projects",
    sources: "Data Sources",
    search: "Search projects, branches, and summaries",
    countOne: "Current filters show 1 project",
    countZero: "Current filters show 0 projects",
    clear: "Clear Filters",
    overview: "Handoff Overview",
    closeDetail: "Close details",
  },
  {
    locale: "zh-Hant",
    theme: "dark",
    viewport: { width: 944, height: 640 },
    openCommand: "開啟快速前往",
    command: "快速前往",
    commandSearch: "搜尋頁面或專案",
    sources: "資料來源",
    search: "搜尋專案、分支與摘要",
    countOne: "目前篩選顯示 1 個專案",
    countZero: "目前篩選顯示 0 個專案",
    clear: "清除篩選",
    overview: "接手總覽",
    closeDetail: "關閉詳情",
  },
  {
    locale: "zh-CN",
    theme: "light",
    viewport: { width: 1_280, height: 800 },
    openCommand: "打开快速前往",
    command: "快速前往",
    commandSearch: "搜索页面或项目",
    sources: "数据源",
    search: "搜索项目、分支与摘要",
    countOne: "当前筛选显示 1 个项目",
    countZero: "当前筛选显示 0 个项目",
    clear: "清除筛选",
    overview: "交接总览",
    closeDetail: "关闭详情",
  },
] as const;

test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

for (const candidate of localeCases) {
  test(`A11Y-001 page focus and private live count ${candidate.locale} ${candidate.theme} ${candidate.viewport.width}x${candidate.viewport.height}`, async ({
    page,
  }) => {
    await page.setViewportSize(candidate.viewport);
    await page.goto(
      `/?locale=${candidate.locale}&theme=${candidate.theme}`,
    );

    const commandTrigger = page.getByRole("button", {
      name: candidate.openCommand,
    });
    await commandTrigger.click();
    const commandSearch = page.getByRole("combobox", {
      name: candidate.commandSearch,
    });
    await commandSearch.fill(candidate.sources);
    await commandSearch.press("Enter");
    const destinationHeading = page.getByRole("heading", {
      name: candidate.sources,
      level: 1,
    });
    await expect(destinationHeading).toBeFocused();

    await commandTrigger.click();
    const clickSearch = page.getByRole("combobox", {
      name: candidate.commandSearch,
    });
    await clickSearch.fill(candidate.overview);
    await page.getByRole("option", { name: new RegExp(candidate.overview) }).click();
    await expect(
      page.getByRole("heading", {
        name: candidate.overview,
        level: 1,
      }),
    ).toBeFocused();

    await commandTrigger.click();
    const palette = page.getByRole("dialog", { name: candidate.command });
    await expect(palette).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(commandTrigger).toBeFocused();

    await page.keyboard.press("Meta+k");
    await expect(palette).toBeVisible();
    await page.keyboard.press("Meta+k");
    await expect(commandTrigger).toBeFocused();

    await page.keyboard.press("Meta+1");
    const search = page.getByRole("searchbox", { name: candidate.search });
    await search.focus();
    await search.fill("debrief");
    await expect(search).toBeFocused();
    const status = page.locator(".project-results-status");
    await expect(status).toHaveCount(1);
    await expect(status).toHaveText(candidate.countOne);

    const rawPrivateQuery =
      "RAW_QUERY_/Users/demo/Projects/private_phase-secret_client";
    await search.fill(rawPrivateQuery);
    await expect(search).toBeFocused();
    await expect(status).toHaveText(candidate.countZero);
    await expect(status).not.toContainText(rawPrivateQuery);
    await expect(status).not.toContainText("/Users/demo");

    const clear = page.getByRole("button", { name: candidate.clear });
    await clear.focus();
    await clear.press("Enter");
    await expect(search).toBeFocused();
    await expect(search).toHaveValue("");
    await expect(
      page.getByRole("heading", { name: candidate.overview, level: 1 }),
    ).toBeVisible();
    await expect(status).toHaveCount(0);

    await search.fill(rawPrivateQuery);
    await page.getByRole("button", { name: candidate.clear }).click();
    await expect(search).toBeFocused();
    await expect(search).toHaveValue("");

    await commandTrigger.focus();
    await commandTrigger.press("Space");
    await expect(
      page.getByRole("dialog", { name: candidate.command }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(commandTrigger).toBeFocused();

    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
    await assertAccessible(page);
  });
}

test("A11Y-001 project Enter and click let Inspector focus win exactly once", async ({
  page,
}) => {
  await page.goto("/?locale=en&theme=light");
  const commandTrigger = page.getByRole("button", {
    name: "Open Quick Switcher",
  });

  await commandTrigger.click();
  let commandSearch = page.getByRole("combobox", {
    name: "Search pages or projects",
  });
  await commandSearch.fill("debrief");
  await commandSearch.press("Enter");
  let detail = page.getByRole("dialog", {
    name: "debrief session details",
  });
  let close = detail.getByRole("button", { name: "Close details" });
  await expect(close).toBeFocused();
  await expect(detail).toHaveCount(1);
  await close.click();

  await commandTrigger.click();
  commandSearch = page.getByRole("combobox", {
    name: "Search pages or projects",
  });
  await commandSearch.fill("api-console");
  await page.getByRole("option", { name: /api-console/ }).click();
  detail = page.getByRole("dialog", {
    name: "api-console session details",
  });
  close = detail.getByRole("button", { name: "Close details" });
  await expect(close).toBeFocused();
  await expect(detail).toHaveCount(1);
  await assertAccessible(page);
});

test("A11Y-001 command project render failure keeps a meaningful Inspector fallback", async ({
  page,
}) => {
  await page.setViewportSize({ width: 944, height: 640 });
  await page.goto(
    "/?h4bFault=detail-render-once&locale=en&theme=dark",
  );
  const commandTrigger = page.getByRole("button", {
    name: "Open Quick Switcher",
  });
  await commandTrigger.click();
  const commandSearch = page.getByRole("combobox", {
    name: "Search pages or projects",
  });
  await commandSearch.fill("debrief");
  await commandSearch.press("Enter");

  const recovery = page.getByRole("alert", {
    name: "Session details are unavailable",
  });
  await expect(recovery).toBeVisible();
  await expect(
    recovery.getByRole("button", { name: "Try Again" }),
  ).toBeFocused();
  await expect(page.locator("body")).not.toContainText(
    "H4B_DETAIL_RENDER_RAW_SENTINEL",
  );
  expect(
    await page.evaluate(() => document.activeElement?.tagName),
  ).not.toBe("BODY");
  await assertAccessible(page);
});

for (const theme of ["light", "dark"] as const) {
  test(`A11Y-001 quiet action has tokenized keyboard focus in ${theme}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 944, height: 640 });
    await page.goto(`/?locale=en&theme=${theme}`);
    await page
      .getByTestId("project-card-1")
      .locator(".handoff-row-main")
      .click();
    for (let index = 0; index < 20; index += 1) {
      if (
        await page.evaluate(() =>
          document.activeElement?.classList.contains("quiet-text-button"),
        )
      ) {
        break;
      }
      await page.keyboard.press("Tab");
    }
    const quietAction = page.locator(".quiet-text-button:focus");
    await expect(quietAction).toHaveCount(1);
    await expect(quietAction).toBeFocused();
    expect(
      await quietAction.evaluate((element) => {
        const style = getComputedStyle(element);
        return {
          outlineStyle: style.outlineStyle,
          outlineWidth: style.outlineWidth,
          outlineOffset: style.outlineOffset,
        };
      }),
    ).toEqual({
      outlineStyle: "solid",
      outlineWidth: "2px",
      outlineOffset: "1px",
    });
    await assertAccessible(page);
  });
}

async function assertAccessible(page: Page) {
  const results = await new AxeBuilder({ page }).analyze();
  const violations = results.violations.filter(
    (violation) =>
      violation.impact === "critical" || violation.id === "color-contrast",
  );
  expect(
    violations,
    violations
      .map(
        (violation) =>
          `${violation.id}: ${violation.nodes
            .map((node) => node.target.join(" "))
            .join(", ")}`,
      )
      .join("\n"),
  ).toEqual([]);
}

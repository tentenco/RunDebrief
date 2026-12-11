import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import path from "node:path";

const screenshotsDirectory = path.resolve(
  import.meta.dirname,
  "../../../artifacts/qa/screenshots",
);

// No demo project ships with an edited name, so each run renames one through
// the row's own edit form (DATA-006) before searching for it by folder tokens.
// Only the default demo list accepts edits; fixture lists are read-only.
const renamedTitle = "Library index";

const locales = [
  {
    locale: "zh-Hant",
    searchName: "搜尋專案、分支與摘要",
    placeholder: "搜尋專案、資料夾、分支與摘要…",
    folderLabel: "資料夾",
    nameLabel: "專案名稱",
    moreActions: "research-catalog 更多動作",
    edit: "編輯名稱與客戶",
    name: "名稱",
    save: "儲存",
    countOne: "目前篩選顯示 1 個專案",
    previewLabel: "命中欄位",
  },
  {
    locale: "zh-CN",
    searchName: "搜索项目、分支与摘要",
    placeholder: "搜索项目、文件夹、分支与摘要…",
    folderLabel: "文件夹",
    nameLabel: "项目名称",
    moreActions: "research-catalog 更多动作",
    edit: "编辑名称与客户",
    name: "名称",
    save: "保存",
    countOne: "当前筛选显示 1 个项目",
    previewLabel: "命中字段",
  },
  {
    locale: "en",
    searchName: "Search projects, branches, and summaries",
    placeholder: "Search projects, folders, branches, and summaries…",
    folderLabel: "Folder",
    nameLabel: "Project name",
    moreActions: "More actions for research-catalog",
    edit: "Edit name and client",
    name: "Name",
    save: "Save",
    countOne: "Current filters show 1 project",
    previewLabel: "Matched in",
  },
] as const;

const viewports = [
  { label: "944x640", width: 944, height: 640 },
  { label: "1280x800", width: 1_280, height: 800 },
] as const;

test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

for (const viewport of viewports) {
  for (const candidate of locales) {
    for (const theme of ["light", "dark"] as const) {
      test(`SEARCH-008 folder tokens ${candidate.locale} ${theme} at ${viewport.label}`, async ({
        page,
      }) => {
        await page.setViewportSize({
          width: viewport.width,
          height: viewport.height,
        });
        await page.goto(`/?locale=${candidate.locale}&theme=${theme}`);
        expect(
          await page.evaluate(
            () => window.matchMedia("(prefers-reduced-motion: reduce)").matches,
          ),
        ).toBe(true);

        // Rename one project so its folder survives only in the path.
        const row = page.getByTestId("project-card-4");
        await row.getByLabel(candidate.moreActions).click();
        await row.getByRole("button", { name: candidate.edit }).click();
        await row.getByLabel(candidate.name).fill(renamedTitle);
        await row.getByRole("button", { name: candidate.save }).click();
        await expect(row.locator(".handoff-row-title strong")).toHaveText(
          renamedTitle,
        );

        await page.keyboard.press("Meta+f");
        const search = page.getByRole("searchbox", {
          name: candidate.searchName,
        });
        await expect(search).toBeFocused();
        await expect(search).toHaveAttribute(
          "placeholder",
          candidate.placeholder,
        );

        // Two folder tokens, typed in the wrong order, find the renamed project
        // and the row explains the folder rather than the absolute path.
        await search.fill("catalog research");
        const rows = page.locator(".handoff-project-row");
        await expect(rows).toHaveCount(1);
        const provenance = rows.first().locator(".handoff-row-search-match");
        await expect(provenance).toContainText(candidate.folderLabel);
        await expect(provenance.locator("mark")).toHaveText([
          "research",
          "catalog",
        ]);
        await expect(
          provenance.locator(".handoff-row-search-snippet"),
        ).toHaveText("research-catalog");
        await expect(provenance).not.toContainText("/Users");
        const status = page.locator(".project-results-status");
        await expect(status).toHaveText(candidate.countOne);
        await expect(status).not.toContainText("catalog");
        expect(
          await provenance.locator(".handoff-row-search-snippet").evaluate(
            (element) => Array.from(element.textContent ?? "").length,
          ),
        ).toBeLessThanOrEqual(96);
        await assertRowContainment(page);
        await assertNoHorizontalOverflow(page);
        await assertAccessible(page);
        await page.screenshot({
          path: path.join(
            screenshotsDirectory,
            `SEARCH-008-folder-row-${viewport.label}-${candidate.locale}-${theme}.png`,
          ),
          animations: "disabled",
        });

        // An un-renamed project keeps the name label with every token marked.
        await search.fill("portal proposal");
        await expect(rows).toHaveCount(1);
        const nameProvenance = rows.first().locator(".handoff-row-search-match");
        await expect(nameProvenance).toContainText(candidate.nameLabel);
        await expect(nameProvenance.locator("mark")).toHaveText([
          "proposal",
          "portal",
        ]);

        // A missing token excludes the project.
        await search.fill("catalog zzz");
        await expect(rows).toHaveCount(0);
        await search.fill("");

        // The dialog reports the same folder provenance and marks every token
        // in the preview block.
        await page.keyboard.press("Meta+k");
        const dialog = page.getByRole("dialog");
        await expect(dialog).toBeVisible();
        const input = dialog.getByRole("combobox");
        await expect(input).toBeFocused();
        await input.fill("catalog research");
        const options = dialog.getByRole("option");
        await expect(options).toHaveCount(1);
        await expect(options.first()).toContainText(renamedTitle);
        await expect(
          options.first().locator(".command-result-field"),
        ).toHaveText(candidate.folderLabel);
        await expect(
          options.first().locator(".command-result-snippet mark"),
        ).toHaveText(["research", "catalog"]);
        await expect(dialog.locator(".command-preview-field")).toContainText(
          candidate.previewLabel,
        );
        const preview = dialog.locator(".command-preview-block");
        await expect(preview).toHaveText("research-catalog");
        await expect(preview.locator("mark")).toHaveText([
          "research",
          "catalog",
        ]);
        await expect(dialog.locator(".command-coverage")).toBeVisible();
        expect(
          await page.evaluate(
            () =>
              document
                .getAnimations()
                .filter((animation) => animation.playState === "running")
                .length,
          ),
        ).toBe(0);
        await assertNoHorizontalOverflow(page);
        await assertAccessible(page);
        await page.screenshot({
          path: path.join(
            screenshotsDirectory,
            `SEARCH-008-folder-palette-${viewport.label}-${candidate.locale}-${theme}.png`,
          ),
          animations: "disabled",
        });

        await page.keyboard.press("Escape");
        await expect(page.getByRole("dialog")).toHaveCount(0);
      });
    }
  }
}

async function assertRowContainment(page: Page) {
  const geometry = await page
    .locator(".handoff-project-row")
    .evaluateAll((rows) =>
      rows.map((row) => {
        const provenance = row.querySelector<HTMLElement>(
          ".handoff-row-search-match",
        );
        return !provenance || provenance.scrollWidth <= provenance.clientWidth;
      }),
    );
  expect(geometry.every(Boolean)).toBe(true);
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
    blockers
      .map(
        (violation) =>
          `${violation.id}: ${violation.nodes
            .map((node) => node.target.join(" "))
            .join(", ")}`,
      )
      .join("\n"),
  ).toEqual([]);
}

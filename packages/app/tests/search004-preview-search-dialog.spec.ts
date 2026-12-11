import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import path from "node:path";

const screenshotsDirectory = path.resolve(
  import.meta.dirname,
  "../../../artifacts/qa/screenshots",
);

const locales = [
  { locale: "zh-Hant", previewLabel: "命中欄位" },
  { locale: "zh-CN", previewLabel: "命中字段" },
  { locale: "en", previewLabel: "Matched in" },
] as const;

const viewports = [
  { label: "944x640", width: 944, height: 640 },
  { label: "1280x800", width: 1_280, height: 800 },
] as const;

for (const viewport of viewports) {
  for (const candidate of locales) {
    for (const theme of ["light", "dark"] as const) {
      test(`SEARCH-004 preview ${candidate.locale} ${theme} at ${viewport.label}`, async ({
        page,
      }) => {
        await page.setViewportSize({
          width: viewport.width,
          height: viewport.height,
        });
        await page.goto(
          `/?fixture=d013&locale=${candidate.locale}&theme=${theme}`,
        );

        await page.keyboard.press("Meta+k");
        const dialog = page.getByRole("dialog");
        await expect(dialog).toBeVisible();

        const input = dialog.getByRole("combobox");
        await expect(input).toBeFocused();
        // "SQLite" appears in the fixture decision text in all three locales;
        // "read-only" only survives translation in two of them.
        await input.fill("SQLite");

        const options = dialog.getByRole("option");
        await expect(options.first()).toBeVisible();

        // The preview renders the block that contains the match, and marks it.
        const preview = dialog.locator(".command-preview-block");
        await expect(preview).toBeVisible();
        await expect(preview.locator("mark").first()).toBeVisible();
        await expect(
          dialog.locator(".command-preview-field"),
        ).toContainText(candidate.previewLabel);

        // The coverage boundary is always stated, so the result never reads as
        // an exhaustive history search.
        await expect(dialog.locator(".command-coverage")).toBeVisible();

        // The preview is described by the active option rather than being a
        // separate tab stop, and the description follows the active option.
        const previewId = await options
          .first()
          .getAttribute("aria-describedby");
        expect(previewId).toBeTruthy();
        expect(await dialog.locator(`#${previewId}`).count()).toBe(1);

        // Preview is not navigation: moving the active option keeps the dialog
        // open, keeps focus in the input, and hands the description onward.
        const optionCount = await options.count();
        if (optionCount > 1) {
          await page.keyboard.press("ArrowDown");
          await expect(dialog).toBeVisible();
          await expect(input).toBeFocused();
          await expect(options.first()).not.toHaveAttribute(
            "aria-describedby",
            previewId!,
          );
          await expect(options.nth(1)).toHaveAttribute(
            "aria-describedby",
            previewId!,
          );
        }

        await assertNoHorizontalOverflow(page);
        await assertAccessible(page);

        await page.screenshot({
          path: path.join(
            screenshotsDirectory,
            `SEARCH-004-preview-${viewport.label}-${candidate.locale}-${theme}.png`,
          ),
          animations: "disabled",
        });

        await page.keyboard.press("Escape");
        await expect(page.getByRole("dialog")).toHaveCount(0);
      });
    }
  }
}

test("SEARCH-004 names the searched scope when nothing matches", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1_280, height: 800 });
  await page.goto("/?fixture=d013&locale=en&theme=light");

  await page.keyboard.press("Meta+k");
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("combobox").fill("zzz-absent-phrase");

  await expect(dialog.getByRole("option")).toHaveCount(0);
  await expect(dialog.locator(".command-empty")).toContainText(
    "zzz-absent-phrase",
  );
  await expect(dialog.locator(".command-coverage")).toBeVisible();
  await assertAccessible(page);
});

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
  const serious = results.violations.filter(
    (violation) =>
      violation.impact === "critical" || violation.id === "color-contrast",
  );
  expect(
    serious,
    serious
      .map(
        (violation) =>
          `${violation.id}: ${violation.nodes
            .map((node) => node.target.join(" "))
            .join(", ")}`,
      )
      .join("\n"),
  ).toEqual([]);
}

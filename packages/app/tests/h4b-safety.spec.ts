import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

const METADATA_ATTEMPTS_KEY = "debrief:h4b:metadata-attempts";
const METADATA_RELEASE_EVENT = "debrief:h4b:release-metadata";
const ROOT_FAULT_KEY = "debrief:h4b:root-render-once";
const ROOT_RAW_SENTINEL = "H4B_ROOT_RENDER_RAW_SENTINEL";
const DETAIL_RAW_SENTINEL = "H4B_DETAIL_RENDER_RAW_SENTINEL";

test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

const metadataCases = [
  {
    viewport: { width: 1_280, height: 800 },
    locale: "en",
    theme: "light",
    name: "debrief safety retry",
    client: "H4B Evidence",
    moreActions: "More actions for debrief",
    edit: "Edit name and client",
    save: "Save",
    alert:
      "Unable to save the name and client. Your changes are still here; try again.",
  },
  {
    viewport: { width: 944, height: 640 },
    locale: "zh-Hant",
    theme: "dark",
    name: "debrief 安全重試",
    client: "瀏覽器證據",
    moreActions: "debrief 更多動作",
    edit: "編輯名稱與客戶",
    save: "儲存",
    alert: "無法儲存名稱與客戶。你的變更仍保留，請再試一次。",
  },
] as const;

for (const candidate of metadataCases) {
  test(`H4B metadata fail-once and retry ${candidate.viewport.width}x${candidate.viewport.height} ${candidate.locale} ${candidate.theme}`, async ({
    page,
  }) => {
    await page.setViewportSize(candidate.viewport);
    await page.goto(
      `/?h4bFault=metadata-fail-once&locale=${candidate.locale}&theme=${candidate.theme}`,
    );

    const row = page.getByTestId("project-card-1");
    const rowControl = row.locator(".handoff-row-main");
    await expect(rowControl).toBeVisible();
    const actionMenu = row.locator(".handoff-row-menu > summary");
    await expect(actionMenu).toHaveAttribute("aria-label", candidate.moreActions);
    await actionMenu.click();
    await row.getByRole("button", { name: candidate.edit }).click();

    const form = row.locator("form");
    const name = form.getByLabel(candidate.locale === "en" ? "Name" : "名稱");
    const client = form.getByLabel(candidate.locale === "en" ? "Client" : "客戶");
    const save = form.getByRole("button", { name: candidate.save });
    await name.fill(candidate.name);
    await client.fill(candidate.client);
    await save.click();

    await expect(form).toBeVisible();
    await expect(form).toHaveAttribute("aria-busy", "true");
    await expect(name).toBeDisabled();
    await expect(client).toBeDisabled();
    await expect(save).toBeDisabled();
    await expect(name).toHaveValue(candidate.name);
    await expect(client).toHaveValue(candidate.client);
    await expectMetadataAttempts(page, 1);

    await form.evaluate((element) => {
      element.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
      element.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
    });
    await expectMetadataAttempts(page, 1);

    await page.evaluate((eventName) => {
      window.dispatchEvent(new Event(eventName));
    }, METADATA_RELEASE_EVENT);

    const alert = page.getByRole("alert").filter({ hasText: candidate.alert });
    await expect(alert).toHaveText(candidate.alert);
    await expect(form).toBeVisible();
    await expect(form).toHaveAttribute("aria-busy", "false");
    await expect(name).toBeEnabled();
    await expect(client).toBeEnabled();
    await expect(save).toBeEnabled();
    await expect(name).toHaveValue(candidate.name);
    await expect(client).toHaveValue(candidate.client);
    await expect(save).toBeFocused();
    await assertAccessible(page);

    await save.press("Enter");
    await expectMetadataAttempts(page, 2);
    await expect(form).toBeHidden();
    await expect(row.locator(".handoff-row-title strong")).toHaveText(
      candidate.name,
    );
    await expect(row.locator(".handoff-row-meta").first()).toContainText(
      candidate.client,
    );
    await expect(rowControl).toBeFocused();
    await assertAccessible(page);
  });
}

test("H4B detail render failure is contained and resets on project selection at 1280x800 light", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1_280, height: 800 });
  await page.goto("/?h4bFault=detail-render-once&locale=en&theme=light");

  const firstRow = page.getByTestId("project-card-1");
  const secondRow = page.getByTestId("project-card-2");
  await firstRow.locator(".handoff-row-main").click();

  const recovery = page.getByRole("alert", {
    name: "Session details are unavailable",
  });
  await expect(recovery).toBeVisible();
  await expect(recovery.getByRole("button", { name: "Try Again" })).toBeFocused();
  await assertNoRawFault(page, DETAIL_RAW_SENTINEL);
  await expect(secondRow.locator(".handoff-row-main")).toBeEnabled();
  await assertAccessible(page);

  await secondRow.locator(".handoff-row-main").click();
  const detail = page.getByRole("dialog", {
    name: "api-console session details",
  });
  await expect(detail).toBeVisible();
  await detail.getByRole("button", { name: "Close details" }).click();
  await expect(detail).toBeHidden();
  await expect(secondRow.locator(".handoff-row-main")).toBeFocused();
  await assertAccessible(page);
});

test("H4B detail render retry is keyboard-operable at 944x640 dark", async ({
  page,
}) => {
  await page.setViewportSize({ width: 944, height: 640 });
  await page.goto(
    "/?h4bFault=detail-render-once&locale=zh-Hant&theme=dark",
  );

  const row = page.getByTestId("project-card-1");
  await row.locator(".handoff-row-main").click();
  const recovery = page.getByRole("alert", {
    name: "無法顯示 Session 詳情",
  });
  const retry = recovery.getByRole("button", { name: "再試一次" });
  await expect(retry).toBeFocused();
  await assertNoRawFault(page, DETAIL_RAW_SENTINEL);
  const fallbackAccessibility = await analyzeAccessibility(page);

  await page.keyboard.press("Enter");
  const detail = page.getByRole("dialog", {
    name: "debrief session 詳情",
  });
  await expect(detail).toBeVisible();
  const close = detail.getByRole("button", { name: "關閉詳情" });
  await expect(close).toBeFocused();
  await assertAccessible(page);

  await page.keyboard.press("Enter");
  await expect(detail).toBeHidden();
  await expect(row.locator(".handoff-row-main")).toBeFocused();
  assertAccessibilityResults(fallbackAccessibility);
});

test("H4B root render failure reloads safely at 1280x800 dark", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1_280, height: 800 });
  await page.goto("/?h4bFault=root-render-once&locale=en&theme=dark");

  const recovery = page.getByRole("alert", {
    name: "Debrief needs to reload",
  });
  await expect(recovery).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(
    recovery.getByText(
      "This view could not be displayed. Reload Debrief to continue.",
    ),
  ).toBeVisible();
  const reload = recovery.getByRole("button", { name: "Reload Debrief" });
  await expect(reload).toBeFocused();
  await assertNoRawFault(page, ROOT_RAW_SENTINEL);
  const fallbackAccessibility = await analyzeAccessibility(page);

  await page.keyboard.press("Enter");
  await expect(page.getByTestId("project-card-1")).toBeVisible();
  await expect(recovery).toBeHidden();
  expect(
    await page.evaluate((key) => window.sessionStorage.getItem(key), ROOT_FAULT_KEY),
  ).toBe("consumed");
  await assertAccessible(page);
  assertAccessibilityResults(fallbackAccessibility);
});

async function expectMetadataAttempts(page: Page, expected: number) {
  await expect
    .poll(() =>
      page.evaluate(
        (key) => Number(window.sessionStorage.getItem(key) ?? "0"),
        METADATA_ATTEMPTS_KEY,
      ),
    )
    .toBe(expected);
}

async function assertNoRawFault(page: Page, rawSentinel: string) {
  const visibleText = await page.locator("body").innerText();
  expect(visibleText).not.toContain(rawSentinel);
  expect(visibleText).not.toMatch(/\n\s+at\s+\S+/);
}

async function assertAccessible(page: Page) {
  assertAccessibilityResults(await analyzeAccessibility(page));
}

async function analyzeAccessibility(page: Page) {
  return new AxeBuilder({ page }).analyze();
}

function assertAccessibilityResults(
  results: Awaited<ReturnType<AxeBuilder["analyze"]>>,
) {
  const seriousOrCritical = results.violations.filter(
    (violation) =>
      violation.impact === "serious" || violation.impact === "critical",
  );
  const contrast = results.violations.filter(
    (violation) => violation.id === "color-contrast",
  );
  expect(
    seriousOrCritical,
    describeViolations(seriousOrCritical),
  ).toEqual([]);
  expect(contrast, describeViolations(contrast)).toEqual([]);
}

function describeViolations(
  violations: Awaited<ReturnType<AxeBuilder["analyze"]>>["violations"],
): string {
  return violations
    .map(
      (violation) =>
        `${violation.id}: ${violation.nodes
          .map((node) => node.target.join(" "))
          .join(", ")}`,
    )
    .join("\n");
}

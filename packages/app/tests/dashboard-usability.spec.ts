import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

for (const theme of ["light", "dark"] as const) {
  test(`dashboard controls and prompt identity persist with detail open in ${theme} mode`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 944, height: 800 });
    await page.goto(`/?fixture=prompt-source&locale=zh-Hant&theme=${theme}`);

    await page
      .getByTestId("project-card-1201")
      .locator(".handoff-row-main")
      .click();
    const detail = page.getByRole("dialog");
    await expect(detail).toBeVisible();
    await expect(page.getByRole("group", { name: "Agent 工具篩選" })).toBeVisible();
    await expect(page.getByRole("combobox", { name: "排序" })).toBeVisible();

    const turnLog = detail.locator("details.turn-log").first();
    await expect(turnLog).toBeVisible();
    await expect(turnLog).toHaveAttribute("open", "");
    const systemPromptCard = turnLog.locator(
      '.turn-log-prompt-card[data-prompt-source="system"]',
    );
    const userPromptCard = turnLog.locator(
      '.turn-log-prompt-card[data-prompt-source="user"]',
    );
    await expect(systemPromptCard).toBeHidden();
    await turnLog.locator(".turn-log-system-context > summary").click();
    await expect(systemPromptCard).toContainText("System prompt");
    await expect(userPromptCard).toContainText("你的輸入");
    await expect(systemPromptCard).not.toHaveAttribute("open");
    const systemPromptContent = systemPromptCard.locator(
      ".turn-log-system-content",
    );
    await expect(systemPromptContent).toBeHidden();
    const systemPromptSummary = systemPromptCard.locator(":scope > summary");
    await systemPromptSummary.focus();
    await page.keyboard.press("Enter");
    await expect(systemPromptCard).toHaveAttribute("open", "");
    await expect(systemPromptContent).toBeVisible();
    await expect(systemPromptSummary).toBeFocused();
    await expect
      .poll(() =>
        turnLog.locator(".turn-log-prompt-card").evaluateAll((cards) =>
          cards.map((card) => card.getAttribute("data-prompt-source")),
        ),
      )
      .toEqual(["user", "system"]);
    const response = userPromptCard
      .locator("xpath=..")
      .locator(".turn-response");
    await response.locator(":scope > summary").click();
    const responseCard = response.locator(".turn-response-card");

    const [userBackground, systemBackground, responseBackground, promptShadow] =
      await Promise.all([
        userPromptCard.evaluate(
          (element) => getComputedStyle(element).backgroundColor,
        ),
        systemPromptCard.evaluate(
          (element) => getComputedStyle(element).backgroundColor,
        ),
        responseCard.evaluate(
          (element) => getComputedStyle(element).backgroundColor,
        ),
        userPromptCard.evaluate(
          (element) => getComputedStyle(element).boxShadow,
        ),
      ]);
    expect(userBackground).not.toBe(systemBackground);
    expect(userBackground).not.toBe(responseBackground);
    expect(promptShadow).not.toBe("none");
    const userAccent = await page.evaluate(() =>
      getComputedStyle(document.documentElement)
        .getPropertyValue("--color-user-prompt-accent")
        .trim(),
    );
    const channels = userAccent.match(/\d+/g)?.map(Number);
    expect(channels).toHaveLength(3);
    expect(channels![1]!).toBeGreaterThan(channels![0]!);
    expect(channels![1]!).toBeGreaterThan(channels![2]!);

    await expect(userPromptCard.locator(".turn-log-prompt")).toContainText("[the release notes](https://example.invalid/docs)");
    await expect(userPromptCard.locator("a")).toHaveCount(0);
    await userPromptCard.getByRole("button").click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("Validate [the release notes](https://example.invalid/docs) and preserve the original evidence.");

    const accessibility = await new AxeBuilder({ page }).analyze();
    expect(accessibility.violations).toEqual([]);
    expect(
      await turnLog.evaluate(
        (element) => element.scrollWidth <= element.clientWidth,
      ),
    ).toBe(true);
  });
}

import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Locator, type Page } from "@playwright/test";

const locales = {
  "zh-Hant": {
    current: "目前進度",
    pending: "摘要仍在產生中",
    rules: "規則式摘要",
    readyConfidence: "摘要可用",
    pendingConfidence: "摘要等待中",
    rulesConfidence: "規則式摘要",
    hidden: /^已隱藏/,
  },
  "zh-CN": {
    current: "目前进度",
    pending: "摘要仍在生成中",
    rules: "基于规则的 recap",
    readyConfidence: "摘要可用",
    pendingConfidence: "摘要等待中",
    rulesConfidence: "基于规则的摘要",
    hidden: /^已隐藏/,
  },
  en: {
    current: "Current State",
    pending: "Summary is still being generated",
    rules: "Rules-based Recap",
    readyConfidence: "Summary available",
    pendingConfidence: "Summary pending",
    rulesConfidence: "Rules-based summary",
    hidden: /^Hidden/,
  },
} as const;

for (const [locale, copy] of Object.entries(locales)) {
  for (const width of [1_280, 944] as const) {
    const height = width === 944 ? 640 : 800;
    test(
      `Cycle 03 two-layer handoff ${width}x${height} ${locale}`,
      async ({ page }) => {
        await page.setViewportSize({ width, height });
        await page.goto(`/?locale=${locale}&theme=light`);

        await assertHandoff(page.getByTestId("project-card-1"), {
          label: copy.current,
          confidence: copy.readyConfidence,
          state: "ready",
        });
        await assertHandoff(page.getByTestId("project-card-2"), {
          label: copy.current,
          confidence: copy.readyConfidence,
          state: "ready",
          blocked: true,
        });
        await assertHandoff(page.getByTestId("project-card-5"), {
          label: copy.current,
          confidence: copy.pendingConfidence,
          content: copy.pending,
          state: "awaiting-summary",
        });
        await assertNoHorizontalOverflow(page);

        await page.getByRole("button", { name: copy.hidden }).click();
        await assertHandoff(page.getByTestId("project-card-6"), {
          label: copy.rules,
          confidence: copy.rulesConfidence,
          state: "degraded",
        });
        await assertNoHorizontalOverflow(page);
        await assertChangedRowAccessibility(page);
      },
    );
  }

  test(`Cycle 03 long degraded handoff remains visible with detail open ${locale}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 980, height: 800 });
    await page.goto(`/?fixture=d012&locale=${locale}&theme=dark`);
    const row = page.getByTestId("project-card-1201");

    await assertHandoff(row, {
      label: copy.rules,
      confidence: copy.rulesConfidence,
      state: "degraded",
    });
    await row.locator(".handoff-row-main").click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await assertHandoff(row, {
      label: copy.rules,
      confidence: copy.rulesConfidence,
      state: "degraded",
    });
    await assertNoHorizontalOverflow(page);
    await assertChangedRowAccessibility(page);
  });
}

async function assertHandoff(
  row: Locator,
  expected: {
    label: string;
    confidence: string;
    state: "ready" | "awaiting-summary" | "degraded";
    content?: string;
    blocked?: boolean;
  },
) {
  await expect(row).toBeVisible();
  const main = row.locator(".handoff-row-main");
  const brief = row.locator(".handoff-row-brief");
  const current = brief.locator(".handoff-row-state");
  const next = brief.locator(".handoff-row-next");
  const currentContent = current.locator(":scope > span");
  const nextContent = next.locator(":scope > span");

  await expect(brief).toHaveAttribute("data-summary-state", expected.state);
  await expect(current.locator("small")).toHaveText(expected.label);
  await expect(currentContent).not.toHaveText("");
  await expect(next.locator("small")).not.toHaveText("");
  await expect(nextContent).not.toHaveText("");
  if (expected.content) await expect(currentContent).toHaveText(expected.content);
  if (expected.blocked) await expect(next).toHaveAttribute("data-blocked", "true");

  const ariaLabel = await main.getAttribute("aria-label");
  expect(ariaLabel).toContain(expected.confidence);
  expect(ariaLabel).not.toContain(
    (await currentContent.textContent()) ?? "__missing__",
  );
  expect(ariaLabel).not.toContain((await nextContent.textContent()) ?? "__missing__");
  await expect(brief.locator("button, input, summary, [tabindex]")).toHaveCount(0);

  const geometry = await row.evaluate((element) => {
    const mainElement = element.querySelector<HTMLElement>(".handoff-row-main");
    const action = element.querySelector<HTMLElement>(".handoff-row-action");
    const briefElement = element.querySelector<HTMLElement>(".handoff-row-brief");
    const layers = [
      element.querySelector<HTMLElement>(".handoff-row-state"),
      element.querySelector<HTMLElement>(".handoff-row-next"),
    ];
    if (!mainElement || !action || !briefElement || layers.some((layer) => !layer)) {
      throw new Error("Cycle 03 row evidence is incomplete");
    }
    const mainBox = mainElement.getBoundingClientRect();
    const actionBox = action.getBoundingClientRect();
    const briefBox = briefElement.getBoundingClientRect();
    return {
      rowContained: element.scrollWidth <= element.clientWidth,
      briefContained: briefElement.scrollWidth <= briefElement.clientWidth,
      briefClientWidth: briefElement.clientWidth,
      briefScrollWidth: briefElement.scrollWidth,
      actionOverlap: mainBox.right > actionBox.left + 1,
      focusHeight: mainBox.height,
      layers: layers.map((layer) => {
        const content = layer!.querySelector<HTMLElement>(":scope > span");
        const style = getComputedStyle(layer!);
        const contentStyle = content ? getComputedStyle(content) : null;
        const contentBox = content?.getBoundingClientRect();
        return {
          display: style.display,
          visibility: style.visibility,
          height: layer!.getBoundingClientRect().height,
          lineClamp: contentStyle?.getPropertyValue("-webkit-line-clamp"),
          contentInside: Boolean(
            contentBox &&
              contentBox.left >= briefBox.left &&
              contentBox.right <= briefBox.right + 1,
          ),
        };
      }),
    };
  });

  expect(geometry.rowContained, JSON.stringify(geometry)).toBe(true);
  expect(geometry.briefContained, JSON.stringify(geometry)).toBe(true);
  expect(geometry.actionOverlap).toBe(false);
  geometry.layers.forEach((layer) => {
    expect(layer.display).not.toBe("none");
    expect(layer.visibility).not.toBe("hidden");
    expect(layer.height).toBeGreaterThan(0);
    expect(layer.lineClamp).toBe("1");
    expect(layer.contentInside).toBe(true);
  });

  await main.focus();
  await expect(main).toBeFocused();
  expect((await main.boundingBox())?.height).toBe(geometry.focusHeight);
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

async function assertChangedRowAccessibility(page: Page) {
  const results = await new AxeBuilder({ page })
    .include(".handoff-project-list")
    .analyze();
  const severe = results.violations.filter(
    (violation) =>
      violation.impact === "critical" || violation.impact === "serious",
  );
  expect(
    severe,
    severe
      .map(
        (violation) =>
          `${violation.id}: ${violation.nodes
            .map((node) => JSON.stringify(node.target))
            .join(", ")}`,
      )
      .join("\n"),
  ).toEqual([]);
}

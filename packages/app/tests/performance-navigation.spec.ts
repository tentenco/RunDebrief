import { expect, test, type Page } from "@playwright/test";

const SCALE_PROJECTS = 194;
const RUNS = 7;

test("large-index workspace navigation stays inside the interaction budget", async ({
  page,
}) => {
  await page.goto("/?locale=en&theme=light&fixture=scale");
  await expect(page.locator(".handoff-project-row")).toHaveCount(SCALE_PROJECTS);

  const initialDom = await domShape(page);
  const overviewToSettings: number[] = [];
  const settingsToOverview: number[] = [];
  const overviewToPinned: number[] = [];
  const pinnedToOverview: number[] = [];

  for (let run = 0; run < RUNS; run += 1) {
    overviewToSettings.push(
      await measureSwitch(page, "Settings", ".settings-content"),
    );
    settingsToOverview.push(
      await measureSwitch(page, "Handoff Overview", ".handoff-project-list"),
    );
    overviewToPinned.push(
      await measureSwitch(page, "Pinned", ".handoff-project-list"),
    );
    pinnedToOverview.push(
      await measureSwitch(page, "Handoff Overview", ".handoff-project-list"),
    );
  }

  const receipt = {
    fixtureProjects: SCALE_PROJECTS,
    initialDom,
    overviewToSettings: summarize(overviewToSettings),
    settingsToOverview: summarize(settingsToOverview),
    overviewToPinned: summarize(overviewToPinned),
    pinnedToOverview: summarize(pinnedToOverview),
  };
  console.info(`PERF_NAV ${JSON.stringify(receipt)}`);

  for (const summary of [
    receipt.overviewToSettings,
    receipt.settingsToOverview,
    receipt.overviewToPinned,
    receipt.pinnedToOverview,
  ]) {
    expect(summary.p95).toBeLessThan(200);
  }

  const projectRows = page.locator(".handoff-project-row");
  await projectRows.first().locator(".handoff-row-main").focus();
  await page.keyboard.press("End");
  await expect(projectRows).toHaveCount(SCALE_PROJECTS);
  await expect(
    page.locator(`[data-project-index="${SCALE_PROJECTS - 1}"]`),
  ).toBeFocused();
  await expect(projectRows.last()).toHaveAttribute(
    "aria-posinset",
    String(SCALE_PROJECTS),
  );
  await expect(projectRows.last()).toHaveAttribute(
    "aria-setsize",
    String(SCALE_PROJECTS),
  );
});

async function measureSwitch(
  page: Page,
  destination: string,
  targetSelector: string,
): Promise<number> {
  return page.evaluate(
    async ({ destination, targetSelector }) => {
      const button = [...document.querySelectorAll<HTMLButtonElement>("button")]
        .find((candidate) => candidate.textContent?.trim().startsWith(destination));
      if (!button) throw new Error(`Missing destination: ${destination}`);
      const start = performance.now();
      button.click();
      await new Promise<void>((resolve, reject) => {
        const timeout = window.setTimeout(
          () => reject(new Error(`Navigation timed out: ${destination}`)),
          2_000,
        );
        const waitForCommit = () => {
          const target = document.querySelector(targetSelector);
          const active = button.getAttribute("aria-current") === "page";
          if (!target || !active) {
            requestAnimationFrame(waitForCommit);
            return;
          }
          requestAnimationFrame(() =>
            requestAnimationFrame(() => {
              window.clearTimeout(timeout);
              resolve();
            }),
          );
        };
        requestAnimationFrame(waitForCommit);
      });
      return performance.now() - start;
    },
    { destination, targetSelector },
  );
}

async function domShape(page: Page) {
  return page.evaluate(() => ({
    elements: document.querySelectorAll("*").length,
    projectRows: document.querySelectorAll(".handoff-project-row").length,
    hiddenMenuButtons: document.querySelectorAll(
      ".handoff-row-menu:not([open]) button",
    ).length,
  }));
}

function summarize(values: number[]) {
  const sorted = [...values].sort((left, right) => left - right);
  return {
    samples: values.map((value) => Number(value.toFixed(2))),
    p50: Number(percentile(sorted, 0.5).toFixed(2)),
    p95: Number(percentile(sorted, 0.95).toFixed(2)),
    max: Number((sorted.at(-1) ?? 0).toFixed(2)),
  };
}

function percentile(sorted: number[], quantile: number): number {
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(sorted.length * quantile) - 1),
  );
  return sorted[index] ?? 0;
}

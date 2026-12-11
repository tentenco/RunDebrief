import { expect, test } from "@playwright/test";

test("unchanged poll preserves the project node, focus, and loaded timestamp", async ({
  page,
}) => {
  test.setTimeout(20_000);
  await page.goto("/?locale=en&theme=light");
  const evidence = page.locator(".handoff-content-header .eyebrow");
  const initialEvidence = await evidence.textContent();
  expect(initialEvidence).not.toBeNull();

  const row = page
    .getByTestId("project-card-1")
    .getByRole("button", { name: /debrief,/ });
  await row.focus();
  const handle = await row.elementHandle();
  expect(handle).not.toBeNull();

  await page.waitForTimeout(5_250);

  expect(await evidence.textContent()).toBe(initialEvidence);
  expect(
    await handle!.evaluate(
      (element) => element.isConnected && document.activeElement === element,
    ),
  ).toBe(true);

  await page.waitForTimeout(25);
  await page.getByRole("button", { name: /Reload/ }).click();
  await expect.poll(() => evidence.textContent()).not.toBe(initialEvidence);
});

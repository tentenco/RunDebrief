import {
  expect,
  test,
  type ElementHandle,
  type Locator,
} from "@playwright/test";

const TWO_POLL_CYCLES_MS = 10_000;

for (const viewport of [
  { width: 1_280, height: 800 },
  { width: 944, height: 640 },
] as const) {
  test(`Inspector focus survives two polls at ${viewport.width}x${viewport.height}`, async ({
    page,
  }) => {
    test.setTimeout(40_000);
    await page.setViewportSize(viewport);
    await page.goto("/?locale=en&theme=light");
    await page
      .getByTestId("project-card-1")
      .getByRole("button", { name: /debrief,/ })
      .click();

    const detail = page.getByRole("dialog", {
      name: "debrief session details",
    });
    await expect(detail).toBeVisible();
    await expect(
      detail.getByRole("button", { name: "Close details" }),
    ).toBeFocused();

    await detail.locator(".session-context > summary").first().click();
    const sessionCopy = detail
      .locator(".quiet-text-button[data-copy-state]")
      .first();
    await expect(sessionCopy).toHaveAttribute("data-copy-state", "idle");
    await expect(sessionCopy).toHaveAccessibleName(
      /Copy session recap for .*, Codex/,
    );
    await sessionCopy.focus();
    await sessionCopy.press("Enter");
    await expect(sessionCopy).toHaveText("Session recap copied");
    await expect(sessionCopy).toBeFocused();
    await expect(page.locator(".action-notice")).toContainText(
      "Session recap copied",
    );
    await sessionCopy.press("Space");
    await expect(sessionCopy).toHaveText("Session recap copied");
    await expect(sessionCopy).toBeFocused();

    const sessionEntry = sessionCopy.locator("xpath=ancestor::article");
    const acknowledge = sessionEntry.getByRole("button", {
      name: "Acknowledged",
    });
    const [entryBox, sessionCopyBox, acknowledgeBox] = await Promise.all([
      sessionEntry.boundingBox(),
      sessionCopy.boundingBox(),
      acknowledge.boundingBox(),
    ]);
    expect(entryBox).not.toBeNull();
    expect(sessionCopyBox).not.toBeNull();
    expect(acknowledgeBox).not.toBeNull();
    expect(sessionCopyBox!.x + sessionCopyBox!.width).toBeLessThanOrEqual(
      entryBox!.x + entryBox!.width,
    );
    expect(acknowledgeBox!.x + acknowledgeBox!.width).toBeLessThanOrEqual(
      entryBox!.x + entryBox!.width,
    );
    expect(sessionCopyBox!.y + sessionCopyBox!.height).toBeLessThanOrEqual(
      acknowledgeBox!.y,
    );

    const copy = detail.getByRole("button", {
      name: "Copy Handoff Recap",
    });
    await copy.focus();
    await expect(copy).toBeFocused();
    const copyHandle = await requiredElement(copy);
    const indexEvidence = page.locator(".handoff-content-header .eyebrow");
    const previousEvidence = await requiredText(indexEvidence);
    const startedAt = Date.now();

    await page.waitForTimeout(TWO_POLL_CYCLES_MS);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(TWO_POLL_CYCLES_MS);
    expect(await requiredText(indexEvidence)).toBe(previousEvidence);
    await expect(copy).toBeFocused();
    expect(await isActiveAndConnected(copyHandle)).toBe(true);

    if (viewport.width === 1_280) {
      await detail.locator(".inspector-context > summary").click();
      const disclosure = detail
        .locator(".inspector-accordions details")
        .first()
        .locator(":scope > summary");
      await disclosure.focus();
      const disclosureHandle = await requiredElement(disclosure);
      await page.waitForTimeout(5_250);
      expect(await requiredText(indexEvidence)).toBe(previousEvidence);
      expect(await isActiveAndConnected(disclosureHandle)).toBe(true);
      await expect(disclosure).toBeFocused();
    }
  });
}

async function requiredText(locator: Locator): Promise<string> {
  const text = await locator.textContent();
  expect(text).not.toBeNull();
  return text!;
}

async function requiredElement(
  locator: Locator,
): Promise<ElementHandle<HTMLElement>> {
  const element = await locator.elementHandle();
  expect(element).not.toBeNull();
  return element as ElementHandle<HTMLElement>;
}

async function isActiveAndConnected(
  element: ElementHandle<HTMLElement>,
): Promise<boolean> {
  return element.evaluate(
    (control) => control.isConnected && document.activeElement === control,
  );
}

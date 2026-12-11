import { expect, test } from "@playwright/test";

test("detail chunk is requested only after intent and Inspector focus is preserved", async ({
  page,
}) => {
  await page.goto("/?locale=zh-Hant&theme=light");

  const detailRequests: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/src/components/DetailPanel")) {
      detailRequests.push(request.url());
    }
  });

  await expect(
    page.getByRole("heading", { name: "接手總覽" }),
  ).toBeVisible();
  expect(detailRequests).toHaveLength(0);

  await page
    .getByTestId("project-card-1")
    .getByRole("button", { name: /debrief, 執行中/ })
    .click();

  const detail = page.getByRole("dialog", {
    name: "debrief session 詳情",
  });
  await expect(detail).toBeVisible();
  await expect(
    detail.getByRole("button", { name: "關閉詳情" }),
  ).toBeFocused();
  expect(detailRequests).toHaveLength(1);
});

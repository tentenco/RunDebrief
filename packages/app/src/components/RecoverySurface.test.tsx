// @vitest-environment jsdom

import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import i18n, { type AppLocale } from "../i18n";
import { RecoverySurface } from "./RecoverySurface";

const rawSentinel = "RAW_RECOVERY_SURFACE_SENTINEL";

const locales: Array<{
  locale: AppLocale;
  rootTitle: string;
  rootDescription: string;
  reload: string;
  detailTitle: string;
  detailDescription: string;
  retry: string;
  close: string;
}> = [
  {
    locale: "en",
    rootTitle: "Debrief needs to reload",
    rootDescription:
      "This view could not be displayed. Reload Debrief to continue.",
    reload: "Reload Debrief",
    detailTitle: "Session details are unavailable",
    detailDescription:
      "Try loading the details again, or close the panel to continue.",
    retry: "Try Again",
    close: "Close Details",
  },
  {
    locale: "zh-Hant",
    rootTitle: "Debrief 需要重新載入",
    rootDescription: "目前無法顯示這個畫面。重新載入 Debrief 即可繼續。",
    reload: "重新載入 Debrief",
    detailTitle: "無法顯示 Session 詳情",
    detailDescription: "請再試著載入詳情，或關閉面板後繼續。",
    retry: "再試一次",
    close: "關閉詳情",
  },
  {
    locale: "zh-CN",
    rootTitle: "Debrief 需要重新加载",
    rootDescription: "目前无法显示这个画面。重新加载 Debrief 即可继续。",
    reload: "重新加载 Debrief",
    detailTitle: "无法显示 Session 详情",
    detailDescription: "请再次尝试加载详情，或关闭面板后继续。",
    retry: "再试一次",
    close: "关闭详情",
  },
];

describe.each(locales)("RecoverySurface ($locale)", (copy) => {
  it("labels the root alert, focuses Reload, and invokes retry", async () => {
    const onRetry = vi.fn();
    await i18n.changeLanguage(copy.locale);

    render(<RecoverySurface scope="root" onRetry={onRetry} />);

    const heading = screen.getByRole("heading", { name: copy.rootTitle });
    const alert = screen.getByRole("alert");
    const reload = screen.getByRole("button", { name: copy.reload });

    expect(alert).toHaveAttribute("aria-labelledby", heading.id);
    expect(screen.getByText(copy.rootDescription)).toBeInTheDocument();
    expect(reload).toHaveFocus();
    expect(
      screen.queryByRole("button", { name: copy.close }),
    ).not.toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(rawSentinel);

    fireEvent.click(reload);
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it("labels the detail alert, focuses Retry, and invokes both actions", async () => {
    const onRetry = vi.fn();
    const onClose = vi.fn();
    await i18n.changeLanguage(copy.locale);

    render(
      <RecoverySurface
        scope="detail"
        onRetry={onRetry}
        onClose={onClose}
      />,
    );

    const heading = screen.getByRole("heading", {
      name: copy.detailTitle,
    });
    const alert = screen.getByRole("alert");
    const retry = screen.getByRole("button", { name: copy.retry });
    const close = screen.getByRole("button", { name: copy.close });

    expect(alert).toHaveAttribute("aria-labelledby", heading.id);
    expect(screen.getByText(copy.detailDescription)).toBeInTheDocument();
    expect(retry).toHaveFocus();
    expect(document.body).not.toHaveTextContent(rawSentinel);

    fireEvent.click(retry);
    fireEvent.click(close);
    expect(onRetry).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });
});

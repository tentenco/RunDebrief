// @vitest-environment jsdom

import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DetailPanelLoader } from "./DetailPanelLoader";

describe("DetailPanelLoader", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("exposes a localized accessible busy name without trapping focus", () => {
    render(<DetailPanelLoader onClose={vi.fn()} />);

    const dialog = screen.getByRole("dialog", { name: "載入詳情" });
    expect(dialog).toHaveAttribute("aria-busy", "true");
    expect(dialog).toHaveAttribute("aria-modal", "false");
    expect(screen.getByRole("status")).toHaveTextContent("正在載入");
    expect(
      screen.getByRole("button", { name: "關閉詳情" }),
    ).toBeInTheDocument();
  });

  it("renders the English localized fallback", async () => {
    const { changeAppLocale } = await import("../i18n");
    await act(async () => changeAppLocale("en"));
    try {
      render(<DetailPanelLoader onClose={vi.fn()} />);

      expect(
        screen.getByRole("dialog", { name: "Loading details" }),
      ).toBeInTheDocument();
      expect(screen.getByRole("status")).toHaveTextContent("Loading");
    } finally {
      await act(async () => changeAppLocale("zh-Hant"));
    }
  });

  it("closes from the fallback close control", () => {
    const onClose = vi.fn();
    render(<DetailPanelLoader onClose={onClose} />);

    fireEvent.click(
      screen.getByRole("button", { name: "關閉詳情" }),
    );
    expect(onClose).toHaveBeenCalledOnce();
  });
});

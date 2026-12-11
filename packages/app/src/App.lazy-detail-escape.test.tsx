// @vitest-environment jsdom

import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const detailChunk = vi.hoisted(() => ({
  resolve: (): void => undefined,
}));

vi.mock("./components/DetailPanel", () => {
  let resolve!: () => void;
  const pending = new Promise<void>((settle) => {
    resolve = settle;
  });
  detailChunk.resolve = resolve;
  return pending.then(() => ({
    DetailPanel: vi.fn((props: { onClose(): void }) => {
      return (
        <section
          role="dialog"
          aria-label="debrief session 詳情"
          aria-modal="false"
        >
          <button type="button" onClick={props.onClose}>
            關閉詳情
          </button>
          <p>debrief 詳細內容</p>
        </section>
      );
    }),
  }));
});

import { FixtureRepository, TEST_NOW } from "./test/fixtures";

describe("App detail chunk pending close", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.localStorage.setItem("debrief-locale", "zh-Hant");
    vi.resetModules();
    vi.useFakeTimers({ now: TEST_NOW, toFake: ["Date"] });
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 1_280,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("Escape during pending closes and a late resolve cannot reopen or steal focus", async () => {
    const { default: App } = await import("./App");
    const repository = new FixtureRepository();
    render(<App repository={repository} />);
    await screen.findByText("debrief");
    const projectRow = screen.getByRole("button", {
      name: /debrief, 閒置/,
    });

    fireEvent.click(projectRow);
    expect(
      await screen.findByRole("dialog", { name: "載入詳情" }),
    ).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "載入詳情" }),
      ).not.toBeInTheDocument(),
    );

    await act(async () => detailChunk.resolve());

    expect(
      screen.queryByRole("dialog", { name: "debrief session 詳情" }),
    ).not.toBeInTheDocument();
    await waitFor(() => expect(projectRow).toHaveFocus());
  });
});

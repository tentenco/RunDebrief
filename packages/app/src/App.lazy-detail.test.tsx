// @vitest-environment jsdom

import {
  act,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const detailChunk = vi.hoisted(() => ({
  requests: 0,
  resolve: (): void => undefined,
  reject: (_error?: unknown): void => undefined,
}));

vi.mock("./components/DetailPanel", () => {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const pending = new Promise<void>((settle, fail) => {
    resolve = settle;
    reject = fail;
  });
  detailChunk.resolve = resolve;
  detailChunk.reject = reject as (error?: unknown) => void;
  detailChunk.requests += 1;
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

describe("App detail chunk boundary", () => {
  beforeEach(async () => {
    window.localStorage.clear();
    window.localStorage.setItem("debrief-locale", "zh-Hant");
    vi.resetModules();
    vi.useFakeTimers({ now: TEST_NOW, toFake: ["Date"] });
    detailChunk.requests = 0;
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 1_280,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("does not request the detail chunk before detail intent", async () => {
    const { default: App } = await import("./App");
    const repository = new FixtureRepository();
    render(<App repository={repository} />);
    await screen.findByText("debrief");
    expect(detailChunk.requests).toBe(0);
  });

  it("requests exactly one detail chunk on intent and shows the accessible busy fallback", async () => {
    const { default: App } = await import("./App");
    const repository = new FixtureRepository();
    render(<App repository={repository} />);
    await screen.findByText("debrief");

    fireEvent.click(
      screen.getByRole("button", { name: /debrief, 閒置/ }),
    );

    expect(
      await screen.findByRole("dialog", { name: "載入詳情" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("正在載入");
    expect(detailChunk.requests).toBe(1);

    await act(async () => detailChunk.resolve());
    expect(
      await screen.findByRole("dialog", {
        name: "debrief session 詳情",
      }),
    ).toBeInTheDocument();
    expect(detailChunk.requests).toBe(1);
  });
});

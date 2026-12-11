// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useProgressiveList } from "./use-progressive-list";

describe("useProgressiveList", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows a bounded first batch and completes the exact result", () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useProgressiveList(194, "all"));

    expect(result.current.visibleCount).toBe(24);
    expect(result.current.complete).toBe(false);

    for (let batch = 0; batch < 12; batch += 1) {
      act(() => vi.runOnlyPendingTimers());
    }

    expect(result.current.visibleCount).toBe(194);
    expect(result.current.complete).toBe(true);
  });

  it("resets synchronously for a new result and reveals keyboard targets", () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook(
      ({ total, resetKey }) => useProgressiveList(total, resetKey),
      { initialProps: { total: 194, resetKey: "all" } },
    );

    act(() => result.current.revealThrough(193));
    expect(result.current.visibleCount).toBe(194);

    rerender({ total: 12, resetKey: "pinned" });
    expect(result.current.visibleCount).toBe(12);

    rerender({ total: 194, resetKey: "all-again" });
    expect(result.current.visibleCount).toBe(24);
    act(() => result.current.revealThrough(80));
    expect(result.current.visibleCount).toBe(81);
  });
});

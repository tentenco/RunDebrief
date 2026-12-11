// @vitest-environment jsdom

import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FixtureRepository,
  usageDashboardFixture,
} from "../test/fixtures";
import { useUsageDashboard } from "./use-usage-dashboard";

afterEach(() => vi.useRealTimers());

describe("useUsageDashboard", () => {
  it("loads only when the Usage destination becomes active", async () => {
    const repository = new FixtureRepository();
    const { result, rerender } = renderHook(
      ({ enabled }) => useUsageDashboard(repository, enabled),
      { initialProps: { enabled: false } },
    );

    expect(repository.usageDashboardLoads).toBe(0);
    rerender({ enabled: true });
    await waitFor(() => expect(result.current.snapshot).not.toBeNull());
    expect(repository.usageDashboardLoads).toBe(1);
  });

  it("contains errors and can retry", async () => {
    const repository = new FixtureRepository();
    repository.loadUsageDashboard = async () => {
      throw new Error("usage query unavailable");
    };
    const { result } = renderHook(() =>
      useUsageDashboard(repository, true),
    );

    await waitFor(() =>
      expect(result.current.error).toBe("usage query unavailable"),
    );
    repository.loadUsageDashboard = async () =>
      usageDashboardFixture({ supported: false });
    await act(async () => {
      expect(await result.current.refresh()).toBe(true);
    });

    expect(result.current.error).toBeNull();
    expect(result.current.snapshot?.supported).toBe(false);
  });

  it("ignores stale completions after unmount and across repository switches", async () => {
    let resolveFirst!: (value: ReturnType<typeof usageDashboardFixture>) => void;
    const firstRepo = new FixtureRepository();
    const firstSnapshot = usageDashboardFixture({ loadedAt: "2026-08-01T00:00:00.000Z" });
    firstRepo.loadUsageDashboard = () =>
      new Promise((resolve) => {
        resolveFirst = resolve;
      });

    const secondRepo = new FixtureRepository();
    const secondSnapshot = usageDashboardFixture({ loadedAt: "2026-08-02T00:00:00.000Z" });
    secondRepo.loadUsageDashboard = async () => secondSnapshot;

    const { result, rerender, unmount } = renderHook(
      ({ repo }) => useUsageDashboard(repo, true),
      { initialProps: { repo: firstRepo } },
    );

    rerender({ repo: secondRepo });
    await waitFor(() =>
      expect(result.current.snapshot?.loadedAt).toBe(secondSnapshot.loadedAt),
    );

    await act(async () => {
      resolveFirst(firstSnapshot);
      await Promise.resolve();
    });
    expect(result.current.snapshot?.loadedAt).toBe(secondSnapshot.loadedAt);

    let resolveUnmount!: (value: ReturnType<typeof usageDashboardFixture>) => void;
    secondRepo.loadUsageDashboard = () =>
      new Promise((resolve) => {
        resolveUnmount = resolve;
      });
    const pending = result.current.refresh();
    unmount();
    resolveUnmount(firstSnapshot);
    expect(await pending).toBe(false);
  });

  it("retries automatically on revisit after an error and refreshes after cooldown", async () => {
    vi.useFakeTimers();
    const repository = new FixtureRepository();
    const originalLoad = repository.loadUsageDashboard.bind(repository);
    let fail = true;
    repository.loadUsageDashboard = vi.fn(async () => {
      if (fail) throw new Error("temporary failure");
      return originalLoad();
    });

    const { result, rerender, unmount } = renderHook(
      ({ enabled }) => useUsageDashboard(repository, enabled),
      { initialProps: { enabled: true } },
    );
    await act(async () => {
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });
    expect(result.current.error).toBe("temporary failure");
    expect(repository.loadUsageDashboard).toHaveBeenCalledTimes(1);

    // Leave Usage and revisit -> automatically retries after prior error
    fail = false;
    rerender({ enabled: false });
    rerender({ enabled: true });
    await act(async () => {
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });
    expect(result.current.error).toBeNull();
    expect(result.current.snapshot).not.toBeNull();
    expect(repository.loadUsageDashboard).toHaveBeenCalledTimes(2);

    // Immediate revisit within cooldown does not trigger a duplicate fetch
    rerender({ enabled: false });
    rerender({ enabled: true });
    await act(async () => {
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });
    expect(repository.loadUsageDashboard).toHaveBeenCalledTimes(2);

    // Revisit after 30s cooldown refreshes fresh data
    await act(async () => {
      await vi.advanceTimersByTimeAsync(31_000);
    });
    rerender({ enabled: false });
    rerender({ enabled: true });
    await act(async () => {
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });
    expect(repository.loadUsageDashboard).toHaveBeenCalledTimes(3);
    unmount();
  });
});

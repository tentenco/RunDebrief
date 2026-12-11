// @vitest-environment jsdom

import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { FixtureRepository } from "../test/fixtures";
import { useAccountOverview } from "./use-account-overview";

describe("useAccountOverview", () => {
  it("loads only when enabled and reuses the current request", async () => {
    const repository = new FixtureRepository();
    const { result, rerender } = renderHook(
      ({ enabled }) => useAccountOverview(repository, enabled),
      { initialProps: { enabled: false } },
    );
    expect(repository.accountOverviewLoads).toBe(0);
    rerender({ enabled: true });
    await waitFor(() => expect(result.current.snapshot).not.toBeNull());
    expect(repository.accountOverviewLoads).toBe(1);
    await act(async () => {
      await Promise.all([result.current.refresh(), result.current.refresh()]);
    });
    expect(repository.accountOverviewLoads).toBe(2);
  });

  it("contains source errors without losing a prior snapshot", async () => {
    const repository = new FixtureRepository();
    const { result } = renderHook(() => useAccountOverview(repository, true));
    await waitFor(() => expect(result.current.snapshot).not.toBeNull());
    repository.loadAccountOverview = async () => {
      throw new Error("fixture source unavailable");
    };
    await act(async () => {
      expect(await result.current.refresh()).toBe(false);
    });
    expect(result.current.snapshot).not.toBeNull();
    expect(result.current.error).toBe("fixture source unavailable");
  });

  it("ignores stale completions after unmount and across repository switches", async () => {
    let resolveFirst!: (value: Awaited<ReturnType<FixtureRepository["loadAccountOverview"]>>) => void;
    const firstRepo = new FixtureRepository();
    const firstSnapshot = await firstRepo.loadAccountOverview();
    firstRepo.loadAccountOverview = () =>
      new Promise((resolve) => {
        resolveFirst = resolve;
      });

    const secondRepo = new FixtureRepository();
    const secondSnapshot = {
      ...firstSnapshot,
      loadedAtEpochSeconds: firstSnapshot.loadedAtEpochSeconds + 999,
    };
    secondRepo.loadAccountOverview = async () => secondSnapshot;

    const { result, rerender, unmount } = renderHook(
      ({ repo }) => useAccountOverview(repo, true),
      { initialProps: { repo: firstRepo } },
    );

    rerender({ repo: secondRepo });
    await waitFor(() =>
      expect(result.current.snapshot?.loadedAtEpochSeconds).toBe(
        secondSnapshot.loadedAtEpochSeconds,
      ),
    );

    await act(async () => {
      resolveFirst(firstSnapshot);
      await Promise.resolve();
    });
    expect(result.current.snapshot?.loadedAtEpochSeconds).toBe(
      secondSnapshot.loadedAtEpochSeconds,
    );

    let resolveUnmount!: (value: typeof firstSnapshot) => void;
    secondRepo.loadAccountOverview = () =>
      new Promise((resolve) => {
        resolveUnmount = resolve;
      });
    const pending = result.current.refresh();
    unmount();
    resolveUnmount(firstSnapshot);
    expect(await pending).toBe(false);
  });
});

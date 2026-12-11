// @vitest-environment jsdom

import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FixtureRepository,
  projectFixture,
  turnLogFixture,
} from "../test/fixtures";
import type { Project, ProjectDetail, SessionTurnLogPage } from "../types";
import { TurnLogPageError } from "../lib/turn-log-pages";
import { useDashboard } from "./use-dashboard";

afterEach(() => vi.useRealTimers());

describe("useDashboard revision refresh", () => {
  it("uses revision-only unchanged polls without replacing successful state", async () => {
    vi.useFakeTimers();
    const repository = new FixtureRepository();
    const { result, unmount } = renderHook(() => useDashboard(repository));
    await flushHook();
    const snapshot = result.current.snapshot;
    expect(snapshot).not.toBeNull();
    expect(repository.snapshotLoads).toBe(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    await flushHook();

    expect(repository.snapshotLoads).toBe(1);
    expect(result.current.snapshot).toBe(snapshot);
    expect(result.current.snapshot?.loadedAt).toBe(snapshot?.loadedAt);
    expect(repository.revisionLoads).toBe(4);
    unmount();
  });

  it("runs one overview and one scoped detail on a changed selected-project poll", async () => {
    vi.useFakeTimers();
    const repository = new FixtureRepository();
    const { result, unmount } = renderHook(() => useDashboard(repository));
    await flushHook();
    await act(async () => result.current.selectProject(1));
    repository.snapshotLoads = 0;
    repository.detailLoads = [];
    repository.revisionLoads = 0;
    repository.revision += 1;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    await flushHook();

    expect(repository.snapshotLoads).toBe(1);
    expect(repository.detailLoads).toEqual([1]);
    expect(repository.revisionLoads).toBe(2);
    unmount();
  });

  it("follows up immediately when the revision changes during a read", async () => {
    vi.useFakeTimers();
    const repository = new FixtureRepository();
    const { result, unmount } = renderHook(() => useDashboard(repository));
    await flushHook();
    const firstRead = deferred<ReturnType<FixtureRepository["loadSnapshot"]> extends Promise<infer T> ? T : never>();
    const original = repository.loadSnapshot.bind(repository);
    repository.loadSnapshot = vi
      .fn()
      .mockImplementationOnce(() => firstRead.promise)
      .mockImplementation(() => original());
    repository.revision += 1;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    await flushHook();
    repository.revision += 1;
    await act(async () => {
      firstRead.resolve({
        projects: [projectFixture({ name: "during-read" })],
        loadedAt: "2026-08-06T02:00:00.000Z",
      });
      await flushMicrotasks();
    });

    expect(repository.loadSnapshot).toHaveBeenCalledTimes(2);
    expect(result.current.snapshot?.projects[0]?.name).toBe("debrief");
    unmount();
  });

  it("falls back to materialized refresh when the observer fails", async () => {
    const repository = new FixtureRepository();
    const { result } = renderHook(() => useDashboard(repository));
    await waitFor(() => expect(result.current.snapshot).not.toBeNull());
    const previousLoads = repository.snapshotLoads;
    repository.loadIndexRevision = vi.fn().mockRejectedValue(new Error("observer unavailable"));

    await act(async () => {
      await result.current.refresh();
    });

    expect(repository.snapshotLoads).toBe(previousLoads + 1);
    expect(result.current.snapshot?.projects[0]?.name).toBe("debrief");
    expect(result.current.error).toBeNull();
  });

  it("retains coherent prior overview and detail when a selected detail refresh fails", async () => {
    const repository = new FixtureRepository();
    const { result } = renderHook(() => useDashboard(repository));
    await waitFor(() => expect(result.current.snapshot).not.toBeNull());
    await act(async () => result.current.selectProject(1));
    const snapshot = result.current.snapshot;
    const detail = result.current.detail;
    repository.revision += 1;
    repository.loadProjectDetail = vi.fn().mockRejectedValue(new Error("detail unavailable"));

    await act(async () => {
      await result.current.refresh();
    });

    expect(result.current.snapshot).toBe(snapshot);
    expect(result.current.detail).toBe(detail);
    expect(result.current.error).toBe("無法更新專案詳情。既有資料已保留，請再試一次。");
  });

  it("forces a post-mutation read even when the revision token stays stale", async () => {
    const repository = new FixtureRepository();
    const { result } = renderHook(() => useDashboard(repository));
    await waitFor(() => expect(result.current.snapshot).not.toBeNull());
    const previousLoads = repository.snapshotLoads;
    repository.updateProject = vi.fn(async (projectId, patch) => {
      repository.projects = repository.projects.map((project) =>
        project.id === projectId ? { ...project, ...patch } : project,
      );
    });

    let updated: boolean | undefined;
    await act(async () => {
      updated = await result.current.updateProject(1, { name: "forced" });
    });

    expect(updated).toBe(true);
    expect(repository.snapshotLoads).toBe(previousLoads + 1);
    expect(result.current.snapshot?.projects[0]?.name).toBe("forced");
    expect(result.current.busy).toBeNull();
    expect(result.current.error).toBeNull();
  });

  it("returns false and cleans up when a project write fails", async () => {
    const repository = new FixtureRepository();
    const { result } = renderHook(() => useDashboard(repository));
    await waitFor(() => expect(result.current.snapshot).not.toBeNull());
    const previousLoads = repository.snapshotLoads;
    repository.updateProject = vi
      .fn()
      .mockRejectedValue(new Error("project write failed"));

    let updated: boolean | undefined;
    await act(async () => {
      updated = await result.current.updateProject(1, { name: "rejected" });
    });

    expect(updated).toBe(false);
    expect(repository.updateProject).toHaveBeenCalledTimes(1);
    expect(repository.snapshotLoads).toBe(previousLoads);
    expect(result.current.busy).toBeNull();
    expect(result.current.error).toBe("無法儲存專案變更。請確認內容後再試一次。");
  });

  it("returns false when the forced project refresh fails after the write", async () => {
    const repository = new FixtureRepository();
    const { result } = renderHook(() => useDashboard(repository));
    await waitFor(() => expect(result.current.snapshot).not.toBeNull());
    repository.loadSnapshot = vi
      .fn()
      .mockRejectedValue(new Error("project refresh failed"));

    let updated: boolean | undefined;
    await act(async () => {
      updated = await result.current.updateProject(1, { name: "written" });
    });

    expect(updated).toBe(false);
    expect(repository.patches).toEqual([
      { projectId: 1, patch: { name: "written" } },
    ]);
    expect(result.current.busy).toBeNull();
    expect(result.current.error).toBe("無法更新專案總覽。既有資料已保留，請再試一次。");
  });
});

describe("useDashboard acknowledgement mutations", () => {
  it("returns true after the acknowledgement write and forced refresh succeed", async () => {
    const repository = new FixtureRepository();
    const { result } = renderHook(() => useDashboard(repository));
    await waitFor(() => expect(result.current.snapshot).not.toBeNull());
    const previousLoads = repository.snapshotLoads;

    let acknowledged: boolean | undefined;
    await act(async () => {
      acknowledged = await result.current.acknowledge(110);
    });

    expect(acknowledged).toBe(true);
    expect(repository.acknowledged).toEqual([110]);
    expect(repository.snapshotLoads).toBe(previousLoads + 1);
    expect(result.current.busy).toBeNull();
    expect(result.current.error).toBeNull();
  });

  it("returns false and cleans up when the acknowledgement write fails", async () => {
    const repository = new FixtureRepository();
    const { result } = renderHook(() => useDashboard(repository));
    await waitFor(() => expect(result.current.snapshot).not.toBeNull());
    const previousLoads = repository.snapshotLoads;
    repository.setAcknowledged = vi
      .fn()
      .mockRejectedValue(new Error("acknowledgement failed"));

    let acknowledged: boolean | undefined;
    await act(async () => {
      acknowledged = await result.current.acknowledge(110);
    });

    expect(acknowledged).toBe(false);
    expect(repository.setAcknowledged).toHaveBeenCalledTimes(1);
    expect(repository.snapshotLoads).toBe(previousLoads);
    expect(result.current.busy).toBeNull();
    expect(result.current.error).toBe("無法標記為已處理。請再試一次。");
  });

  it("rejects an immediate duplicate without a second write or early cleanup", async () => {
    const repository = new FixtureRepository();
    const write = deferred<void>();
    repository.setAcknowledged = vi.fn(() => write.promise);
    const { result } = renderHook(() => useDashboard(repository));
    await waitFor(() => expect(result.current.snapshot).not.toBeNull());

    let primary!: Promise<boolean>;
    let duplicate!: Promise<boolean>;
    act(() => {
      primary = result.current.acknowledge(110);
      duplicate = result.current.acknowledge(110);
    });

    expect(repository.setAcknowledged).toHaveBeenCalledTimes(1);
    expect(result.current.busy).toBe("summary:110");
    await expect(duplicate).resolves.toBe(false);
    expect(result.current.busy).toBe("summary:110");
    expect(result.current.error).toBeNull();

    await act(async () => {
      write.resolve();
      await expect(primary).resolves.toBe(true);
    });

    expect(repository.setAcknowledged).toHaveBeenCalledTimes(1);
    expect(result.current.busy).toBeNull();
    expect(result.current.error).toBeNull();
  });
});

describe("useDashboard selection races", () => {
  it("rejects old detail when selection changes during the deferred post-read revision", async () => {
    const first = projectFixture();
    const second = projectWithSession(2, 20, "second");
    const repository = new FixtureRepository([first, second]);
    const { result } = renderHook(() => useDashboard(repository));
    await waitFor(() => expect(result.current.snapshot).not.toBeNull());
    await act(async () => result.current.selectProject(1));

    const postReadRevision = deferred<string>();
    let revisionCalls = 0;
    repository.loadIndexRevision = vi.fn(() => {
      revisionCalls += 1;
      return revisionCalls === 1
        ? Promise.resolve("fixture:2")
        : postReadRevision.promise;
    });
    repository.loadProjectDetail = vi.fn(async (projectId: number) =>
      detailFor(projectId === 1 ? first : second),
    );

    let refresh!: Promise<boolean>;
    act(() => {
      refresh = result.current.refresh();
    });
    await waitFor(() =>
      expect(repository.loadIndexRevision).toHaveBeenCalledTimes(2),
    );
    await act(async () => result.current.selectProject(2));
    expect(result.current.detail?.project.id).toBe(2);

    await act(async () => {
      postReadRevision.resolve("fixture:2");
      await refresh;
    });

    expect(result.current.selectedProjectId).toBe(2);
    expect(result.current.detail?.project.id).toBe(2);
    expect(result.current.error).toBeNull();
  });

  it("allows only the latest A-to-B selection to commit detail", async () => {
    const first = projectFixture();
    const second = projectWithSession(2, 20, "second");
    const repository = new FixtureRepository([first, second]);
    const a = deferred<ProjectDetail>();
    const b = deferred<ProjectDetail>();
    repository.loadProjectDetail = vi.fn((projectId: number) =>
      projectId === 1 ? a.promise : b.promise,
    );
    const { result } = renderHook(() => useDashboard(repository));
    await waitFor(() => expect(result.current.snapshot).not.toBeNull());

    let selectA!: Promise<boolean>;
    let selectB!: Promise<boolean>;
    act(() => {
      selectA = result.current.selectProject(1);
      selectB = result.current.selectProject(2);
    });
    await act(async () => {
      b.resolve(detailFor(second));
      await selectB;
    });
    expect(result.current.detail?.project.id).toBe(2);
    await act(async () => {
      a.resolve(detailFor(first));
      await selectA;
    });
    expect(result.current.selectedProjectId).toBe(2);
    expect(result.current.detail?.project.id).toBe(2);
  });

  it("invalidates a pending detail commit when Close clears selection", async () => {
    const repository = new FixtureRepository();
    const pending = deferred<ProjectDetail>();
    repository.loadProjectDetail = vi.fn(() => pending.promise);
    const { result } = renderHook(() => useDashboard(repository));
    await waitFor(() => expect(result.current.snapshot).not.toBeNull());

    let selection!: Promise<boolean>;
    act(() => {
      selection = result.current.selectProject(1);
    });
    await act(async () => result.current.selectProject(null));
    await act(async () => {
      pending.resolve(detailFor(repository.projects[0]!));
      await selection;
    });

    expect(result.current.selectedProjectId).toBeNull();
    expect(result.current.detail).toBeNull();
    expect(result.current.busy).toBeNull();
  });
});

describe("useDashboard conversation freshness", () => {
  it("forced workspace refresh reads the same selected session again and keeps other cache entries", async () => {
    const repository = new FixtureRepository();
    const { result } = renderHook(() => useDashboard(repository));
    await waitFor(() => expect(result.current.snapshot).not.toBeNull());
    await act(async () => result.current.selectProject(1));
    await act(async () => result.current.loadTurnLog(9));
    repository.turnLogs.set(10, turnLogFixture(10, { totalTurns: 2 }));
    await act(async () => { await result.current.refresh(); });
    await waitFor(() => expect(result.current.turnLogs.get(10)?.page?.totalTurns).toBe(2));
    expect(repository.turnLogLoads).toEqual([10, 9, 10]);
  });

  it("retains readable content during a forced reload and its safe failure", async () => {
    const repository = new FixtureRepository();
    const { result } = renderHook(() => useDashboard(repository));
    await waitFor(() => expect(result.current.snapshot).not.toBeNull());
    await act(async () => result.current.loadTurnLog(10));
    const previous = result.current.turnLogs.get(10)?.page;
    const pending = deferred<SessionTurnLogPage>();
    repository.loadSessionTurnLog = vi.fn(() => pending.promise);
    let reload!: Promise<void>;
    act(() => { reload = result.current.loadTurnLog(10, { force: true }); });
    expect(result.current.turnLogs.get(10)?.page).toBe(previous);
    expect(result.current.turnLogs.get(10)?.refreshing).toBe(true);
    await act(async () => { pending.reject(new Error("PRIVATE_TRANSCRIPT_ERROR")); await reload; });
    expect(result.current.turnLogs.get(10)?.page).toBe(previous);
    expect(result.current.turnLogs.get(10)?.error).toBe("無法重新載入對話。已保留上次讀取的內容，請再試一次。");
  });
});

describe("useDashboard conversation refresh isolation", () => {
  it("rereads only changed source metadata and ignores unchanged polling and project edits", async () => {
    vi.useFakeTimers();
    const repository = new FixtureRepository();
    const { result, unmount } = renderHook(() => useDashboard(repository));
    await flushHook();
    await act(async () => result.current.selectProject(1));
    await flushHook();
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(repository.turnLogLoads).toEqual([10]);
    await act(async () => { await result.current.updateProject(1, { name: "renamed" }); });
    expect(repository.turnLogLoads).toEqual([10]);
    await act(async () => { await result.current.acknowledge(110); });
    expect(repository.turnLogLoads).toEqual([10]);
    repository.projects[0]!.latestSession!.endedAt = "2026-09-05T00:00:00.000Z";
    repository.revision += 1;
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    await flushHook();
    expect(repository.turnLogLoads).toEqual([10, 10]);
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(repository.turnLogLoads).toEqual([10, 10]);
    unmount();
  });

  it("deduplicates forced reloads including an empty cached page", async () => {
    const repository = new FixtureRepository();
    repository.turnLogs.set(10, turnLogFixture(10, { turns: [], totalTurns: 0 }));
    const { result } = renderHook(() => useDashboard(repository));
    await waitFor(() => expect(result.current.snapshot).not.toBeNull());
    await act(async () => result.current.loadTurnLog(10));
    const pending = deferred<SessionTurnLogPage>();
    repository.loadSessionTurnLog = vi.fn(() => pending.promise);
    let first!: Promise<void>;
    let second!: Promise<void>;
    act(() => {
      first = result.current.loadTurnLog(10, { force: true });
      second = result.current.loadTurnLog(10, { force: true });
    });
    expect(repository.loadSessionTurnLog).toHaveBeenCalledOnce();
    expect(result.current.turnLogs.get(10)?.page?.turns).toEqual([]);
    expect(result.current.turnLogs.get(10)?.refreshing).toBe(true);
    await act(async () => { pending.resolve(turnLogFixture(10)); await Promise.all([first, second]); });
    expect(result.current.turnLogs.get(10)?.page?.turns).toHaveLength(1);
    expect(result.current.turnLogs.get(10)?.refreshing).toBe(false);
  });

  it("rejects stale in-flight source metadata and follows with one read of the new revision", async () => {
    vi.useFakeTimers();
    const repository = new FixtureRepository();
    const pending = deferred<SessionTurnLogPage>();
    repository.loadSessionTurnLog = vi.fn().mockImplementationOnce(() => pending.promise).mockResolvedValue(turnLogFixture(10, { totalTurns: 3 }));
    const { result, unmount } = renderHook(() => useDashboard(repository));
    await flushHook();
    await act(async () => result.current.selectProject(1));
    repository.projects[0]!.latestSession!.endedAt = "2026-09-05T01:00:00.000Z";
    repository.revision += 1;
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(repository.loadSessionTurnLog).toHaveBeenCalledOnce();
    await act(async () => { pending.resolve(turnLogFixture(10, { totalTurns: 2 })); await flushMicrotasks(); });
    expect(repository.loadSessionTurnLog).toHaveBeenCalledTimes(2);
    expect(result.current.turnLogs.get(10)?.page?.totalTurns).toBe(3);
    unmount();
  });

  it("finishes a changed older-session reload when a different session becomes latest", async () => {
    const repository = new FixtureRepository();
    const { result } = renderHook(() => useDashboard(repository));
    await waitFor(() => expect(result.current.snapshot).not.toBeNull());
    await act(async () => result.current.selectProject(1));
    await waitFor(() => expect(result.current.turnLogs.get(10)?.status).toBe("ready"));
    const previous = result.current.turnLogs.get(10)?.page;
    const pending = deferred<SessionTurnLogPage>();
    repository.loadSessionTurnLog = vi.fn()
      .mockImplementationOnce(() => pending.promise)
      .mockImplementation(async (sessionId: number) => turnLogFixture(sessionId, { totalTurns: sessionId === 10 ? 3 : 1 }));
    let reload!: Promise<void>;
    act(() => { reload = result.current.loadTurnLog(10, { force: true }); });
    const older = { ...repository.projects[0]!.latestSession!, endedAt: "2026-09-05T01:00:00.000Z" };
    const latest = { ...older, id: 20 };
    const project = { ...repository.projects[0]!, latestSession: latest };
    repository.projects = [project];
    repository.loadProjectDetail = vi.fn(async () => ({ project, sessions: [latest, older] }));
    await act(async () => { await result.current.refresh(); });
    expect(vi.mocked(repository.loadSessionTurnLog).mock.calls.map(([id]) => id)).toEqual([10, 20]);
    expect(result.current.turnLogs.get(10)?.page).toBe(previous);
    await act(async () => { pending.resolve(turnLogFixture(10, { totalTurns: 99 })); await reload; });
    await waitFor(() => expect(result.current.turnLogs.get(10)?.refreshing).toBe(false));
    expect(result.current.turnLogs.get(10)?.page?.totalTurns).toBe(3);
    expect(result.current.turnLogs.get(10)?.error).toBeNull();
    expect(vi.mocked(repository.loadSessionTurnLog).mock.calls.map(([id]) => id)).toEqual([10, 20, 10]);
  });

  it("bounds repeated source changes to one follow-up and restores manual retry", async () => {
    const repository = new FixtureRepository();
    const { result } = renderHook(() => useDashboard(repository));
    await waitFor(() => expect(result.current.snapshot).not.toBeNull());
    await act(async () => result.current.selectProject(1));
    await waitFor(() => expect(result.current.turnLogs.get(10)?.status).toBe("ready"));
    const previous = result.current.turnLogs.get(10)?.page;
    const first = deferred<SessionTurnLogPage>();
    const second = deferred<SessionTurnLogPage>();
    repository.loadSessionTurnLog = vi.fn().mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise).mockResolvedValue(turnLogFixture(10, { totalTurns: 5 }));
    let reload!: Promise<void>;
    act(() => { reload = result.current.loadTurnLog(10, { force: true }); });
    const nextDetail = detailFor(repository.projects[0]!);
    repository.loadProjectDetail = vi.fn(async () => structuredClone(nextDetail));
    nextDetail.sessions[0]!.endedAt = "2026-09-05T01:00:00.000Z";
    await act(async () => { await result.current.refresh(); });
    await act(async () => { first.resolve(turnLogFixture(10, { totalTurns: 99 })); await flushMicrotasks(); });
    expect(repository.loadSessionTurnLog).toHaveBeenCalledTimes(2);
    nextDetail.sessions[0]!.endedAt = "2026-09-05T02:00:00.000Z";
    await act(async () => { await result.current.refresh(); });
    await act(async () => { second.resolve(turnLogFixture(10, { totalTurns: 100 })); await reload; });
    expect(repository.loadSessionTurnLog).toHaveBeenCalledTimes(2);
    expect(result.current.turnLogs.get(10)?.refreshing).toBe(false);
    expect(result.current.turnLogs.get(10)?.page).toBe(previous);
    expect(result.current.turnLogs.get(10)?.error).toContain("已保留上次讀取");
    await act(async () => result.current.loadTurnLog(10, { force: true }));
    expect(repository.loadSessionTurnLog).toHaveBeenCalledTimes(3);
    expect(result.current.turnLogs.get(10)?.page?.totalTurns).toBe(5);
    expect(result.current.turnLogs.get(10)?.error).toBeNull();
  });

  it("rejects a mismatched session page and leaves the previous readable page intact", async () => {
    const repository = new FixtureRepository();
    const { result } = renderHook(() => useDashboard(repository));
    await waitFor(() => expect(result.current.snapshot).not.toBeNull());
    await act(async () => result.current.loadTurnLog(10));
    const previous = result.current.turnLogs.get(10)?.page;
    repository.loadSessionTurnLog = vi.fn().mockResolvedValue(turnLogFixture(99));
    await act(async () => result.current.loadTurnLog(10, { force: true }));
    expect(result.current.turnLogs.get(10)?.page).toBe(previous);
    expect(result.current.turnLogs.get(10)?.error).toContain("已保留上次讀取");
  });

  it("prevents old repository reads and callbacks from populating the replacement cache", async () => {
    const repository = new FixtureRepository();
    const replacement = new FixtureRepository([projectFixture({ name: "replacement" })]);
    const pending = deferred<SessionTurnLogPage>();
    repository.loadSessionTurnLog = vi.fn(() => pending.promise);
    const { result, rerender } = renderHook(({ source }) => useDashboard(source), { initialProps: { source: repository } });
    await waitFor(() => expect(result.current.snapshot).not.toBeNull());
    const oldLoad = result.current.loadTurnLog;
    let oldRequest!: Promise<void>;
    act(() => { oldRequest = oldLoad(10); });
    rerender({ source: replacement });
    await waitFor(() => expect(result.current.snapshot?.projects[0]?.name).toBe("replacement"));
    await act(async () => { await result.current.loadTurnLog(10); });
    const replacementPage = result.current.turnLogs.get(10)?.page;
    await act(async () => { pending.resolve(turnLogFixture(10, { totalTurns: 99 })); await oldRequest; await oldLoad(33); });
    expect(result.current.turnLogs.get(10)?.page).toBe(replacementPage);
    expect(repository.loadSessionTurnLog).toHaveBeenCalledOnce();
    expect(result.current.turnLogs.has(33)).toBe(false);
  });

  it("does not restart queued refreshes or reads after unmount", async () => {
    vi.useFakeTimers();
    const repository = new FixtureRepository();
    const { result, unmount } = renderHook(() => useDashboard(repository));
    await flushHook();
    const pending = deferred<Awaited<ReturnType<FixtureRepository["loadSnapshot"]>>>();
    repository.loadSnapshot = vi.fn(() => pending.promise);
    let first!: Promise<boolean>;
    let second!: Promise<boolean>;
    act(() => { first = result.current.refresh(); second = result.current.refresh(); });
    await flushHook();
    const oldLoad = result.current.loadTurnLog;
    const oldRefresh = result.current.refresh;
    unmount();
    await act(async () => {
      pending.resolve({ projects: [], loadedAt: "2026-09-05" });
      await Promise.all([first, second]);
      await oldLoad(10);
      await oldRefresh();
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(repository.loadSnapshot).toHaveBeenCalledOnce();
    expect(repository.turnLogLoads).toEqual([]);
  });

  it("contains a synchronous source throw and allows an explicit retry", async () => {
    const repository = new FixtureRepository();
    repository.loadSessionTurnLog = vi.fn(() => { throw new Error("SYNC_PRIVATE_SOURCE_FAILURE"); });
    const { result } = renderHook(() => useDashboard(repository));
    await waitFor(() => expect(result.current.snapshot).not.toBeNull());
    await act(async () => result.current.loadTurnLog(10));
    expect(result.current.turnLogs.get(10)?.status).toBe("error");
    expect(result.current.turnLogs.get(10)?.error).toBe("無法讀取原始對話。請再試一次。");
    repository.loadSessionTurnLog = vi.fn().mockResolvedValue(turnLogFixture(10));
    await act(async () => result.current.loadTurnLog(10));
    expect(result.current.turnLogs.get(10)?.status).toBe("ready");
  });

  it("does not interpret native text as a trusted internal timeout", async () => {
    const repository = new FixtureRepository();
    repository.loadSnapshot = vi.fn().mockRejectedValue(new Error("本機索引在 5 秒內沒有回應。既有資料已保留，請再試一次。"));
    const { result } = renderHook(() => useDashboard(repository));
    await waitFor(() => expect(result.current.error).not.toBeNull());
    expect(result.current.error).toBe("無法更新專案總覽。既有資料已保留，請再試一次。");
  });
});

describe("useDashboard turn-log LRU", () => {
  it("reuses ready and in-flight entries across projects", async () => {
    const first = projectFixture();
    const second = projectWithSession(2, 20, "second");
    const repository = new FixtureRepository([first, second]);
    const pending = deferred<SessionTurnLogPage>();
    repository.loadSessionTurnLog = vi.fn((sessionId: number) =>
      sessionId === 10 ? pending.promise : Promise.resolve(turnLogFixture(sessionId)),
    );
    const { result } = renderHook(() => useDashboard(repository));
    await waitFor(() => expect(result.current.snapshot).not.toBeNull());

    let firstRequest!: Promise<void>;
    let duplicate!: Promise<void>;
    act(() => {
      firstRequest = result.current.loadTurnLog(10);
      duplicate = result.current.loadTurnLog(10);
    });
    expect(repository.loadSessionTurnLog).toHaveBeenCalledTimes(1);
    await act(async () => {
      pending.resolve(turnLogFixture(10));
      await Promise.all([firstRequest, duplicate]);
    });

    await act(async () => result.current.selectProject(2));
    await act(async () => result.current.selectProject(1));
    expect(repository.loadSessionTurnLog).toHaveBeenCalledTimes(2);
    expect(result.current.turnLogs.get(10)?.status).toBe("ready");
    expect(result.current.turnLogs.get(20)?.status).toBe("ready");
  });

  it("promotes cache hits and evicts the exact least-recently-used sixth entry", async () => {
    const repository = new FixtureRepository();
    const { result } = renderHook(() => useDashboard(repository));
    await waitFor(() => expect(result.current.snapshot).not.toBeNull());

    for (const sessionId of [1, 2, 3, 4, 5]) {
      await act(async () => result.current.loadTurnLog(sessionId));
    }
    await act(async () => result.current.loadTurnLog(1));
    await act(async () => result.current.loadTurnLog(6));

    expect(repository.turnLogLoads).toEqual([1, 2, 3, 4, 5, 6]);
    expect([...result.current.turnLogs.keys()]).toEqual([3, 4, 5, 1, 6]);
  });

  it("does not let a late evicted in-flight entry re-enter the LRU", async () => {
    const repository = new FixtureRepository();
    const evicted = deferred<SessionTurnLogPage>();
    repository.loadSessionTurnLog = vi.fn((sessionId: number) =>
      sessionId === 1
        ? evicted.promise
        : Promise.resolve(turnLogFixture(sessionId)),
    );
    const { result } = renderHook(() => useDashboard(repository));
    await waitFor(() => expect(result.current.snapshot).not.toBeNull());

    let evictedRequest!: Promise<void>;
    act(() => {
      evictedRequest = result.current.loadTurnLog(1);
    });
    for (const sessionId of [2, 3, 4, 5, 6]) {
      await act(async () => result.current.loadTurnLog(sessionId));
    }
    expect([...result.current.turnLogs.keys()]).toEqual([2, 3, 4, 5, 6]);

    await act(async () => {
      evicted.resolve(turnLogFixture(1));
      await evictedRequest;
    });

    expect([...result.current.turnLogs.keys()]).toEqual([2, 3, 4, 5, 6]);
    expect(result.current.turnLogs.has(1)).toBe(false);
    expect(repository.loadSessionTurnLog).toHaveBeenCalledTimes(6);
  });

  it("allows an error entry to retry", async () => {
    const repository = new FixtureRepository();
    repository.loadSessionTurnLog = vi
      .fn()
      .mockRejectedValueOnce(new Error("temporary"))
      .mockResolvedValueOnce(turnLogFixture(33));
    const { result } = renderHook(() => useDashboard(repository));
    await waitFor(() => expect(result.current.snapshot).not.toBeNull());

    await act(async () => result.current.loadTurnLog(33));
    expect(result.current.turnLogs.get(33)?.status).toBe("error");
    await act(async () => result.current.loadTurnLog(33));
    expect(result.current.turnLogs.get(33)?.status).toBe("ready");
    expect(repository.loadSessionTurnLog).toHaveBeenCalledTimes(2);
  });
});

describe("useDashboard bounded earlier turns", () => {
  it("jumps directly to the first input and keeps that snapshot through background activity", async () => {
    vi.useFakeTimers();
    const repository = new FixtureRepository();
    repository.loadSessionTurnLog = vi.fn(async (id: number, _limit?: number, cursor?: string) => ({
      ...page(id, cursor ? 1 : 68, cursor ? 1 : 87), inputsOnly: true, firstCursor: cursor ? null : "fixture-revision:1", nextCursor: cursor ? null : "fixture-revision:67",
    }));
    const { result } = renderHook(() => useDashboard(repository));
    await flushHook();
    await act(async () => result.current.selectProject(1));
    await flushHook();
    await act(async () => result.current.loadTurnLog(10, { first: true }));
    expect(repository.loadSessionTurnLog).toHaveBeenLastCalledWith(10, 20, "fixture-revision:1");
    const retained = result.current.turnLogs.get(10)?.page;
    expect(retained?.turns.map((turn) => turn.ordinal)).toEqual([1]);
    expect(retained?.hasNewer).toBe(true);
    repository.projects[0]!.latestSession!.endedAt = "2026-11-11T01:00:00Z";
    repository.revision += 1;
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    await flushHook();
    expect(result.current.turnLogs.get(10)?.page).toBe(retained);
    expect(result.current.turnLogs.get(10)?.stale).not.toBe(true);
    await act(async () => result.current.loadTurnLog(10, { force: true }));
    expect(result.current.turnLogs.get(10)?.page?.turns[0]?.ordinal).toBe(68);
  });

  function page(sessionId: number, start: number, end: number, revision = "fixture-revision"): SessionTurnLogPage {
    return { sessionId, turns: Array.from({ length: end - start + 1 }, (_, index) => ({ ordinal: start + index, timestamp: null, promptSource: "unconfirmed", userPrompt: `prompt ${start + index}`, assistantResponse: `answer ${start + index}` })), totalTurns: 87, hasEarlier: start > 1, skippedLines: 0, limit: 20, sourceRevision: revision, nextCursor: start > 1 ? `${revision}:${start - 1}` : null };
  }
  function repositoryWithPages() {
    const repository = new FixtureRepository();
    repository.loadSessionTurnLog = vi.fn(async (id: number, _limit?: number, cursor?: string) => {
      const end = cursor ? Number(cursor.split(":")[1]) : 87;
      return page(id, Math.max(1, end - 19), end);
    });
    return repository;
  }
  it("loads exact earlier pages with a contiguous three-page window and returns to latest", async () => {
    const repository = repositoryWithPages();
    const { result } = renderHook(() => useDashboard(repository));
    await waitFor(() => expect(result.current.snapshot).not.toBeNull());
    await act(async () => result.current.loadTurnLog(10));
    for (let count = 0; count < 4; count++) await act(async () => result.current.loadTurnLog(10, { earlier: true }));
    const state = result.current.turnLogs.get(10)!;
    expect(state.loadedPages).toHaveLength(3);
    expect(state.page?.turns.map(turn => turn.ordinal)).toEqual(Array.from({ length: 47 }, (_, index) => index + 1));
    expect(state.page?.hasEarlier).toBe(false);
    expect(state.page?.hasNewer).toBe(true);
    expect(state.earlierAdded).toBe(7);
    await act(async () => result.current.loadTurnLog(10, { force: true }));
    expect(result.current.turnLogs.get(10)?.page?.turns[0]?.ordinal).toBe(68);
    expect(result.current.turnLogs.get(10)?.loadedPages).toHaveLength(1);
  });
  it("deduplicates pending earlier reads, retains evidence on failure and retries the same cursor", async () => {
    const repository = repositoryWithPages();
    const pending = deferred<SessionTurnLogPage>();
    const { result } = renderHook(() => useDashboard(repository));
    await waitFor(() => expect(result.current.snapshot).not.toBeNull());
    await act(async () => result.current.loadTurnLog(10));
    const original = result.current.turnLogs.get(10)?.page;
    vi.mocked(repository.loadSessionTurnLog).mockImplementationOnce(() => pending.promise);
    let request!: Promise<void>;
    act(() => { request = result.current.loadTurnLog(10, { earlier: true }); expect(result.current.loadTurnLog(10, { earlier: true })).toBe(request); });
    expect(result.current.turnLogs.get(10)?.earlierLoading).toBe(true);
    await act(async () => { pending.reject(new Error("PRIVATE_PATH_SQL_PAYLOAD")); await request; });
    expect(result.current.turnLogs.get(10)?.page).toBe(original);
    expect(result.current.turnLogs.get(10)?.earlierError).not.toContain("PRIVATE");
    expect(result.current.turnLogs.get(10)?.earlierLoading).toBe(false);
    await act(async () => result.current.loadTurnLog(10, { earlier: true }));
    expect(vi.mocked(repository.loadSessionTurnLog).mock.calls.slice(1).map(call => call[2])).toEqual(["fixture-revision:67", "fixture-revision:67"]);
    expect(result.current.turnLogs.get(10)?.page?.turns).toHaveLength(40);
  });
  it("retains a stale page and requires explicit latest reload", async () => {
    const repository = repositoryWithPages();
    const { result } = renderHook(() => useDashboard(repository));
    await waitFor(() => expect(result.current.snapshot).not.toBeNull());
    await act(async () => result.current.loadTurnLog(10));
    const original = result.current.turnLogs.get(10)?.page;
    vi.mocked(repository.loadSessionTurnLog).mockRejectedValueOnce(new TurnLogPageError("stale"));
    await act(async () => result.current.loadTurnLog(10, { earlier: true }));
    expect(result.current.turnLogs.get(10)?.stale).toBe(true);
    expect(result.current.turnLogs.get(10)?.page).toBe(original);
    await act(async () => { await result.current.loadTurnLog(10); await result.current.loadTurnLog(10, { earlier: true }); });
    expect(repository.loadSessionTurnLog).toHaveBeenCalledTimes(2);
    await act(async () => result.current.loadTurnLog(10, { force: true }));
    expect(result.current.turnLogs.get(10)?.stale).not.toBe(true);
  });
  it("ignores late earlier pages after selection changes and settles cached busy state", async () => {
    const repository = repositoryWithPages();
    const pending = deferred<SessionTurnLogPage>();
    const { result } = renderHook(() => useDashboard(repository));
    await waitFor(() => expect(result.current.snapshot).not.toBeNull());
    await act(async () => result.current.loadTurnLog(10));
    const original = result.current.turnLogs.get(10)?.page;
    vi.mocked(repository.loadSessionTurnLog).mockImplementationOnce(() => pending.promise);
    let request!: Promise<void>; act(() => { request = result.current.loadTurnLog(10, { earlier: true }); });
    await act(async () => result.current.selectProject(null));
    await act(async () => { pending.resolve(page(10, 48, 67)); await request; });
    expect(result.current.turnLogs.get(10)?.page).toBe(original);
    expect(result.current.turnLogs.get(10)?.earlierLoading).toBe(false);
  });
  it("keeps Back to latest force intent when historical-window metadata changes during reload", async () => {
    const repository = repositoryWithPages();
    const { result } = renderHook(() => useDashboard(repository));
    await waitFor(() => expect(result.current.snapshot).not.toBeNull());
    await act(async () => result.current.selectProject(1));
    await waitFor(() => expect(result.current.turnLogs.get(10)?.status).toBe("ready"));
    await act(async () => result.current.loadTurnLog(10, { earlier: true }));
    const retained = result.current.turnLogs.get(10)?.page;
    expect(result.current.turnLogs.get(10)?.loadedPages).toHaveLength(2);
    const pending = deferred<SessionTurnLogPage>();
    repository.loadSessionTurnLog = vi.fn().mockImplementationOnce(() => pending.promise).mockResolvedValue(page(10, 68, 87, "fresh-revision"));
    let reload!: Promise<void>;
    act(() => { reload = result.current.loadTurnLog(10, { force: true }); });
    expect(result.current.turnLogs.get(10)?.refreshing).toBe(true);
    repository.projects[0]!.latestSession!.endedAt = "2026-09-05T03:00:00.000Z";
    await act(async () => result.current.refresh());
    expect(result.current.turnLogs.get(10)?.page).toBe(retained);
    await act(async () => { pending.resolve(page(10, 68, 87, "discarded-revision")); await reload; });
    expect(result.current.turnLogs.get(10)?.refreshing).toBe(false);
    expect(result.current.turnLogs.get(10)?.page?.sourceRevision).toBe("fresh-revision");
    expect(result.current.turnLogs.get(10)?.loadedPages).toHaveLength(1);
    expect(result.current.turnLogs.get(10)?.stale).not.toBe(true);
    expect(repository.loadSessionTurnLog).toHaveBeenCalledTimes(2);
  });

  it("bounds repeated historical-window changes and leaves retained evidence ready for manual latest retry", async () => {
    const repository = repositoryWithPages();
    const { result } = renderHook(() => useDashboard(repository));
    await waitFor(() => expect(result.current.snapshot).not.toBeNull());
    await act(async () => result.current.selectProject(1));
    await waitFor(() => expect(result.current.turnLogs.get(10)?.status).toBe("ready"));
    await act(async () => result.current.loadTurnLog(10, { earlier: true }));
    const retained = result.current.turnLogs.get(10)?.page;
    const first = deferred<SessionTurnLogPage>();
    const second = deferred<SessionTurnLogPage>();
    repository.loadSessionTurnLog = vi.fn().mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise).mockResolvedValue(page(10, 68, 87, "retry-revision"));
    let reload!: Promise<void>; act(() => { reload = result.current.loadTurnLog(10, { force: true }); });
    repository.projects[0]!.latestSession!.endedAt = "2026-09-05T03:00:00.000Z";
    await act(async () => result.current.refresh());
    await act(async () => { first.resolve(page(10, 68, 87, "discarded-first")); await flushMicrotasks(); });
    expect(repository.loadSessionTurnLog).toHaveBeenCalledTimes(2);
    repository.projects[0]!.latestSession!.endedAt = "2026-09-05T04:00:00.000Z";
    await act(async () => result.current.refresh());
    await act(async () => { second.resolve(page(10, 68, 87, "discarded-second")); await reload; });
    expect(repository.loadSessionTurnLog).toHaveBeenCalledTimes(2);
    expect(result.current.turnLogs.get(10)?.refreshing).toBe(false);
    expect(result.current.turnLogs.get(10)?.page).toBe(retained);
    expect(result.current.turnLogs.get(10)?.loadedPages).toHaveLength(2);
    expect(result.current.turnLogs.get(10)?.stale).toBe(true);
    await act(async () => result.current.loadTurnLog(10, { earlier: true }));
    expect(repository.loadSessionTurnLog).toHaveBeenCalledTimes(2);
    await act(async () => result.current.loadTurnLog(10, { force: true }));
    expect(result.current.turnLogs.get(10)?.refreshing).toBe(false);
    expect(result.current.turnLogs.get(10)?.page?.sourceRevision).toBe("retry-revision");
    expect(result.current.turnLogs.get(10)?.loadedPages).toHaveLength(1);
  });

  it("latest reload wins over an in-flight earlier page and a failed reload retains page window metadata", async () => {
    const repository = repositoryWithPages();
    const pending = deferred<SessionTurnLogPage>();
    const { result } = renderHook(() => useDashboard(repository));
    await waitFor(() => expect(result.current.snapshot).not.toBeNull());
    await act(async () => result.current.loadTurnLog(10));
    vi.mocked(repository.loadSessionTurnLog).mockImplementationOnce(() => pending.promise);
    let request!: Promise<void>; act(() => { request = result.current.loadTurnLog(10, { earlier: true }); });
    await act(async () => result.current.loadTurnLog(10, { force: true }));
    await act(async () => { pending.resolve(page(10, 48, 67)); await request; });
    expect(result.current.turnLogs.get(10)?.page?.turns).toHaveLength(20);
    await act(async () => result.current.loadTurnLog(10, { earlier: true }));
    vi.mocked(repository.loadSessionTurnLog).mockRejectedValueOnce(new Error("reload failed"));
    await act(async () => result.current.loadTurnLog(10, { force: true }));
    expect(result.current.turnLogs.get(10)?.loadedPages).toHaveLength(2);
    await act(async () => result.current.loadTurnLog(10, { earlier: true }));
    expect(result.current.turnLogs.get(10)?.page?.turns).toHaveLength(60);
    expect(result.current.turnLogs.get(10)?.loadedPages).toHaveLength(3);
  });
});

describe("useDashboard glitch regressions", () => {
  it("does not clone turnLogs Map on unchanged cache-hit during live polls", async () => {
    vi.useFakeTimers();
    const repository = new FixtureRepository();
    const { result, unmount } = renderHook(() => useDashboard(repository));
    await flushHook();
    await act(async () => { await result.current.selectProject(1); });
    await flushHook();
    const mapBefore = result.current.turnLogs;
    expect(mapBefore.get(10)?.status).toBe("ready");

    await act(async () => {
      await result.current.loadTurnLog(10);
    });
    expect(result.current.turnLogs).toBe(mapBefore);

    repository.revision += 1;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    await flushHook();
    expect(result.current.turnLogs).toBe(mapBefore);
    unmount();
  });

  it("short-circuits selecting the already-open project and isolates detailLoading from row mutations", async () => {
    const first = projectFixture();
    const second = projectWithSession(2, 20, "second");
    const repository = new FixtureRepository([first, second]);
    const { result } = renderHook(() => useDashboard(repository));
    await waitFor(() => expect(result.current.snapshot).not.toBeNull());

    await act(async () => { await result.current.selectProject(1); });
    const loadedDetail = result.current.detail;
    expect(repository.detailLoads).toEqual([1]);

    // Clicking the already-open project must short-circuit without wiping detail or reloading
    await act(async () => {
      expect(await result.current.selectProject(1)).toBe(true);
    });
    expect(result.current.detail).toBe(loadedDetail);
    expect(repository.detailLoads).toEqual([1]);

    // Pinning Project 2 while Project 2 detail is loading must not clear detailLoading
    const pendingDetail = deferred<ProjectDetail>();
    const pendingUpdate = deferred<void>();
    repository.loadProjectDetail = vi.fn(() => pendingDetail.promise);
    repository.updateProject = vi.fn(() => pendingUpdate.promise);

    let selectPromise!: Promise<boolean>;
    let updatePromise!: Promise<boolean>;
    act(() => {
      selectPromise = result.current.selectProject(2);
    });
    expect(result.current.detailLoading).toBe(true);
    act(() => {
      updatePromise = result.current.updateProject(1, { pinned: true });
    });
    expect(result.current.busy).toBe("project:1");
    expect(result.current.detailLoading).toBe(true);

    await act(async () => {
      pendingUpdate.resolve();
      pendingDetail.resolve(detailFor(second));
      await Promise.all([selectPromise, updatePromise]);
    });
    expect(result.current.detailLoading).toBe(false);
    expect(result.current.detail?.project.id).toBe(2);
  });

  it("clears transient error on clean unchanged poll and supports explicit dismissError", async () => {
    vi.useFakeTimers();
    const repository = new FixtureRepository();
    const { result, unmount } = renderHook(() => useDashboard(repository));
    await flushHook();

    repository.updateProject = vi.fn().mockRejectedValue(new Error("write failed"));
    await act(async () => {
      expect(await result.current.updateProject(1, { pinned: true })).toBe(false);
    });
    expect(result.current.error).not.toBeNull();

    // Explicit dismiss clears error immediately
    act(() => result.current.dismissError());
    expect(result.current.error).toBeNull();

    // Clean unchanged poll also clears stale error
    await act(async () => {
      expect(await result.current.updateProject(1, { pinned: true })).toBe(false);
    });
    expect(result.current.error).not.toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    await flushHook();
    expect(result.current.error).toBeNull();
    unmount();
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks() {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
}

async function flushHook() {
  await act(async () => flushMicrotasks());
}

function projectWithSession(id: number, sessionId: number, name: string): Project {
  const base = projectFixture({ id, name, path: `/tmp/${name}` });
  return {
    ...base,
    latestSession: {
      ...base.latestSession!,
      id: sessionId,
      projectId: id,
      summary: {
        ...base.latestSession!.summary!,
        id: sessionId + 100,
        sessionId,
      },
    },
  };
}

function detailFor(project: Project): ProjectDetail {
  return {
    project,
    sessions: project.latestSession ? [project.latestSession] : [],
  };
}

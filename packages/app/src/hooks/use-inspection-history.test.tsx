// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useInspectionHistory } from "./use-inspection-history";
const projects = Array.from({ length: 30 }, (_, index) => ({ id: index + 1, name: `Project ${index + 1}` }));

describe("bounded committed project visits", () => {
  it("keeps at most20 visits, deduplicates refresh and branches after back", () => {
    const repository = {};
    const { result } = renderHook(() => useInspectionHistory(repository, projects));
    for (const project of projects) act(() => { result.current.begin(project.id); result.current.displayed(project.id); result.current.displayed(project.id); });
    let count = 1;
    while (true) {
      const target = result.current.previous;
      if (!target) break;
      act(() => { result.current.begin(target.project.id, target.index); result.current.displayed(target.project.id); });
      count += 1;
    }
    expect(count).toBe(20);
    expect(result.current.next?.project.id).toBe(12);
    const next = result.current.next!;
    act(() => { result.current.begin(next.project.id, next.index); result.current.displayed(next.project.id); });
    expect(result.current.previous?.project.id).toBe(11);
    act(() => { result.current.begin(1); result.current.displayed(1); });
    expect(result.current.next).toBeNull();
    expect(result.current.previous?.project.id).toBe(12);
  });
  it("does not commit failed/superseded requests, settles failed back and lets an explicit retry confirm the existing visit", () => {
    const repository = {};
    const { result } = renderHook(() => useInspectionHistory(repository, projects));
    for (const id of [1, 2, 3]) act(() => { result.current.begin(id); result.current.displayed(id); });
    const target = result.current.previous!;
    let failed!: ReturnType<typeof result.current.begin>;
    act(() => { failed = result.current.begin(target.project.id, target.index); });
    expect(result.current.pending).toBe(true);
    act(() => failed.settle());
    expect(result.current.pending).toBe(false);
    expect(result.current.previous?.project.id).toBe(2);
    act(() => result.current.displayed(2));
    expect(result.current.previous?.project.id).toBe(1);
    expect(result.current.next?.project.id).toBe(3);
    let old!: ReturnType<typeof result.current.begin>;
    act(() => { old = result.current.begin(4); result.current.begin(5); result.current.displayed(4); });
    expect(old.current()).toBe(false);
    expect(result.current.previous?.project.id).toBe(1);
    act(() => { result.current.displayed(5); old.settle(); });
    expect(result.current.previous?.project.id).toBe(2);
    expect(result.current.next).toBeNull();
    act(() => { result.current.begin(6); result.current.cancel(); result.current.displayed(6); });
    expect(result.current.previous?.project.id).toBe(2);
  });
  it("resolves renamed IDs, skips missing IDs, never auto-opens, and invalidates repository/unmount ownership", () => {
    const first = {};
    const { result, rerender, unmount } = renderHook(({ repository, items }) => useInspectionHistory(repository, items), { initialProps: { repository: first, items: projects } });
    for (const id of [1, 2, 3]) act(() => { result.current.begin(id); result.current.displayed(id); });
    rerender({ repository: first, items: projects.filter(p => p.id !== 2).map(p => p.id === 1 ? { ...p, name: "Renamed" } : p) });
    expect(result.current.previous?.project).toEqual({ id: 1, name: "Renamed" });
    let old!: ReturnType<typeof result.current.begin>;
    act(() => { old = result.current.begin(4); });
    const displayed = result.current.displayed;
    const staleBegin = result.current.begin;
    const staleCancel = result.current.cancel;
    rerender({ repository: {}, items: projects });
    act(() => { displayed(4); old.settle(); });
    expect(old.current()).toBe(false);
    expect(result.current.previous).toBeNull();
    expect(result.current.next).toBeNull();
    expect(result.current.pending).toBe(false);
    act(() => { result.current.begin(6); staleCancel(); staleBegin(7); result.current.displayed(6); });
    expect(result.current.previous).toBeNull();
    act(() => { result.current.begin(8); result.current.displayed(8); });
    expect(result.current.previous?.project.id).toBe(6);
    act(() => { old = result.current.begin(5); });
    unmount();
    expect(old.current()).toBe(false);
  });
});

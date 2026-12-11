import { describe, expect, it } from "vitest";
import { sessionHistoryWindow, filterHistorySessions, type HistoryPosition } from "./session-history";
const sessions = Array.from({ length: 4101 }, (_, index) => ({ id: 5000 - index }));
const latest: HistoryPosition = { projectId: 1, anchorId: null, offset: 0 };
describe("session metadata windows", () => {
  it("visits 4101 identities without gaps or duplicates using bounded windows", () => {
    const ids: number[] = [];
    let position = latest;
    while (true) {
      const page = sessionHistoryWindow(sessions, 1, position);
      expect(page.entries.length).toBeLessThanOrEqual(20);
      ids.push(...page.entries.map((entry) => entry.id));
      if (page.end === sessions.length) break;
      position = { projectId: 1, anchorId: sessions[page.end]!.id, offset: page.end };
    }
    expect(ids).toEqual(sessions.map((entry) => entry.id));
  });
  it("anchors historical reading after prepend and keeps latest readers current", () => {
    const next = [{ id: 6000 }, ...sessions];
    expect(sessionHistoryWindow(next, 1, { projectId: 1, anchorId: sessions[20]!.id, offset: 20 }).start).toBe(21);
    expect(sessionHistoryWindow(next, 1, latest).entries[0]!.id).toBe(6000);
  });
  it("moves through an unaligned newer boundary without overlap, then resumes older", () => {
    let position: HistoryPosition = { projectId: 1, anchorId: sessions[21]!.id, offset: 21 };
    const original = sessionHistoryWindow(sessions, 1, position);
    position = { projectId: 1, anchorId: sessions[1]!.id, offset: 1, count: 20 };
    const newer = sessionHistoryWindow(sessions, 1, position);
    const boundary = sessionHistoryWindow(sessions, 1, { projectId: 1, anchorId: null, offset: 0, count: 1 });
    expect([...boundary.entries, ...newer.entries, ...original.entries]).toEqual(sessions.slice(0, 41));
    expect(sessionHistoryWindow(sessions, 1, { projectId: 1, anchorId: sessions[boundary.end]!.id, offset: boundary.end }).entries).toEqual(newer.entries);
  });
  it("clamps a deleted anchor, resets another project and simplifies small histories", () => {
    const historical = { projectId: 1, anchorId: 99999, offset: 4000 };
    expect(sessionHistoryWindow(sessions.slice(0, 42), 1, historical).start).toBe(40);
    expect(sessionHistoryWindow(sessions, 2, historical).start).toBe(0);
    expect(sessionHistoryWindow(sessions.slice(0, 10), 1, { ...historical, anchorId: 4995 }).start).toBe(0);
    expect(sessionHistoryWindow([], 1, historical).entries).toEqual([]);
  });
});


describe("history tool selection", () => {
  it("preserves exact identity/order and bounds all filtered pages", () => {
    const mixed = sessions.slice(0, 105).map((session, index) => ({ ...session, tool: index % 2 ? "claude-code" as const : "codex" as const }));
    expect(filterHistorySessions(mixed, "all")).toBe(mixed);
    for (const tool of ["claude-code", "codex"] as const) {
      const filtered = filterHistorySessions(mixed, tool);
      expect(filtered.length).toBe(tool === "codex" ? 53 : 52);
      const ids: number[] = [];
      for (let offset = 0; offset < filtered.length; offset += 20) {
        const page = sessionHistoryWindow(filtered, 1, { projectId: 1, offset, anchorId: offset ? filtered[offset]!.id : null });
        expect(page.entries.length).toBeLessThanOrEqual(20);
        ids.push(...page.entries.map(entry => entry.id));
      }
      expect(ids).toEqual(mixed.filter(session => session.tool === tool).map(session => session.id));
      const historical = { projectId: 1, offset: 20, anchorId: filtered[20]!.id };
      expect(sessionHistoryWindow([{ ...filtered[0]!, id: 99999 }, ...filtered], 1, historical).entries[0]).toBe(filtered[20]);
    }
  });
});

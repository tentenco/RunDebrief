import { describe, expect, it } from "vitest";
import { groupHistoryByDate } from "./session-history";

describe("session date groups", () => {
  it("groups local calendar days across midnight and keeps exact identities", () => {
    const sessions = [
      { id: 1, endedAt: new Date(2026, 10, 9, 23, 59).toISOString() },
      { id: 2, endedAt: new Date(2026, 10, 9, 0).toISOString() },
      { id: 3, endedAt: new Date(2026, 10, 8, 23, 59).toISOString() },
    ];
    const groups = groupHistoryByDate(sessions);
    expect(groups.map((group) => group.key)).toEqual(["2026-11-09", "2026-11-08"]);
    expect(groups[0]!.sessions).toEqual(sessions.slice(0, 2));
    expect(groups[0]!.sessions[0]).toBe(sessions[0]);
    expect(groups[1]!.sessions).toEqual([sessions[2]]);
  });

  it("keeps invalid timestamps reachable without mixing years or mutating input", () => {
    const sessions = [
      { id: 1, endedAt: new Date(2026, 10, 9, 12).toISOString() },
      { id: 2, endedAt: "invalid" },
      { id: 3, endedAt: new Date(2025, 10, 9, 12).toISOString() },
      { id: 4, endedAt: null },
    ];
    const before = JSON.stringify(sessions);
    const groups = groupHistoryByDate(sessions);
    expect(groups.map((group) => group.key)).toEqual(["2026-11-09", "unknown", "2025-11-09"]);
    expect(groups[1]!.sessions.map((session) => session.id)).toEqual([2, 4]);
    expect(groups[1]!.timestamp).toBeNull();
    expect(JSON.stringify(sessions)).toBe(before);
    expect(groupHistoryByDate([])).toEqual([]);
  });
});

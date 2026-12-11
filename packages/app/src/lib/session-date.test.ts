import { describe, expect, it } from "vitest";
import { findHistoryDate, localHistoryDay, sessionHistoryWindow } from "./session-history";
const session = (endedAt: string) => ({ endedAt });
describe("explicit local calendar lookup", () => {
  it("prefers the newest exact day, otherwise the nearest older timestamp, without sorting or mutating metadata", () => {
    const rows = [session(new Date(2026, 8, 5, 12).toISOString()), session("invalid"), session(new Date(2026, 8, 3, 8).toISOString()), session(new Date(2026, 8, 3, 18).toISOString())];
    const before = JSON.stringify(rows);
    expect(findHistoryDate(rows, "2026-09-03")).toMatchObject({ kind: "exact", index: 3 });
    expect(findHistoryDate(rows, "2026-09-04")).toMatchObject({ kind: "older", index: 3 });
    expect(findHistoryDate(rows, "2026-09-01")).toEqual({ kind: "missing" });
    expect(findHistoryDate([], "2026-09-01")).toEqual({ kind: "missing" });
    expect(findHistoryDate([{ endedAt: null }, { endedAt: "" }, { endedAt: "invalid" }], "2026-09-01")).toEqual({ kind: "missing" });
    expect(JSON.stringify(rows)).toBe(before);
  });
  it("rejects incomplete, impossible and non-date input", () => {
    for (const value of ["", "2026-09", "2026-02-29", "2026-04-31", "2026-13-01", "2026-00-01", "0000-01-01", "2026-09-01T00:00:00Z"]) {
      expect(findHistoryDate([], value)).toEqual({ kind: "invalid" });
    }
    expect(localHistoryDay("2024-02-29")).not.toBeNull();
    expect(localHistoryDay("0099-02-28")).not.toBeNull();
  });
  it("uses inclusive local midnight and exclusive next midnight", () => {
    const start = new Date(2026, 8, 5).getTime();
    const end = new Date(2026, 8, 6).getTime();
    expect(localHistoryDay("2026-09-05")).toEqual({ start, end });
    const rows = [session(new Date(end).toISOString()), session(new Date(end - 1).toISOString()), session(new Date(start).toISOString()), session(new Date(start - 1).toISOString())];
    expect(findHistoryDate(rows, "2026-09-05")).toMatchObject({ kind: "exact", index: 1 });
    expect(findHistoryDate([rows[0]!, rows[2]!, rows[3]!], "2026-09-05")).toMatchObject({ kind: "exact", index: 1 });
  });
  it("retains a nongrid date anchor and traverses the boundary without duplication", () => {
    const rows = Array.from({ length: 105 }, (_, index) => ({ id: 5000 - index, endedAt: new Date(2026, 8, 5 - index, 12).toISOString() }));
    const match = findHistoryDate(rows, "2026-08-13");
    expect(match).toMatchObject({ kind: "exact", index: 23 });
    if (match.kind !== "exact") throw new Error("missing fixture match");
    const selected = sessionHistoryWindow(rows, 1, { projectId: 1, anchorId: rows[match.index]!.id, offset: match.index });
    const newer = sessionHistoryWindow(rows, 1, { projectId: 1, anchorId: rows[3]!.id, offset: 3 });
    const boundary = sessionHistoryWindow(rows, 1, { projectId: 1, anchorId: null, offset: 0, count: 3 });
    expect([...boundary.entries, ...newer.entries, ...selected.entries]).toEqual(rows.slice(0, 43));
    const next = [{ ...rows[0]!, id: 6000 }, ...rows];
    expect(sessionHistoryWindow(next, 1, { projectId: 1, anchorId: rows[23]!.id, offset: 23 }).entries[0]!.id).toBe(rows[23]!.id);
  });
  it.runIf(process.env.TZ === "America/Sao_Paulo")("does not carry a normalized missing midnight into the next day", () => {
    const day = localHistoryDay("2018-11-04")!;
    expect(day.start).toBe(Date.parse("2018-11-04T01:00:00-02:00"));
    expect(day.end).toBe(Date.parse("2018-11-05T00:00:00-02:00"));
    const rows = [session("2018-11-05T00:30:00-02:00"), session("2018-11-04T23:30:00-02:00")];
    expect(findHistoryDate(rows, "2018-11-04")).toMatchObject({ kind: "exact", index: 1 });
    expect(findHistoryDate([rows[0]!], "2018-11-04")).toEqual({ kind: "missing" });
  });
  it.runIf(process.env.TZ === "America/New_York")("honors both DST transitions and explicit offset timestamps in New York", () => {
    const spring = localHistoryDay("2026-03-08")!;
    const autumn = localHistoryDay("2026-11-01")!;
    expect(spring.end - spring.start).toBe(23 * 60 * 60 * 1000);
    expect(autumn.end - autumn.start).toBe(25 * 60 * 60 * 1000);
    expect(findHistoryDate([session("2026-03-09T00:00:00-04:00"), session("2026-03-08T23:59:59-04:00"), session("2026-03-08T00:00:00-05:00")], "2026-03-08")).toMatchObject({ kind: "exact", index: 1 });
    expect(findHistoryDate([session("2026-11-01T01:30:00-04:00"), session("2026-11-01T01:30:00-05:00")], "2026-11-01")).toMatchObject({ kind: "exact", index: 1 });
  });
});

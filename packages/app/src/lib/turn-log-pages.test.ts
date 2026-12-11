import { describe, expect, it } from "vitest";
import { prependTurnPage, TURN_PAGE_BYTES } from "./turn-log-pages";
import type { SessionTurnLogPage } from "../types";
function page(start: number, end: number): SessionTurnLogPage {
  return { sessionId: 1, totalTurns: 87, turns: Array.from({ length: end - start + 1 }, (_, index) => ({ ordinal: start + index, promptSource: "unconfirmed", timestamp: null, userPrompt: "原文", assistantResponse: "answer" })), hasEarlier: start > 1, nextCursor: start > 1 ? `revision:${start - 1}` : null, sourceRevision: "revision", limit: 20, skippedLines: 0 };
}
describe("exact earlier page boundary", () => {
  it("rejects other revisions, duplicate/gapped ordinals and overlarge complete pages", () => {
    const latest = page(68, 87);
    expect(() => prependTurnPage(latest, [latest], { ...page(48, 67), sourceRevision: "other" })).toThrow("stale");
    expect(() => prependTurnPage({ ...latest, inputsOnly: true }, [latest], page(48, 67))).toThrow("stale");
    expect(() => prependTurnPage(latest, [latest], page(49, 68))).toThrow("read");
    const duplicate = page(48, 67); duplicate.turns[1]!.ordinal = 48;
    expect(() => prependTurnPage(latest, [latest], duplicate)).toThrow("read");
    const large = page(67, 67); large.turns[0]!.userPrompt = "x".repeat(TURN_PAGE_BYTES + 1);
    expect(() => prependTurnPage(latest, [latest], large)).toThrow("budget");
  });
  it("keeps a valid smaller page complete and handles an empty terminal response without claiming additions", () => {
    const latest = page(68, 87);
    const partial = prependTurnPage(latest, [latest], page(65, 67));
    expect(partial.added).toBe(3);
    expect(partial.page.turns).toHaveLength(23);
    const terminal = prependTurnPage(latest, [latest], { ...page(1, 0), hasEarlier: false, nextCursor: null });
    expect(terminal.added).toBe(0);
    expect(terminal.page.turns).toBe(latest.turns);
    expect(terminal.page.hasEarlier).toBe(false);
  });
});

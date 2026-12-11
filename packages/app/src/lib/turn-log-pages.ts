import type { SessionTurn, SessionTurnLogPage } from "../types";

export class TurnLogPageError extends Error {
  constructor(readonly kind: "stale" | "budget" | "read") { super(`turn page ${kind}`); }
}
export const TURN_PAGE_LIMIT = 20;
export const TURN_PAGE_BYTES = 8 * 1024 * 1024;
export const TURN_WINDOW_PAGES = 3;

export function replaceWithFirstInput(current: SessionTurnLogPage, first: SessionTurnLogPage) {
  if (!current.sourceRevision || first.sourceRevision !== current.sourceRevision || first.sessionId !== current.sessionId || first.totalTurns !== current.totalTurns || Boolean(current.inputsOnly) !== Boolean(first.inputsOnly)) throw new TurnLogPageError("stale");
  if (first.turns.length !== 1 || first.turns[0]?.ordinal !== 1 || first.hasEarlier || first.nextCursor) throw new TurnLogPageError("read");
  if (turnBytes(first.turns[0]) > TURN_PAGE_BYTES) throw new TurnLogPageError("budget");
  const page = { ...first, parentSessionId: current.parentSessionId ?? first.parentSessionId, hasNewer: first.totalTurns > 1 };
  return { page, pages: [page], added: 1 };
}

export function turnBytes(turn: SessionTurn): number {
  return new TextEncoder().encode((turn.timestamp ?? "") + turn.userPrompt + (turn.assistantResponse ?? "")).length;
}

export function prependTurnPage(current: SessionTurnLogPage, pages: SessionTurnLogPage[], older: SessionTurnLogPage) {
  if (Boolean(current.inputsOnly) !== Boolean(older.inputsOnly)) throw new TurnLogPageError("stale");
  if (!current.sourceRevision || older.sourceRevision !== current.sourceRevision || older.sessionId !== current.sessionId || older.totalTurns !== current.totalTurns) throw new TurnLogPageError("stale");
  const bytes = older.turns.reduce((sum, turn) => sum + turnBytes(turn), 0);
  if (older.turns.length > TURN_PAGE_LIMIT || bytes > TURN_PAGE_BYTES) throw new TurnLogPageError("budget");
  if (older.hasEarlier !== Boolean(older.nextCursor) || older.nextCursor === current.nextCursor) throw new TurnLogPageError("read");
  if (older.turns.some((turn, index) => !Number.isSafeInteger(turn.ordinal) || turn.ordinal < 1 || (index > 0 && turn.ordinal !== older.turns[index - 1]!.ordinal + 1))) throw new TurnLogPageError("read");
  if (older.turns.length && older.turns.at(-1)!.ordinal !== (current.turns[0]?.ordinal ?? 0) - 1) throw new TurnLogPageError("read");
  if (!older.turns.length) {
    if (older.hasEarlier) throw new TurnLogPageError("read");
    return { page: { ...current, hasEarlier: false, nextCursor: null }, pages, added: 0 };
  }
  const window = [older, ...pages].slice(0, TURN_WINDOW_PAGES);
  const turns = window.flatMap(page => page.turns);
  return {
    page: { ...older, parentSessionId: current.parentSessionId ?? older.parentSessionId, turns, returnedBytes: window.reduce((sum, page) => sum + page.turns.reduce((sum, turn) => sum + turnBytes(turn), 0), 0), hasNewer: turns.at(-1)!.ordinal < older.totalTurns },
    pages: window,
    added: older.turns.length,
  };
}

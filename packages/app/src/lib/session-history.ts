export const SESSION_HISTORY_PAGE_SIZE = 20;

export function groupHistoryByDate<T extends { endedAt: string | null }>(sessions: readonly T[]) {
  const groups = new Map<string, { key: string; timestamp: string | null; sessions: T[] }>();
  for (const session of sessions) {
    const date = session.endedAt ? new Date(session.endedAt) : null;
    const valid = date !== null && Number.isFinite(date.getTime());
    const key = valid
      ? `${String(date.getFullYear()).padStart(4, "0")}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`
      : "unknown";
    let group = groups.get(key);
    if (!group) {
      group = { key, timestamp: valid ? session.endedAt : null, sessions: [] };
      groups.set(key, group);
    }
    group.sessions.push(session);
  }
  return [...groups.values()];
}

export interface HistoryPosition {
  projectId: number | null;
  anchorId: number | null;
  offset: number;
  count?: number;
}

/** Identity anchors survive prepends; missing anchors clamp to the nearest surviving window. */
export function sessionHistoryWindow<T extends { id: number }>(sessions: readonly T[], projectId: number | null, position: HistoryPosition) {
  const historical = sessions.length > SESSION_HISTORY_PAGE_SIZE && position.projectId === projectId && position.anchorId !== null;
  const found = historical ? sessions.findIndex((session) => session.id === position.anchorId) : -1;
  const lastPage = Math.max(0, Math.floor((sessions.length - 1) / SESSION_HISTORY_PAGE_SIZE) * SESSION_HISTORY_PAGE_SIZE);
  const start = historical ? found >= 0 ? found : Math.min(position.offset, lastPage) : 0;
  const count = position.projectId === projectId && sessions.length > SESSION_HISTORY_PAGE_SIZE ? Math.max(1, Math.min(position.count ?? SESSION_HISTORY_PAGE_SIZE, SESSION_HISTORY_PAGE_SIZE)) : SESSION_HISTORY_PAGE_SIZE;
  return { start, end: Math.min(start + count, sessions.length), entries: sessions.slice(start, start + count) };
}

export type HistoryDateMatch = { kind: "invalid" } | { kind: "missing" } | { kind: "exact" | "older"; index: number; endedAt: string };

/** Local midnight boundaries deliberately use calendar arithmetic, not 24-hour offsets. */
export function localHistoryDay(value: string): { start: number; end: number } | null {
  const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!parts) return null;
  const year = Number(parts[1]);
  const month = Number(parts[2]);
  const day = Number(parts[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const start = new Date(0);
  start.setFullYear(year, month - 1, day);
  start.setHours(0, 0, 0, 0);
  if (start.getFullYear() !== year || start.getMonth() !== month - 1 || start.getDate() !== day) return null;
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  // A nonexistent start midnight may normalize to 01:00; do not carry it forward.
  end.setHours(0, 0, 0, 0);
  return { start: start.getTime(), end: end.getTime() };
}

/** Only called on an explicit date submission; invalid records stay in the rendered history. */
export function findHistoryDate(sessions: readonly { endedAt: string | null }[], value: string): HistoryDateMatch {
  const day = localHistoryDay(value);
  if (!day) return { kind: "invalid" };
  let exactIndex = -1;
  let olderIndex = -1;
  let exactTime = -Infinity;
  let olderTime = -Infinity;
  sessions.forEach((session, index) => {
    if (!session.endedAt) return;
    const time = Date.parse(session.endedAt);
    if (!Number.isFinite(time)) return;
    if (time >= day.start && time < day.end && time > exactTime) { exactIndex = index; exactTime = time; }
    else if (time < day.start && time > olderTime) { olderIndex = index; olderTime = time; }
  });
  const index = exactIndex >= 0 ? exactIndex : olderIndex;
  return index < 0 ? { kind: "missing" } : { kind: exactIndex >= 0 ? "exact" : "older", index, endedAt: sessions[index]!.endedAt! };
}


export type HistoryTool = "all" | "claude-code" | "codex" | "antigravity";
export function filterHistorySessions<T extends { tool: "claude-code" | "codex" | "antigravity" }>(sessions: readonly T[], tool: HistoryTool): readonly T[] {
  return tool === "all" ? sessions : sessions.filter((session) => session.tool === tool);
}

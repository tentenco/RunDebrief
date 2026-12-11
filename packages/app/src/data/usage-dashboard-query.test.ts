import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  loadUsageDashboardSnapshot,
  USAGE_DASHBOARD_QUERY,
} from "./usage-dashboard-query";

describe("usage dashboard query", () => {
  it("maps bounded local-day aggregates without changing token semantics", async () => {
    const select = vi.fn().mockResolvedValue([
      {
        usage_day: "2026-08-14",
        usage_tool: "codex",
        usage_model: "gpt-5.6-sol",
        indexed_sessions: 3,
        observed_sessions: 2,
        known_total_sessions: 1,
        complete_sessions: 1,
        partial_sessions: 1,
        total_tokens: 1_200,
        input_tokens: 1_000,
        cache_read_input_tokens: 400,
        cache_creation_input_tokens: 100,
        output_tokens: 200,
        reasoning_output_tokens: 50,
      },
    ]);

    const snapshot = await loadUsageDashboardSnapshot(
      { select },
      new Date("2026-08-14T08:00:00.000Z"),
    );

    expect(select).toHaveBeenCalledWith(USAGE_DASHBOARD_QUERY);
    expect(USAGE_DASHBOARD_QUERY).toContain("'-29 days'");
    expect(USAGE_DASHBOARD_QUERY).toContain("'localtime'");
    expect(USAGE_DASHBOARD_QUERY).not.toMatch(/\b(?:INSERT|UPDATE|DELETE)\b/);
    expect(snapshot).toEqual({
      supported: true,
      loadedAt: "2026-08-14T08:00:00.000Z",
      buckets: [
        {
          day: "2026-08-14",
          tool: "codex",
          model: "gpt-5.6-sol",
          indexedSessions: 3,
          observedSessions: 2,
          knownTotalSessions: 1,
          completeSessions: 1,
          partialSessions: 1,
          totalTokens: 1_200,
          inputTokens: 1_000,
          cacheReadInputTokens: 400,
          cacheCreationInputTokens: 100,
          outputTokens: 200,
          reasoningOutputTokens: 50,
        },
      ],
    });
  });

  it("contains an old database without a usage table", async () => {
    const snapshot = await loadUsageDashboardSnapshot(
      {
        select: vi
          .fn()
          .mockRejectedValue(
            new Error("database error: no such table: session_usage"),
          ),
      },
      new Date("2026-08-14T08:00:00.000Z"),
    );

    expect(snapshot).toEqual({
      supported: false,
      buckets: [],
      loadedAt: "2026-08-14T08:00:00.000Z",
    });
  });

  it("rejects malformed aggregates and unrelated database errors", async () => {
    await expect(
      loadUsageDashboardSnapshot({
        select: vi.fn().mockResolvedValue([
          {
            usage_day: "not-a-day",
            usage_tool: "codex",
            usage_model: null,
            indexed_sessions: 1,
            observed_sessions: 0,
            known_total_sessions: 0,
            complete_sessions: 0,
            partial_sessions: 0,
            total_tokens: 0,
            input_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
            output_tokens: 0,
            reasoning_output_tokens: 0,
          },
        ]),
      }),
    ).rejects.toThrow("invalid local day");

    await expect(
      loadUsageDashboardSnapshot({
        select: vi.fn().mockRejectedValue(new Error("database locked")),
      }),
    ).rejects.toThrow("database locked");
  });
});

function loadMigrationSql(filename: string): string {
  const candidates = [
    ...(import.meta.url.startsWith("file:")
      ? [resolve(dirname(fileURLToPath(import.meta.url)), "../../../core/migrations", filename)]
      : []),
    resolve(process.cwd(), "packages/core/migrations", filename),
    resolve(process.cwd(), "../core/migrations", filename),
  ];
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) {
    throw new Error(`Unable to locate migration ${filename}`);
  }
  return readFileSync(found, "utf8");
}

const INITIAL_MIGRATION_SQL = loadMigrationSql("001_initial.sql");
const ANTIGRAVITY_MIGRATION_SQL = loadMigrationSql("002_antigravity.sql");

describe("real SQLite usage query invariants", () => {
  it("enforces 30 inclusive local calendar days, includes Antigravity CLI, groups NULL models separately, and distinguishes unobserved NULL totals", async () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("PRAGMA foreign_keys = OFF;");
      db.exec(INITIAL_MIGRATION_SQL);
      db.exec(ANTIGRAVITY_MIGRATION_SQL);
      db.exec("PRAGMA foreign_keys = ON;");

      const localDayInfo = (dayOffset: string) =>
        db
          .prepare(
            `SELECT date('now', 'localtime', ?) AS local_day,
                    strftime('%Y-%m-%dT%H:%M:%fZ', date('now', 'localtime', ?) || ' 12:00:00', 'utc') AS utc_iso`,
          )
          .get(dayOffset, dayOffset) as { local_day: string; utc_iso: string };

      const dayMinus30 = localDayInfo("-30 days");
      const dayMinus29 = localDayInfo("-29 days");
      const today = localDayInfo("0 days");
      const tomorrow = localDayInfo("+1 day");

      db.prepare("INSERT INTO projects (id, path, name) VALUES (1, '/tmp/usage-proj', 'usage-proj')").run();
      const insertSession = db.prepare(
        `INSERT INTO sessions (id, project_id, tool, source_path, started_at, ended_at)
         VALUES (?, 1, ?, ?, ?, ?)`,
      );
      const insertUsage = db.prepare(
        `INSERT INTO session_usage (
           session_id, provider, model, input_tokens, base_input_tokens,
           cache_read_input_tokens, cache_creation_input_tokens, output_tokens,
           reasoning_output_tokens, provider_total_tokens, total_tokens,
           observed_at, coverage, covered_from_offset, covered_to_offset
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      // 1: 30 days ago (31st day) -> EXCLUDED
      insertSession.run(1, "codex", "/tmp/s1.jsonl", dayMinus30.utc_iso, dayMinus30.utc_iso);
      insertUsage.run(1, "codex", "gpt-5", 10, 10, 0, 0, 5, 0, 15, 15, dayMinus30.utc_iso, "complete", 0, 10);

      // 2: 29 days ago (oldest inclusive day in 30-day window) -> INCLUDED
      insertSession.run(2, "codex", "/tmp/s2.jsonl", dayMinus29.utc_iso, dayMinus29.utc_iso);
      insertUsage.run(2, "codex", "gpt-5", 100, 80, 20, 0, 40, 10, 140, 140, dayMinus29.utc_iso, "complete", 0, 50);

      // 3: today, named model with observed tokens -> INCLUDED
      insertSession.run(3, "claude-code", "/tmp/s3.jsonl", today.utc_iso, today.utc_iso);
      insertUsage.run(3, "claude-code", "claude-sonnet-4-5", 200, 50, 120, 30, 60, 0, 260, 260, today.utc_iso, "complete", 0, 100);

      // 4: today, NULL model with NULL total_tokens (partial observation, unobserved total) -> grouped separately under model: null
      insertSession.run(4, "claude-code", "/tmp/s4.jsonl", today.utc_iso, null);
      insertUsage.run(4, "claude-code", null, 30, 30, 0, 0, null, null, null, null, today.utc_iso, "partial", 0, 40);

      // 5: today, no session_usage row at all (unobserved) -> grouped with NULL model, observedSessions=0, knownTotalSessions=0
      insertSession.run(5, "claude-code", "/tmp/s5.jsonl", today.utc_iso, today.utc_iso);

      // 6: today, provider-reported genuine zero total -> knownTotalSessions=1, totalTokens=0
      insertSession.run(6, "codex", "/tmp/s6.jsonl", today.utc_iso, today.utc_iso);
      insertUsage.run(6, "codex", "gpt-zero", 0, 0, 0, 0, 0, 0, 0, 0, today.utc_iso, "complete", 0, 20);

      // 7: today, antigravity tool -> INCLUDED
      insertSession.run(7, "antigravity", "/tmp/s7.db", today.utc_iso, today.utc_iso);
      insertUsage.run(7, "antigravity", "gemini-4-neon", 500, 100, 400, 0, 100, 40, 600, 600, today.utc_iso, "complete", 0, 20);

      // 8: tomorrow -> EXCLUDED
      insertSession.run(8, "codex", "/tmp/s8.jsonl", tomorrow.utc_iso, tomorrow.utc_iso);
      insertUsage.run(8, "codex", "gpt-5", 99, 99, 0, 0, 1, 0, 100, 100, tomorrow.utc_iso, "complete", 0, 10);

      const snapshot = await loadUsageDashboardSnapshot(
        {
          async select<T>(query: string, bindValues: unknown[] = []): Promise<T> {
            const params = bindValues as Array<string | number | bigint | null | Uint8Array>;
            return db.prepare(query).all(...params) as T;
          },
        },
        new Date("2026-08-14T08:00:00.000Z"),
      );

      expect(snapshot.supported).toBe(true);
      expect(snapshot.buckets.some((bucket) => bucket.day === dayMinus30.local_day)).toBe(false);
      expect(snapshot.buckets.some((bucket) => bucket.day === tomorrow.local_day)).toBe(false);
      expect(
        snapshot.buckets.every(
          (bucket) =>
            bucket.tool === "claude-code" ||
            bucket.tool === "codex" ||
            bucket.tool === "antigravity",
        ),
      ).toBe(true);

      expect(snapshot.buckets).toEqual([
        {
          day: dayMinus29.local_day,
          tool: "codex",
          model: "gpt-5",
          indexedSessions: 1,
          observedSessions: 1,
          knownTotalSessions: 1,
          completeSessions: 1,
          partialSessions: 0,
          totalTokens: 140,
          inputTokens: 100,
          cacheReadInputTokens: 20,
          cacheCreationInputTokens: 0,
          outputTokens: 40,
          reasoningOutputTokens: 10,
        },
        {
          day: today.local_day,
          tool: "antigravity",
          model: "gemini-4-neon",
          indexedSessions: 1,
          observedSessions: 1,
          knownTotalSessions: 1,
          completeSessions: 1,
          partialSessions: 0,
          totalTokens: 600,
          inputTokens: 500,
          cacheReadInputTokens: 400,
          cacheCreationInputTokens: 0,
          outputTokens: 100,
          reasoningOutputTokens: 40,
        },
        {
          day: today.local_day,
          tool: "claude-code",
          model: null,
          indexedSessions: 2,
          observedSessions: 1,
          knownTotalSessions: 0,
          completeSessions: 0,
          partialSessions: 1,
          totalTokens: 0,
          inputTokens: 30,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          outputTokens: 0,
          reasoningOutputTokens: 0,
        },
        {
          day: today.local_day,
          tool: "claude-code",
          model: "claude-sonnet-4-5",
          indexedSessions: 1,
          observedSessions: 1,
          knownTotalSessions: 1,
          completeSessions: 1,
          partialSessions: 0,
          totalTokens: 260,
          inputTokens: 200,
          cacheReadInputTokens: 120,
          cacheCreationInputTokens: 30,
          outputTokens: 60,
          reasoningOutputTokens: 0,
        },
        {
          day: today.local_day,
          tool: "codex",
          model: "gpt-zero",
          indexedSessions: 1,
          observedSessions: 1,
          knownTotalSessions: 1,
          completeSessions: 1,
          partialSessions: 0,
          totalTokens: 0,
          inputTokens: 0,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          outputTokens: 0,
          reasoningOutputTokens: 0,
        },
      ]);
    } finally {
      db.close();
    }
  });

  it("splits multi-model and subagent sessions by session_usage_events.model without double-counting session totals", async () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("PRAGMA foreign_keys = OFF;");
      db.exec(INITIAL_MIGRATION_SQL);
      db.exec(ANTIGRAVITY_MIGRATION_SQL);
      db.exec("PRAGMA foreign_keys = ON;");

      const today = db
        .prepare(
          `SELECT date('now', 'localtime') AS local_day,
                  strftime('%Y-%m-%dT%H:%M:%fZ', date('now', 'localtime') || ' 12:00:00', 'utc') AS utc_iso`,
        )
        .get() as { local_day: string; utc_iso: string };

      db.prepare("INSERT INTO projects (id, path, name) VALUES (1, '/tmp/multi-model', 'multi-model')").run();
      db.prepare(
        `INSERT INTO sessions (id, project_id, tool, source_path, started_at, ended_at)
         VALUES (1, 1, 'claude-code', '/tmp/m1.jsonl', ?, ?)`,
      ).run(today.utc_iso, today.utc_iso);
      db.prepare(
        `INSERT INTO session_usage (
           session_id, provider, model, input_tokens, base_input_tokens,
           cache_read_input_tokens, cache_creation_input_tokens, output_tokens,
           reasoning_output_tokens, provider_total_tokens, total_tokens,
           observed_at, coverage, covered_from_offset, covered_to_offset
         ) VALUES (1, 'claude-code', 'claude-opus-5-5', 1000, 200, 700, 100, 150, NULL, NULL, 1150, ?, 'complete', 0, 100)`,
      ).run(today.utc_iso);
      const insertEvent = db.prepare(
        `INSERT INTO session_usage_events (
           session_id, provider_message_id, model, input_tokens, base_input_tokens,
           cache_read_input_tokens, cache_creation_input_tokens, output_tokens,
           reasoning_output_tokens, provider_total_tokens, total_tokens, observed_at
         ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
      );
      insertEvent.run("msg_main", "claude-opus-5-5", 600, 100, 450, 50, 100, 700, today.utc_iso);
      insertEvent.run("subagent:agent-1:msg_sub", "claude-sonnet-5-5", 400, 100, 250, 50, 50, 450, today.utc_iso);

      const snapshot = await loadUsageDashboardSnapshot(
        {
          async select<T>(query: string, bindValues: unknown[] = []): Promise<T> {
            const params = bindValues as Array<string | number | bigint | null | Uint8Array>;
            return db.prepare(query).all(...params) as T;
          },
        },
        new Date("2026-08-14T08:00:00.000Z"),
      );

      expect(snapshot.buckets).toEqual([
        {
          day: today.local_day,
          tool: "claude-code",
          model: "claude-opus-5-5",
          indexedSessions: 1,
          observedSessions: 1,
          knownTotalSessions: 1,
          completeSessions: 1,
          partialSessions: 0,
          totalTokens: 700,
          inputTokens: 600,
          cacheReadInputTokens: 450,
          cacheCreationInputTokens: 50,
          outputTokens: 100,
          reasoningOutputTokens: 0,
        },
        {
          day: today.local_day,
          tool: "claude-code",
          model: "claude-sonnet-5-5",
          indexedSessions: 0,
          observedSessions: 0,
          knownTotalSessions: 0,
          completeSessions: 0,
          partialSessions: 0,
          totalTokens: 450,
          inputTokens: 400,
          cacheReadInputTokens: 250,
          cacheCreationInputTokens: 50,
          outputTokens: 50,
          reasoningOutputTokens: 0,
        },
      ]);
    } finally {
      db.close();
    }
  });
});

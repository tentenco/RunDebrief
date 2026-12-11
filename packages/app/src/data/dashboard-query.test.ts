import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  OVERVIEW_QUERY_WITH_USAGE,
  OVERVIEW_QUERY_WITHOUT_USAGE,
  PROJECT_DETAIL_QUERY_WITH_USAGE,
  isMissingSessionUsageTable,
  loadDashboardOverview,
  loadDashboardProjectDetail,
  mapSessionUsage,
  type DashboardQueryReader,
  type DashboardRow,
} from "./dashboard-query";

const messages = {
  projectMissing: "Project missing",
  summaryUnavailable: "Summary unavailable",
};

describe("dashboard scoped queries", () => {
  it("maps one overview object per returned project with summary, usage, live, and degraded states", async () => {
    const select = vi.fn().mockResolvedValue([
      dashboardRow({
        summary_model: "rules-fallback",
        summary_open_items: '["one",2,"two"]',
        summary_next_steps: "malformed",
        summary_decisions: '["Keep the read path",false]',
        summary_key_files: '["packages/app/src/App.tsx",null]',
        summary_blocked_reason: "Waiting for the query contract",
        usage_session_id: 10,
        usage_provider: "codex",
        usage_coverage: "complete",
        usage_covered_from_offset: 0,
        usage_covered_to_offset: 100,
        usage_total_tokens: 0,
        live_pid: 42,
        live_tool: "codex",
      }),
      dashboardRow({
        project_id: 2,
        project_path: "/tmp/empty",
        project_name: "empty",
        session_id: null,
        session_project_id: null,
        session_tool: null,
        summary_id: null,
        summary_model: null,
      }),
    ]);

    const projects = await loadDashboardOverview({ select }, messages.summaryUnavailable);

    expect(projects).toHaveLength(2);
    expect(projects[0]?.summaryState).toBe("degraded");
    expect(projects[0]?.latestSession?.summary?.openItems).toEqual(["one", "two"]);
    expect(projects[0]?.latestSession?.summary?.nextSteps).toEqual([]);
    expect(projects[0]?.latestSession?.summary?.decisions).toEqual([
      "Keep the read path",
    ]);
    expect(projects[0]?.latestSession?.summary?.keyFiles).toEqual([
      "packages/app/src/App.tsx",
    ]);
    expect(projects[0]?.latestSession?.summary?.blockedReason).toBe(
      "Waiting for the query contract",
    );
    expect(projects[0]?.latestSession?.usage?.totalTokens).toBe(0);
    expect(projects[0]?.liveStatus?.pid).toBe(42);
    expect(projects[1]?.latestSession).toBeNull();
    expect(projects[1]?.summaryState).toBe("awaiting-summary");
    expect(select).toHaveBeenCalledOnce();
  });

  it("binds one project id and maps only the returned project sessions in SQL order", async () => {
    const select = vi.fn().mockResolvedValue([
      dashboardRow({ project_id: 7, session_id: 72, session_project_id: 7 }),
      dashboardRow({ project_id: 7, session_id: 71, session_project_id: 7 }),
    ]);

    const detail = await loadDashboardProjectDetail({ select }, 7, messages);

    expect(detail.project.id).toBe(7);
    expect(detail.project.latestSession?.id).toBe(72);
    expect(detail.sessions.map((session) => session.id)).toEqual([72, 71]);
    expect(select).toHaveBeenCalledWith(PROJECT_DETAIL_QUERY_WITH_USAGE, [7]);
  });

  it("accepts an empty project and rejects a missing project", async () => {
    const empty = dashboardRow({
      session_id: null,
      session_project_id: null,
      session_tool: null,
      summary_id: null,
      summary_model: null,
    });
    await expect(
      loadDashboardProjectDetail(
        { select: vi.fn().mockResolvedValue([empty]) },
        1,
        messages,
      ),
    ).resolves.toMatchObject({ sessions: [], project: { latestSession: null } });
    await expect(
      loadDashboardProjectDetail(
        { select: vi.fn().mockResolvedValue([]) },
        99,
        messages,
      ),
    ).rejects.toThrow("Project missing");
  });

  it("falls back only for an old database without session_usage", async () => {
    const select = vi
      .fn()
      .mockRejectedValueOnce(new Error("database error: no such table: session_usage"))
      .mockResolvedValueOnce([dashboardRow()]);
    const projects = await loadDashboardOverview({ select }, messages.summaryUnavailable);

    expect(projects).toHaveLength(1);
    expect(projects[0]?.latestSession?.usage).toBeNull();
    expect(select).toHaveBeenCalledTimes(2);
    expect(select.mock.calls[0]?.[0]).toContain("LEFT JOIN session_usage");
    expect(select.mock.calls[1]?.[0]).not.toContain("session_usage");
  });

  it("does not hide unrelated query errors", async () => {
    const failure = new Error("database is locked");
    await expect(
      loadDashboardOverview(
        { select: vi.fn().mockRejectedValue(failure) },
        messages.summaryUnavailable,
      ),
    ).rejects.toBe(failure);
  });

  it("uses deterministic date/id ties and excludes rules extraction summaries", () => {
    for (const query of [OVERVIEW_QUERY_WITH_USAGE, PROJECT_DETAIL_QUERY_WITH_USAGE]) {
      expect(query).toContain("COALESCE(s.ended_at, s.started_at, '') DESC, s.id DESC");
      expect(query).toContain("COALESCE(sm.generated_at, '') DESC, sm.id DESC");
      expect(query).toContain("sm.model <> 'rules-extraction'");
    }
  });
});

describe("legacy usage mapping", () => {
  it("preserves nullable values and provider zero", () => {
    expect(
      mapSessionUsage(
        dashboardRow({
          usage_session_id: 10,
          usage_provider: "codex",
          usage_model: "gpt-fixture",
          usage_input_tokens: 0,
          usage_output_tokens: 0,
          usage_total_tokens: 0,
          usage_coverage: "complete",
          usage_covered_from_offset: 0,
          usage_covered_to_offset: 120,
        }),
      ),
    ).toMatchObject({
      provider: "codex",
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      coveredFromOffset: 0,
      coveredToOffset: 120,
    });
  });

  it.each([
    "database error: no such table: session_usage",
    "database error: no such table: main.session_usage",
    'database error: no such table: "main"."session_usage"',
    "database error: no such table: [main].[session_usage]",
    "database error: no such table: `main`.`session_usage`",
  ])("accepts the exact missing table identifier: %s", (message) => {
    expect(isMissingSessionUsageTable(new Error(message))).toBe(true);
  });

  it.each([
    "database error: no such table: session_usage_events",
    "database error: no such table: sessions; SELECT * FROM session_usage",
  ])("rejects a different missing table identifier: %s", (message) => {
    expect(isMissingSessionUsageTable(new Error(message))).toBe(false);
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

function createSqliteReader(db: DatabaseSync): DashboardQueryReader {
  return {
    async select<T>(query: string, bindValues: unknown[] = []): Promise<T> {
      const params = bindValues as Array<string | number | bigint | null | Uint8Array>;
      return db.prepare(query).all(...params) as T;
    },
  };
}

function seedDashboardDb(db: DatabaseSync): void {
  db.exec(INITIAL_MIGRATION_SQL);

  // Insert projects out of ID order to verify ORDER BY p.id ASC.
  db.prepare(
    `INSERT INTO projects (id, path, name, client, pinned, hidden, brain_linked, last_activity_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(3, "/tmp/proj-3", "proj-3", null, 0, 0, 0, "2026-08-04T00:00:00.000Z");
  db.prepare(
    `INSERT INTO projects (id, path, name, client, pinned, hidden, brain_linked, last_activity_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(1, "/tmp/proj-1", "proj-1", "Acme", 1, 0, 1, "2026-08-03T09:00:00.000Z");
  db.prepare(
    `INSERT INTO projects (id, path, name, client, pinned, hidden, brain_linked, last_activity_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(2, "/tmp/proj-2", "proj-2", null, 0, 0, 0, null);

  // Project 1 sessions:
  // 101: older ended_at
  // 102: NULL ended_at with started_at matching 103's ended_at (tie broken by id DESC -> 103)
  // 103: same effective timestamp as 102, higher id -> newest session
  const insertSession = db.prepare(
    `INSERT INTO sessions (id, project_id, tool, source_path, started_at, ended_at, git_branch)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  insertSession.run(101, 1, "claude-code", "/tmp/p1-101.jsonl", "2026-08-01T08:00:00.000Z", "2026-08-01T09:00:00.000Z", "main");
  insertSession.run(102, 1, "codex", "/tmp/p1-102.jsonl", "2026-08-03T09:00:00.000Z", null, "feat/tie");
  insertSession.run(103, 1, "codex", "/tmp/p1-103.jsonl", "2026-08-03T08:00:00.000Z", "2026-08-03T09:00:00.000Z", "feat/winner");

  // Project 3 sessions:
  // 301: older non-null ended_at
  // 302: NULL ended_at with newer started_at -> NULL ended_at fallback wins over 301
  // 303: both started_at and ended_at NULL -> oldest
  insertSession.run(301, 3, "claude-code", "/tmp/p3-301.jsonl", "2026-08-01T00:00:00.000Z", "2026-08-02T00:00:00.000Z", "old");
  insertSession.run(302, 3, "claude-code", "/tmp/p3-302.jsonl", "2026-08-04T00:00:00.000Z", null, "active");
  insertSession.run(303, 3, "codex", "/tmp/p3-303.jsonl", null, null, null);

  // Multiple summaries per session, including equal timestamps and newer rules-extraction.
  const insertSummary = db.prepare(
    `INSERT INTO summaries (
       id, session_id, project_id, generated_at, model, state_summary,
       open_items, next_steps, decisions, key_files, blocked, blocked_reason, acknowledged
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insertSummary.run(201, 103, 1, "2026-08-03T09:01:00.000Z", "model-old", "Older summary", "[]", "[]", "[]", "[]", 0, null, 0);
  insertSummary.run(202, 103, 1, "2026-08-03T09:02:00.000Z", "model-tie-low", "Lower id tie", "[]", "[]", "[]", "[]", 0, null, 0);
  insertSummary.run(203, 103, 1, "2026-08-03T09:02:00.000Z", "model-tie-high", "Winning summary 103", '["open-a"]', '["next-a"]', "[]", "[]", 0, null, 0);
  insertSummary.run(204, 103, 1, "2026-08-03T09:05:00.000Z", "rules-extraction", "Must be ignored", "[]", "[]", "[]", "[]", 0, null, 0);

  insertSummary.run(205, 102, 1, "2026-08-03T09:01:00.000Z", "model-102", "Summary 102", "[]", "[]", "[]", "[]", 0, null, 0);
  insertSummary.run(206, 101, 1, "2026-08-01T09:05:00.000Z", "rules-fallback", "Fallback 101", "[]", "[]", "[]", "[]", 1, "Blocked", 0);

  // Project 3 session 302 only has rules-extraction -> summary must be null.
  insertSummary.run(301, 302, 3, "2026-08-04T00:05:00.000Z", "rules-extraction", "Rules only", "[]", "[]", "[]", "[]", 0, null, 0);

  db.prepare(
    `INSERT INTO session_usage (
       session_id, provider, model, input_tokens, base_input_tokens,
       cache_read_input_tokens, cache_creation_input_tokens, output_tokens,
       reasoning_output_tokens, provider_total_tokens, total_tokens,
       observed_at, coverage, covered_from_offset, covered_to_offset
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(103, "codex", "gpt-fixture", 500, 300, 200, 0, 100, 25, 600, 600, "2026-08-03T09:00:00.000Z", "complete", 0, 256);

  db.prepare(
    `INSERT INTO live_status (project_id, pid, tool, tmux_target, detected_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(1, 4242, "codex", "dev:0.1", "2026-08-03T09:03:00.000Z");
}

describe("real SQLite query invariants", () => {
  it("runs OVERVIEW_QUERY_WITH_USAGE with deterministic session/summary selection, 0-session handling, and no duplicate rows", async () => {
    const db = new DatabaseSync(":memory:");
    try {
      seedDashboardDb(db);
      const reader = createSqliteReader(db);

      const rawRows = db.prepare(OVERVIEW_QUERY_WITH_USAGE).all() as Array<{ project_id: number }>;
      expect(rawRows.map((row) => row.project_id)).toEqual([1, 2, 3]);

      const projects = await loadDashboardOverview(reader, messages.summaryUnavailable);
      expect(projects.map((project) => project.id)).toEqual([1, 2, 3]);

      // Project 1: equal effective timestamp tie-broken by id DESC -> 103;
      // equal generated_at tie-broken by id DESC -> 203; rules-extraction (204) excluded.
      expect(projects[0]?.latestSession?.id).toBe(103);
      expect(projects[0]?.latestSession?.summary?.id).toBe(203);
      expect(projects[0]?.latestSession?.summary?.model).toBe("model-tie-high");
      expect(projects[0]?.latestSession?.summary?.stateSummary).toBe("Winning summary 103");
      expect(projects[0]?.latestSession?.usage?.totalTokens).toBe(600);
      expect(projects[0]?.liveStatus?.pid).toBe(4242);
      expect(projects[0]?.summaryState).toBe("ready");

      // Project 2: 0 sessions handled cleanly without dropping project row.
      expect(projects[1]?.latestSession).toBeNull();
      expect(projects[1]?.summaryState).toBe("awaiting-summary");

      // Project 3: NULL ended_at falls back to started_at (302 beats 301 and 303);
      // rules-extraction-only summary leaves summary null.
      expect(projects[2]?.latestSession?.id).toBe(302);
      expect(projects[2]?.latestSession?.summary).toBeNull();
      expect(projects[2]?.summaryState).toBe("awaiting-summary");
    } finally {
      db.close();
    }
  });

  it("runs PROJECT_DETAIL_QUERY_WITH_USAGE scoped to one project in exact newest-first order with latest non-rules summary", async () => {
    const db = new DatabaseSync(":memory:");
    try {
      seedDashboardDb(db);
      const reader = createSqliteReader(db);

      const detail1 = await loadDashboardProjectDetail(reader, 1, messages);
      expect(detail1.project.id).toBe(1);
      expect(detail1.sessions.map((session) => session.id)).toEqual([103, 102, 101]);
      expect(detail1.sessions.every((session) => session.projectId === 1)).toBe(true);
      expect(detail1.sessions.map((session) => session.summary?.id)).toEqual([203, 205, 206]);
      expect(detail1.project.latestSession?.id).toBe(103);
      expect(detail1.project.latestSession?.summary?.id).toBe(203);

      const detail3 = await loadDashboardProjectDetail(reader, 3, messages);
      expect(detail3.sessions.map((session) => session.id)).toEqual([302, 301, 303]);
      expect(detail3.sessions.map((session) => session.summary)).toEqual([null, null, null]);

      const detail2 = await loadDashboardProjectDetail(reader, 2, messages);
      expect(detail2.project.id).toBe(2);
      expect(detail2.project.latestSession).toBeNull();
      expect(detail2.sessions).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("executes OVERVIEW_QUERY_WITHOUT_USAGE on a legacy schema without session_usage", async () => {
    const db = new DatabaseSync(":memory:");
    try {
      seedDashboardDb(db);
      db.exec("DROP TABLE session_usage_events; DROP TABLE session_usage;");
      const reader = createSqliteReader(db);

      const rawRows = db.prepare(OVERVIEW_QUERY_WITHOUT_USAGE).all() as Array<{ project_id: number }>;
      expect(rawRows.map((row) => row.project_id)).toEqual([1, 2, 3]);

      const projects = await loadDashboardOverview(reader, messages.summaryUnavailable);
      expect(projects.map((project) => project.id)).toEqual([1, 2, 3]);
      expect(projects[0]?.latestSession?.id).toBe(103);
      expect(projects[0]?.latestSession?.summary?.id).toBe(203);
      expect(projects[0]?.latestSession?.usage).toBeNull();
    } finally {
      db.close();
    }
  });
});

function dashboardRow(overrides: Partial<DashboardRow> = {}): DashboardRow {
  return {
    project_id: 1,
    project_path: "/tmp/debrief",
    project_name: "debrief",
    project_client: null,
    project_pinned: 0,
    project_hidden: 0,
    project_brain_linked: 0,
    project_last_activity_at: "2026-08-06T01:00:00.000Z",
    session_id: 10,
    session_project_id: 1,
    session_tool: "codex",
    session_started_at: "2026-08-06T00:00:00.000Z",
    session_ended_at: "2026-08-06T01:00:00.000Z",
    session_git_branch: "harness/performance-foundation",
    summary_id: 20,
    summary_generated_at: "2026-08-06T01:01:00.000Z",
    summary_model: "fixture-model",
    summary_state_summary: "Scoped data loaded.",
    summary_open_items: "[]",
    summary_next_steps: "[]",
    summary_decisions: "[]",
    summary_key_files: "[]",
    summary_blocked: 0,
    summary_blocked_reason: null,
    summary_acknowledged: 0,
    live_pid: null,
    live_tool: null,
    live_tmux_target: null,
    live_detected_at: null,
    ...overrides,
  };
}

const _readerContract: DashboardQueryReader | null = null;
void _readerContract;

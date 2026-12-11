import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DashboardRow } from "./dashboard-query";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  load: vi.fn(),
  select: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/plugin-sql", () => ({
  default: { load: mocks.load },
}));

import { TurnLogPageError } from "../lib/turn-log-pages";
import { SqliteRepository } from "./sqlite-repository";

describe("SqliteRepository scoped data plane", () => {
  beforeEach(() => {
    mocks.invoke.mockReset();
    mocks.load.mockReset();
    mocks.select.mockReset();
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "get_index_revision") return "7:19";
      if (command === "get_database_url") return "sqlite:/tmp/debrief.db?mode=ro";
      return undefined;
    });
    mocks.load.mockResolvedValue({ select: mocks.select });
    mocks.select.mockImplementation(async (query: string, binds?: unknown[]) => {
      if (query.includes("WITH selected_project")) {
        expect(binds).toEqual([1]);
        return [dashboardRow({ session_id: 11, summary_id: 21 })];
      }
      return [dashboardRow()];
    });
  });

  it("requests original inputs independently of responses without opening SQL", async () => {
    const repository = new SqliteRepository();
    await repository.loadSessionTurnLog(10, 20);
    expect(mocks.invoke).toHaveBeenCalledWith("get_session_turn_log", { sessionId: 10, limit: 20, inputsOnly: true });
    expect(mocks.load).not.toHaveBeenCalled();
  });

  it("routes exact earlier cursors through the native page command without opening SQL", async () => {
    const repository = new SqliteRepository();
    mocks.invoke.mockResolvedValueOnce({ sessionId: 10 });
    await repository.loadSessionTurnLog(10, 20, "revision:40");
    expect(mocks.invoke).toHaveBeenCalledWith("get_earlier_session_turn_log", { sessionId: 10, cursor: "revision:40", inputsOnly: true });
    expect(mocks.load).not.toHaveBeenCalled();
  });
  it("maps only the native typed page categories and discards arbitrary error text", async () => {
    const repository = new SqliteRepository();
    for (const [native, kind] of [["stale_cursor", "stale"], ["page_budget_exceeded", "budget"], ["PRIVATE_PATH_SQL", "read"], [new Error("stale_cursor"), "read"]] as const) {
      mocks.invoke.mockRejectedValueOnce(native);
      try { await repository.loadSessionTurnLog(10, 20, "revision:40"); throw new Error("expected rejection"); }
      catch (error) { expect(error).toBeInstanceOf(TurnLogPageError); expect((error as TurnLogPageError).kind).toBe(kind); expect(String(error)).not.toContain("PRIVATE"); }
    }
  });

  it("invokes the single atomic metadata command with the complete pair", async () => {
    const repository = new SqliteRepository();

    await repository.updateProject(42, {
      name: "Renamed",
      client: "Example Co",
    });

    expect(mocks.invoke).toHaveBeenCalledOnce();
    expect(mocks.invoke).toHaveBeenCalledWith("set_project_metadata", {
      projectId: 42,
      name: "Renamed",
      client: "Example Co",
    });
  });

  it("rejects incomplete metadata pairs before invoking any write", async () => {
    const repository = new SqliteRepository();

    await expect(
      repository.updateProject(42, { name: "Renamed" }),
    ).rejects.toThrow("Project metadata updates require both name and client.");
    await expect(
      repository.updateProject(42, { client: null }),
    ).rejects.toThrow("Project metadata updates require both name and client.");

    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it("keeps pin and hidden writes independent around one metadata write", async () => {
    const repository = new SqliteRepository();

    await repository.updateProject(42, {
      pinned: true,
      hidden: false,
      name: "Renamed",
      client: null,
    });

    expect(mocks.invoke.mock.calls).toEqual([
      ["set_project_pinned", { projectId: 42, pinned: true }],
      ["set_project_hidden", { projectId: 42, hidden: false }],
      [
        "set_project_metadata",
        { projectId: 42, name: "Renamed", client: null },
      ],
    ]);
  });

  it("retries URL resolution after a transient first failure", async () => {
    const repository = new SqliteRepository();
    let attempts = 0;
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command !== "get_database_url") return undefined;
      attempts += 1;
      if (attempts === 1) throw new Error("database URL unavailable");
      return "sqlite:/tmp/debrief.db?mode=ro";
    });

    await expect(repository.loadSnapshot()).rejects.toThrow(
      "database URL unavailable",
    );
    await expect(repository.loadSnapshot()).resolves.toMatchObject({
      projects: [{ id: 1 }],
    });

    expect(attempts).toBe(2);
    expect(mocks.load).toHaveBeenCalledOnce();
  });

  it("retries Database.load after a transient first failure", async () => {
    const repository = new SqliteRepository();
    mocks.load
      .mockRejectedValueOnce(new Error("database load unavailable"))
      .mockResolvedValue({ select: mocks.select });

    await expect(repository.loadSnapshot()).rejects.toThrow(
      "database load unavailable",
    );
    await expect(repository.loadSnapshot()).resolves.toMatchObject({
      projects: [{ id: 1 }],
    });

    expect(databaseUrlCalls()).toBe(2);
    expect(mocks.load).toHaveBeenCalledTimes(2);
  });

  it("retries when the database-loaded checkpoint fails", async () => {
    const repository = new SqliteRepository();
    let checkpointAttempts = 0;
    mocks.invoke.mockImplementation(
      async (command: string, payload?: { name?: string }) => {
        if (command === "get_database_url") {
          return "sqlite:/tmp/debrief.db?mode=ro";
        }
        if (
          command === "report_frontend_event" &&
          payload?.name === "database-loaded"
        ) {
          checkpointAttempts += 1;
          if (checkpointAttempts === 1) {
            throw new Error("checkpoint unavailable");
          }
        }
        return undefined;
      },
    );

    await expect(repository.loadSnapshot()).rejects.toThrow(
      "checkpoint unavailable",
    );
    await expect(repository.loadSnapshot()).resolves.toMatchObject({
      projects: [{ id: 1 }],
    });

    expect(checkpointAttempts).toBe(2);
    expect(mocks.load).toHaveBeenCalledTimes(2);
  });

  it("shares one in-flight connection across concurrent reads", async () => {
    const repository = new SqliteRepository();
    const databaseUrl = deferred<string>();
    mocks.invoke.mockImplementation((command: string) => {
      if (command === "get_database_url") return databaseUrl.promise;
      return Promise.resolve(undefined);
    });

    const first = repository.loadProjectDetail(1);
    const second = repository.loadProjectDetail(1);

    expect(databaseUrlCalls()).toBe(1);
    databaseUrl.resolve("sqlite:/tmp/debrief.db?mode=ro");
    await expect(Promise.all([first, second])).resolves.toHaveLength(2);

    expect(mocks.load).toHaveBeenCalledOnce();
    expect(mocks.select).toHaveBeenCalledTimes(2);
  });

  it("caches a successful connection for later reads", async () => {
    const repository = new SqliteRepository();

    await repository.loadProjectDetail(1);
    await repository.loadProjectDetail(1);

    expect(databaseUrlCalls()).toBe(1);
    expect(mocks.load).toHaveBeenCalledOnce();
    expect(databaseCheckpointCalls("database-loaded")).toBe(1);
    expect(mocks.select).toHaveBeenCalledTimes(2);
  });

  it("isolates connection and startup diagnostic state per instance", async () => {
    const first = new SqliteRepository();
    const second = new SqliteRepository();

    await first.loadSnapshot();
    await first.loadSnapshot();
    await second.loadSnapshot();

    expect(databaseUrlCalls()).toBe(2);
    expect(mocks.load).toHaveBeenCalledTimes(2);
    expect(databaseCheckpointCalls("database-loaded")).toBe(2);
    expect(databaseCheckpointCalls("data-loaded")).toBe(2);
  });

  it("invokes the native observer and delegates to one overview plus one bound detail query", async () => {
    const repository = new SqliteRepository();

    await expect(repository.loadIndexRevision()).resolves.toBe("7:19");
    const snapshot = await repository.loadSnapshot();
    const detail = await repository.loadProjectDetail(1);

    expect(snapshot.projects).toHaveLength(1);
    expect(detail.project.id).toBe(1);
    expect(detail.sessions.map((session) => session.id)).toEqual([11]);
    expect(mocks.load).toHaveBeenCalledOnce();
    expect(mocks.select).toHaveBeenCalledTimes(2);
    expect(mocks.invoke).toHaveBeenCalledWith("get_index_revision");
    expect(mocks.invoke).toHaveBeenCalledWith("get_database_url");
  });
});

function databaseUrlCalls(): number {
  return mocks.invoke.mock.calls.filter(
    ([command]) => command === "get_database_url",
  ).length;
}

function databaseCheckpointCalls(name: string): number {
  return mocks.invoke.mock.calls.filter(
    ([command, payload]) =>
      command === "report_frontend_event" &&
      (payload as { name?: string } | undefined)?.name === name,
  ).length;
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T): void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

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

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase } from "../db.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      fs.rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe("database migration", () => {
  it("upgrades an existing database additively and idempotently", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "debrief-db-"));
    temporaryDirectories.push(root);
    const dbPath = path.join(root, "debrief.db");
    const legacy = new Database(dbPath);
    legacy.exec(`
      CREATE TABLE projects (
        id INTEGER PRIMARY KEY,
        path TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL
      );
      CREATE TABLE sessions (
        id INTEGER PRIMARY KEY,
        project_id INTEGER REFERENCES projects(id),
        tool TEXT,
        source_path TEXT UNIQUE,
        scan_offset INTEGER DEFAULT 0
      );
      INSERT INTO projects (id, path, name)
      VALUES (1, '/REDACTED/existing', 'existing');
      INSERT INTO sessions (
        id, project_id, tool, source_path, scan_offset
      ) VALUES (
        2, 1, 'codex', '/REDACTED/session.jsonl', 123
      );
    `);
    legacy.close();

    const migrated = openDatabase(dbPath);
    expect(
      migrated
        .prepare("SELECT id, scan_offset FROM sessions WHERE id = 2")
        .get(),
    ).toEqual({ id: 2, scan_offset: 123 });
    expect(
      migrated
        .prepare(
          `SELECT name FROM sqlite_master
           WHERE type = 'table'
             AND name IN ('session_usage', 'session_usage_events')
           ORDER BY name`,
        )
        .all(),
    ).toEqual([
      { name: "session_usage" },
      { name: "session_usage_events" },
    ]);
    migrated.close();

    const reopened = openDatabase(dbPath);
    expect(
      reopened
        .prepare(
          "SELECT COUNT(*) AS count FROM session_usage_events",
        )
        .get(),
    ).toEqual({ count: 0 });
    reopened.close();
  });

  it("applies 003_indexes.sql idempotently, enables index search plans, and rolls back cleanly (D-052)", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "debrief-db-idx-"));
    temporaryDirectories.push(root);
    const dbPath = path.join(root, "debrief.db");
    const db = openDatabase(dbPath);
    try {
      const indexes = (
        db
          .prepare(
            `SELECT name FROM sqlite_master
             WHERE type = 'index' AND name LIKE 'idx_%'
             ORDER BY name`,
          )
          .all() as Array<{ name: string }>
      ).map((row) => row.name);
      expect(indexes).toEqual([
        "idx_sessions_activity",
        "idx_sessions_project_activity",
        "idx_summaries_project_session",
        "idx_summaries_session_model_gen",
      ]);
      expect(db.pragma("user_version", { simple: true })).toBe(3);

      db.exec(`
        INSERT INTO projects (id, path, name) VALUES (1, '/fixture/p1', 'p1');
        INSERT INTO sessions (id, project_id, tool, source_path, started_at, ended_at)
        VALUES (10, 1, 'codex', '/fixture/s10.jsonl', '2026-12-08T00:00:00Z', '2026-12-08T01:00:00Z');
        INSERT INTO summaries (id, session_id, project_id, generated_at, model, state_summary)
        VALUES (100, 10, 1, '2026-12-08T01:01:00Z', 'rules-extraction', 'summary');
      `);

      const sessionPlan = (
        db
          .prepare(
            `EXPLAIN QUERY PLAN
             SELECT id FROM sessions
             WHERE project_id = ?
             ORDER BY COALESCE(ended_at, started_at, '') DESC, id DESC`,
          )
          .all(1) as Array<{ detail: string }>
      ).map((row) => row.detail);
      expect(sessionPlan.some((line) => line.includes("idx_sessions_project_activity"))).toBe(true);

      const summaryPlan = (
        db
          .prepare(
            `EXPLAIN QUERY PLAN
             SELECT id FROM summaries
             WHERE session_id = ? AND model = 'rules-extraction'
             ORDER BY COALESCE(generated_at, '') DESC, id DESC`,
          )
          .all(10) as Array<{ detail: string }>
      ).map((row) => row.detail);
      expect(summaryPlan.some((line) => line.includes("idx_summaries_session_model_gen"))).toBe(true);

      // Verify clean rollback without row loss
      db.exec(`
        DROP INDEX IF EXISTS idx_sessions_project_activity;
        DROP INDEX IF EXISTS idx_sessions_activity;
        DROP INDEX IF EXISTS idx_summaries_session_model_gen;
        DROP INDEX IF EXISTS idx_summaries_project_session;
        PRAGMA user_version = 2;
      `);
      expect(db.pragma("foreign_key_check")).toEqual([]);
      expect(db.pragma("quick_check", { simple: true })).toBe("ok");
      expect(db.prepare("SELECT COUNT(*) AS n FROM summaries").get()).toEqual({ n: 1 });
    } finally {
      db.close();
    }

    // Reopening re-applies 003_indexes.sql idempotently
    const reopened = openDatabase(dbPath);
    try {
      expect(reopened.pragma("user_version", { simple: true })).toBe(3);
      expect(reopened.prepare("SELECT COUNT(*) AS n FROM summaries").get()).toEqual({ n: 1 });
    } finally {
      reopened.close();
    }
  });
});

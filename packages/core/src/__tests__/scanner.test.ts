import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { ClaudeCodeAdapter } from "../adapters/claude-code.js";
import { CodexAdapter } from "../adapters/codex.js";
import { GitAdapter } from "../adapters/git.js";
import { openDatabase } from "../db.js";
import { buildDigest, Scanner } from "../scanner.js";
import type { RuleExtraction, SessionAdapter } from "../types.js";
import { silentLogger } from "./helpers.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      fs.rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe("Scanner", () => {
  it("persists extraction and offsets, then reports zero new bytes", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "debrief-scan-"));
    temporaryDirectories.push(root);
    const codexRoot = path.join(root, "codex", "2026", "01", "03");
    await fs.mkdir(codexRoot, { recursive: true });
    await fs.copyFile(
      path.resolve("packages/core/fixtures/codex/rollout.jsonl"),
      path.join(codexRoot, "rollout.jsonl"),
    );
    const db = openDatabase(path.join(root, "debrief.db"));
    const logger = silentLogger();
    const scanner = new Scanner(
      db,
      [
        new ClaudeCodeAdapter(path.join(root, "missing-claude"), logger),
        new CodexAdapter(path.join(root, "codex"), logger),
      ],
      new GitAdapter(logger),
      logger,
    );

    const first = await scanner.scan();
    const second = await scanner.scan();
    const session = db
      .prepare("SELECT scan_offset FROM sessions")
      .get() as { scan_offset: number };
    const summary = db
      .prepare(
        "SELECT model, state_summary, key_files FROM summaries WHERE session_id IS NOT NULL",
      )
      .get() as {
      model: string;
      state_summary: string;
      key_files: string;
    };

    expect(first.parsedBytes).toBeGreaterThan(0);
    expect(second.parsedBytes).toBe(0);
    expect(session.scan_offset).toBe(first.parsedBytes);
    expect(summary.model).toBe("rules-extraction");
    expect(JSON.parse(summary.state_summary)).toMatchObject({
      version: 1,
      digest: "The fixture-safe example was added.",
      messages: expect.arrayContaining([
        expect.objectContaining({ role: "user" }),
      ]),
      git: null,
    });
    expect(JSON.parse(summary.key_files)).toEqual(["src/example.ts"]);
    db.close();
  });

  it("atomically replaces restarted session state and invalidates only its final summaries", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "debrief-source-restart-"),
    );
    temporaryDirectories.push(root);
    const codexRoot = path.join(root, "codex");
    const projectPath = path.join(root, "project");
    const replacedPath = path.join(codexRoot, "replaced.jsonl");
    const siblingPath = path.join(codexRoot, "sibling.jsonl");
    await fs.mkdir(codexRoot);
    await fs.mkdir(projectPath);

    const oldContent = codexSessionEvidence({
      projectPath,
      outcome: `Superseded outcome ${"x".repeat(2_048)}`,
      touchedFile: "src/old.ts",
      startedAt: "2026-01-01T00:00:00.000Z",
      endedAt: "2026-01-04T00:00:00.000Z",
      totalTokens: 120,
    });
    const siblingContent = codexSessionEvidence({
      projectPath,
      outcome: "Sibling outcome",
      touchedFile: "src/sibling.ts",
      startedAt: "2026-01-03T00:00:00.000Z",
      endedAt: "2026-01-03T00:05:00.000Z",
      totalTokens: 30,
    });
    await fs.writeFile(replacedPath, oldContent);
    await fs.writeFile(siblingPath, siblingContent);
    await fs.utimes(
      replacedPath,
      new Date("2026-01-04T00:00:00.000Z"),
      new Date("2026-01-04T00:00:00.000Z"),
    );
    await fs.utimes(
      siblingPath,
      new Date("2026-01-03T00:05:00.000Z"),
      new Date("2026-01-03T00:05:00.000Z"),
    );

    const logger = silentLogger();
    const db = openDatabase(path.join(root, "debrief.db"));
    const scanner = new Scanner(
      db,
      [new CodexAdapter(codexRoot, logger)],
      new GitAdapter(logger),
      logger,
    );
    await scanner.scan({ targetSourcePaths: [siblingPath] });

    const project = db
      .prepare(
        "SELECT id, last_activity_at FROM projects WHERE path = ?",
      )
      .get(projectPath) as { id: number; last_activity_at: string | null };
    const replacedSession = db
      .prepare(
        `SELECT id, scan_offset, started_at, ended_at
         FROM sessions WHERE source_path = ?`,
      )
      .get(replacedPath) as {
      id: number;
      scan_offset: number;
      started_at: string | null;
      ended_at: string | null;
    };
    const siblingSession = db
      .prepare("SELECT id FROM sessions WHERE source_path = ?")
      .get(siblingPath) as { id: number };
    const rule = db
      .prepare(
        `SELECT id, generated_at, state_summary, key_files
         FROM summaries
         WHERE session_id = ? AND model = 'rules-extraction'`,
      )
      .get(replacedSession.id) as {
      id: number;
      generated_at: string;
      state_summary: string;
      key_files: string;
    };
    db.prepare(
      `UPDATE projects SET name = 'Custom project', client = 'Custom client'
       WHERE id = ?`,
    ).run(project.id);
    db.prepare(
      "UPDATE sessions SET git_branch = 'superseded/branch' WHERE id = ?",
    ).run(replacedSession.id);
    db.prepare(
      `INSERT INTO summaries (
         session_id, project_id, generated_at, model, state_summary, acknowledged
       ) VALUES (?, ?, '2026-01-04T01:00:00.000Z', 'fixture-model', 'old final', 1),
                (?, ?, '2026-01-04T02:00:00.000Z', 'rules-fallback', 'old fallback', 0),
                (?, ?, '2026-01-03T01:00:00.000Z', 'fixture-model', 'sibling final', 0)`,
    ).run(
      replacedSession.id,
      project.id,
      replacedSession.id,
      project.id,
      siblingSession.id,
      project.id,
    );

    expect(project.last_activity_at).toBe("2026-01-04T00:00:00.000Z");

    const malformedReplacement = `${JSON.stringify({
      timestamp: "2026-01-02T00:00:00.000Z",
      type: "session_meta",
      payload: { cwd: projectPath },
    })}\n{malformed json}\n`;
    expect(Buffer.byteLength(malformedReplacement)).toBeLessThan(
      replacedSession.scan_offset,
    );
    await fs.writeFile(replacedPath, malformedReplacement);
    expect(
      await scanner.scan({ targetSourcePaths: [replacedPath] }),
    ).toMatchObject({ skippedFiles: 1 });
    expect(
      db
        .prepare(
          `SELECT scan_offset, started_at, ended_at, git_branch
           FROM sessions WHERE id = ?`,
        )
        .get(replacedSession.id),
    ).toEqual({
      scan_offset: replacedSession.scan_offset,
      started_at: replacedSession.started_at,
      ended_at: replacedSession.ended_at,
      git_branch: "superseded/branch",
    });
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS count FROM summaries WHERE session_id = ?",
        )
        .get(replacedSession.id),
    ).toEqual({ count: 3 });

    const replacementContent = codexSessionEvidence({
      projectPath,
      outcome: "Replacement outcome",
      touchedFile: "src/replacement.ts",
      startedAt: "2026-01-02T00:00:00.000Z",
      endedAt: "2026-01-02T00:05:00.000Z",
      totalTokens: 7,
    });
    expect(Buffer.byteLength(replacementContent)).toBeLessThan(
      replacedSession.scan_offset,
    );
    await fs.writeFile(replacedPath, replacementContent);
    db.exec(`CREATE TEMP TRIGGER fail_replacement_usage
      BEFORE INSERT ON session_usage
      BEGIN
        SELECT RAISE(ABORT, 'forced replacement persistence failure');
      END`);

    expect(
      await scanner.scan({ targetSourcePaths: [replacedPath] }),
    ).toMatchObject({ skippedFiles: 1 });
    expect(
      db
        .prepare(
          `SELECT scan_offset, started_at, ended_at, git_branch
           FROM sessions WHERE id = ?`,
        )
        .get(replacedSession.id),
    ).toEqual({
      scan_offset: replacedSession.scan_offset,
      started_at: replacedSession.started_at,
      ended_at: replacedSession.ended_at,
      git_branch: "superseded/branch",
    });
    expect(
      db
        .prepare(
          `SELECT state_summary, key_files FROM summaries WHERE id = ?`,
        )
        .get(rule.id),
    ).toEqual({ state_summary: rule.state_summary, key_files: rule.key_files });
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS count FROM summaries WHERE session_id = ?",
        )
        .get(replacedSession.id),
    ).toEqual({ count: 3 });
    expect(
      db.prepare("SELECT last_activity_at FROM projects WHERE id = ?").get(
        project.id,
      ),
    ).toEqual({ last_activity_at: "2026-01-04T00:00:00.000Z" });
    expect(
      db
        .prepare("SELECT total_tokens FROM session_usage WHERE session_id = ?")
        .get(replacedSession.id),
    ).toEqual({ total_tokens: 120 });

    db.exec("DROP TRIGGER fail_replacement_usage");
    const replacement = await scanner.scan({
      targetSourcePaths: [replacedPath],
    });
    const updatedSession = db
      .prepare(
        `SELECT id, scan_offset, started_at, ended_at, git_branch
         FROM sessions WHERE id = ?`,
      )
      .get(replacedSession.id);
    const updatedRule = db
      .prepare(
        `SELECT id, generated_at, state_summary, key_files
         FROM summaries
         WHERE session_id = ? AND model = 'rules-extraction'`,
      )
      .get(replacedSession.id) as {
      id: number;
      generated_at: string;
      state_summary: string;
      key_files: string;
    };
    const updatedExtraction = JSON.parse(updatedRule.state_summary) as {
      digest: string;
      messages: Array<{ text: string }>;
    };

    expect(replacement).toMatchObject({ parsedFiles: 1, skippedFiles: 0 });
    expect(updatedSession).toEqual({
      id: replacedSession.id,
      scan_offset: Buffer.byteLength(replacementContent),
      started_at: "2026-01-02T00:00:00.000Z",
      ended_at: "2026-01-02T00:05:00.000Z",
      git_branch: null,
    });
    expect(updatedRule.id).toBe(rule.id);
    expect(updatedRule.generated_at).toBe("2026-01-02T00:05:00.000Z");
    expect(updatedExtraction).toMatchObject({
      digest: "Replacement outcome",
      messages: [{ text: "Replacement outcome" }],
    });
    expect(JSON.parse(updatedRule.key_files)).toEqual(["src/replacement.ts"]);
    expect(
      db
        .prepare(
          `SELECT model, state_summary
           FROM summaries
           WHERE session_id = ? AND model <> 'rules-extraction'`,
        )
        .all(replacedSession.id),
    ).toEqual([]);
    expect(
      db
        .prepare(
          `SELECT model, state_summary
           FROM summaries
           WHERE session_id = ? AND model <> 'rules-extraction'`,
        )
        .all(siblingSession.id),
    ).toEqual([{ model: "fixture-model", state_summary: "sibling final" }]);
    expect(
      db
        .prepare(
          `SELECT provider, total_tokens, coverage,
                  covered_from_offset, covered_to_offset
           FROM session_usage WHERE session_id = ?`,
        )
        .get(replacedSession.id),
    ).toEqual({
      provider: "codex",
      total_tokens: 7,
      coverage: "complete",
      covered_from_offset: 0,
      covered_to_offset: Buffer.byteLength(replacementContent),
    });
    expect(
      db
        .prepare(
          "SELECT name, client, last_activity_at FROM projects WHERE id = ?",
        )
        .get(project.id),
    ).toEqual({
      name: "Custom project",
      client: "Custom client",
      last_activity_at: "2026-01-03T00:05:00.000Z",
    });
    db.close();
  });

  it("uses a lower parsed next offset as restart evidence and can clear sole-session activity", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "debrief-parser-restart-evidence-"),
    );
    temporaryDirectories.push(root);
    const projectPath = path.join(root, "project");
    const sourcePath = path.join(root, "session.jsonl");
    await fs.mkdir(projectPath);
    const extractions: RuleExtraction[] = [
      ruleExtraction("Original outcome", "2026-01-04T00:00:00.000Z"),
      ruleExtraction("Parser-detected replacement", "2026-01-02T00:00:00.000Z"),
      ruleExtraction("Timestamp-free replacement", null),
    ];
    const offsets = [100, 40, 20];
    let parseIndex = 0;
    const adapter: SessionAdapter = {
      tool: "codex",
      async *discover() {
        yield {
          sourcePath,
          projectPath,
          tool: "codex",
          mtimeMs: parseIndex,
          sourceSizeBytes: 100,
          metadataBytesRead: 0,
        };
      },
      async parseIncrement() {
        const index = parseIndex;
        parseIndex += 1;
        return {
          ok: true,
          bytesParsed: offsets[index]!,
          nextOffset: offsets[index]!,
          extraction: extractions[index]!,
        };
      },
    };
    const logger = silentLogger();
    const db = openDatabase(path.join(root, "debrief.db"));
    const scanner = new Scanner(db, [adapter], new GitAdapter(logger), logger);

    await scanner.scan();
    const session = db
      .prepare("SELECT id FROM sessions WHERE source_path = ?")
      .get(sourcePath) as { id: number };
    const project = db
      .prepare("SELECT id FROM projects WHERE path = ?")
      .get(projectPath) as { id: number };
    const rule = db
      .prepare(
        "SELECT id FROM summaries WHERE session_id = ? AND model = 'rules-extraction'",
      )
      .get(session.id) as { id: number };
    db.prepare(
      `INSERT INTO summaries (
         session_id, project_id, generated_at, model, state_summary
       ) VALUES (?, ?, '2026-01-04T01:00:00.000Z', 'fixture-model', 'old final')`,
    ).run(session.id, project.id);

    await scanner.scan();
    expect(
      db
        .prepare(
          `SELECT scan_offset, started_at, ended_at
           FROM sessions WHERE id = ?`,
        )
        .get(session.id),
    ).toEqual({
      scan_offset: 40,
      started_at: "2026-01-02T00:00:00.000Z",
      ended_at: "2026-01-02T00:00:00.000Z",
    });
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS count FROM summaries WHERE session_id = ? AND model <> 'rules-extraction'",
        )
        .get(session.id),
    ).toEqual({ count: 0 });
    const replacementRule = db
      .prepare("SELECT id, state_summary FROM summaries WHERE id = ?")
      .get(rule.id) as { id: number; state_summary: string };
    expect(replacementRule.id).toBe(rule.id);
    expect(JSON.parse(replacementRule.state_summary)).toMatchObject({
      digest: "Parser-detected replacement",
      messages: [{ text: "Parser-detected replacement" }],
    });

    db.prepare(
      `INSERT INTO summaries (
         session_id, project_id, generated_at, model, state_summary
       ) VALUES (?, ?, '2026-01-02T01:00:00.000Z', 'fixture-model', 'replacement final')`,
    ).run(session.id, project.id);
    await scanner.scan();
    expect(
      db
        .prepare(
          `SELECT scan_offset, started_at, ended_at
           FROM sessions WHERE id = ?`,
        )
        .get(session.id),
    ).toEqual({ scan_offset: 20, started_at: null, ended_at: null });
    expect(
      db.prepare("SELECT last_activity_at FROM projects WHERE id = ?").get(
        project.id,
      ),
    ).toEqual({ last_activity_at: null });
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS count FROM summaries WHERE session_id = ? AND model <> 'rules-extraction'",
        )
        .get(session.id),
    ).toEqual({ count: 0 });
    db.close();
  });

  it("preserves user-owned project metadata across unchanged and changed-source scans", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "debrief-project-metadata-"),
    );
    temporaryDirectories.push(root);
    const codexRoot = path.join(root, "codex");
    const projectPath = path.join(root, "filesystem-project");
    const sourcePath = path.join(codexRoot, "session.jsonl");
    const initialTimestamp = "2026-01-01T00:00:00.000Z";
    await fs.mkdir(codexRoot);
    await fs.mkdir(projectPath);
    await fs.writeFile(
      sourcePath,
      codexSession(projectPath, "Initial outcome", initialTimestamp),
    );

    const logger = silentLogger();
    const db = openDatabase(path.join(root, "debrief.db"));
    const scanner = new Scanner(
      db,
      [new CodexAdapter(codexRoot, logger)],
      new GitAdapter(logger),
      logger,
    );

    await scanner.scan();
    const initialProject = db
      .prepare(
        "SELECT id, name, client, last_activity_at FROM projects WHERE path = ?",
      )
      .get(projectPath) as {
      id: number;
      name: string;
      client: string | null;
      last_activity_at: string | null;
    };
    const initialOffset = (
      db.prepare("SELECT scan_offset FROM sessions").get() as {
        scan_offset: number;
      }
    ).scan_offset;
    const initialExtraction = (
      db
        .prepare(
          "SELECT state_summary FROM summaries WHERE model = 'rules-extraction'",
        )
        .get() as { state_summary: string }
    ).state_summary;

    expect(initialProject).toMatchObject({
      name: "filesystem-project",
      client: null,
      last_activity_at: initialTimestamp,
    });

    const customName = "客戶自訂專案";
    const customClient = "Tenten 客戶";
    db.prepare("UPDATE projects SET name = ?, client = ? WHERE id = ?").run(
      customName,
      customClient,
      initialProject.id,
    );

    const unchanged = await scanner.scan();
    const unchangedProject = db
      .prepare(
        "SELECT name, client, last_activity_at FROM projects WHERE id = ?",
      )
      .get(initialProject.id);

    expect(unchanged).toMatchObject({
      parsedFiles: 0,
      unchangedFiles: 1,
      parsedBytes: 0,
    });
    expect(unchangedProject).toEqual({
      name: customName,
      client: customClient,
      last_activity_at: initialTimestamp,
    });
    expect(
      (
        db.prepare("SELECT scan_offset FROM sessions").get() as {
          scan_offset: number;
        }
      ).scan_offset,
    ).toBe(initialOffset);
    expect(
      (
        db
          .prepare(
            "SELECT state_summary FROM summaries WHERE model = 'rules-extraction'",
          )
          .get() as { state_summary: string }
      ).state_summary,
    ).toBe(initialExtraction);

    const changedTimestamp = "2026-01-02T00:00:00.000Z";
    const appendedRecord = `${JSON.stringify({
      timestamp: changedTimestamp,
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "Changed outcome" }],
      },
    })}\n`;
    await fs.appendFile(sourcePath, appendedRecord);
    await fs.utimes(
      sourcePath,
      new Date(changedTimestamp),
      new Date(changedTimestamp),
    );

    const changed = await scanner.scan();
    const changedProject = db
      .prepare(
        "SELECT name, client, last_activity_at FROM projects WHERE id = ?",
      )
      .get(initialProject.id);
    const changedOffset = (
      db.prepare("SELECT scan_offset FROM sessions").get() as {
        scan_offset: number;
      }
    ).scan_offset;
    const changedExtraction = JSON.parse(
      (
        db
          .prepare(
            "SELECT state_summary FROM summaries WHERE model = 'rules-extraction'",
          )
          .get() as { state_summary: string }
      ).state_summary,
    ) as { digest: string };

    expect(changed).toMatchObject({
      parsedFiles: 1,
      unchangedFiles: 0,
      parsedBytes: Buffer.byteLength(appendedRecord),
    });
    expect(changedProject).toEqual({
      name: customName,
      client: customClient,
      last_activity_at: changedTimestamp,
    });
    expect(changedOffset).toBe(initialOffset + Buffer.byteLength(appendedRecord));
    expect(changedExtraction.digest).toBe("Changed outcome");

    db.prepare("UPDATE projects SET name = '' WHERE id = ?").run(
      initialProject.id,
    );
    await scanner.scan();
    expect(
      db.prepare("SELECT name, client FROM projects WHERE id = ?").get(
        initialProject.id,
      ),
    ).toEqual({ name: "", client: customClient });
    db.close();
  });

  it("discovers historical metadata but parses only the newest session per project", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "debrief-select-"));
    temporaryDirectories.push(root);
    const codexRoot = path.join(root, "codex");
    const projectPath = path.join(root, "project");
    await fs.mkdir(codexRoot);
    await fs.mkdir(projectPath);
    const olderPath = path.join(codexRoot, "older.jsonl");
    const newerPath = path.join(codexRoot, "newer.jsonl");
    await fs.writeFile(
      olderPath,
      codexSession(
        projectPath,
        `Older recap candidate ${"x".repeat(1024 * 1024)}`,
        "2026-01-01T00:00:00.000Z",
      ),
    );
    const newerContent = codexSession(
      projectPath,
      "Newest recap candidate",
      "2026-01-02T00:00:00.000Z",
    );
    await fs.writeFile(newerPath, newerContent);
    await fs.utimes(
      olderPath,
      new Date("2026-01-01T00:00:00.000Z"),
      new Date("2026-01-01T00:00:00.000Z"),
    );
    await fs.utimes(
      newerPath,
      new Date("2026-01-02T00:00:00.000Z"),
      new Date("2026-01-02T00:00:00.000Z"),
    );

    const logger = silentLogger();
    const db = openDatabase(path.join(root, "debrief.db"));
    const scanner = new Scanner(
      db,
      [new CodexAdapter(codexRoot, logger)],
      new GitAdapter(logger),
      logger,
    );

    const first = await scanner.scan();
    const second = await scanner.scan();
    const targeted = await scanner.scan({
      targetSourcePaths: [olderPath, olderPath],
    });
    const sessions = db
      .prepare("SELECT source_path, scan_offset FROM sessions")
      .all() as Array<{ source_path: string; scan_offset: number }>;
    const olderSize = (await fs.stat(olderPath)).size;
    const newerSize = (await fs.stat(newerPath)).size;

    expect(first).toMatchObject({
      discoveredFiles: 2,
      discoveredSourceBytes: olderSize + newerSize,
      selectedFiles: 1,
      selectedSourceBytes: newerSize,
      deferredFiles: 1,
      parsedFiles: 1,
      parsedBytes: newerSize,
      skippedFiles: 0,
    });
    expect(first.metadataBytesRead).toBeLessThan(
      first.discoveredSourceBytes,
    );
    expect(targeted).toMatchObject({
      discoveredFiles: 2,
      selectedFiles: 2,
      deferredFiles: 0,
      parsedFiles: 1,
      unchangedFiles: 1,
      parsedBytes: olderSize,
    });
    expect(sessions).toEqual([
      { source_path: newerPath, scan_offset: newerSize },
      { source_path: olderPath, scan_offset: olderSize },
    ]);
    expect(second).toMatchObject({
      discoveredFiles: 2,
      selectedFiles: 1,
      deferredFiles: 1,
      parsedFiles: 0,
      parsedBytes: 0,
      unchangedFiles: 1,
    });
    db.close();
  });

  it("uses source path as the deterministic tie-breaker", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "debrief-tie-"));
    temporaryDirectories.push(root);
    const codexRoot = path.join(root, "codex");
    const projectPath = path.join(root, "project");
    await fs.mkdir(codexRoot);
    await fs.mkdir(projectPath);
    const firstPath = path.join(codexRoot, "a-session.jsonl");
    const tiedWinnerPath = path.join(codexRoot, "z-session.jsonl");
    await fs.writeFile(
      firstPath,
      codexSession(projectPath, "First path", "2026-01-01T00:00:00.000Z"),
    );
    await fs.writeFile(
      tiedWinnerPath,
      codexSession(projectPath, "Tie winner", "2026-01-01T00:00:00.000Z"),
    );
    const tiedTime = new Date("2026-01-03T00:00:00.000Z");
    await fs.utimes(firstPath, tiedTime, tiedTime);
    await fs.utimes(tiedWinnerPath, tiedTime, tiedTime);

    const logger = silentLogger();
    const db = openDatabase(path.join(root, "debrief.db"));
    const scanner = new Scanner(
      db,
      [new CodexAdapter(codexRoot, logger)],
      new GitAdapter(logger),
      logger,
    );

    const result = await scanner.scan();
    const session = db
      .prepare("SELECT source_path FROM sessions")
      .get() as { source_path: string };

    expect(result).toMatchObject({
      discoveredFiles: 2,
      selectedFiles: 1,
      deferredFiles: 1,
    });
    expect(session.source_path).toBe(tiedWinnerPath);
    db.close();
  });

  it("selects the newest session across Claude Code and Codex for the same project", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "debrief-cross-tool-"),
    );
    temporaryDirectories.push(root);
    const projectPath = path.join(root, "shared-project");
    const claudeRoot = path.join(root, "claude");
    const codexRoot = path.join(root, "codex");
    const encodedProjectPath = projectPath.replaceAll(path.sep, "-");
    const claudeProjectRoot = path.join(claudeRoot, encodedProjectPath);
    await fs.mkdir(projectPath);
    await fs.mkdir(claudeProjectRoot, { recursive: true });
    await fs.mkdir(codexRoot);
    const claudePath = path.join(claudeProjectRoot, "claude-session.jsonl");
    const codexPath = path.join(codexRoot, "codex-session.jsonl");
    await fs.writeFile(
      claudePath,
      `${JSON.stringify({
        type: "assistant",
        timestamp: "2026-01-01T00:00:00.000Z",
        cwd: projectPath,
        message: { content: "Older Claude recap" },
      })}\n`,
    );
    await fs.writeFile(
      codexPath,
      codexSession(
        projectPath,
        "Newer Codex recap",
        "2026-01-02T00:00:00.000Z",
      ),
    );
    await fs.utimes(
      claudePath,
      new Date("2026-01-01T00:00:00.000Z"),
      new Date("2026-01-01T00:00:00.000Z"),
    );
    await fs.utimes(
      codexPath,
      new Date("2026-01-02T00:00:00.000Z"),
      new Date("2026-01-02T00:00:00.000Z"),
    );

    const logger = silentLogger();
    const db = openDatabase(path.join(root, "debrief.db"));
    const scanner = new Scanner(
      db,
      [
        new ClaudeCodeAdapter(claudeRoot, logger),
        new CodexAdapter(codexRoot, logger),
      ],
      new GitAdapter(logger),
      logger,
    );

    const result = await scanner.scan();
    const session = db
      .prepare("SELECT tool, source_path FROM sessions")
      .get() as { tool: string; source_path: string };

    expect(result).toMatchObject({
      discoveredFiles: 2,
      selectedFiles: 1,
      deferredFiles: 1,
      parsedFiles: 1,
    });
    expect(session).toEqual({ tool: "codex", source_path: codexPath });
    db.close();
  });

  it("keeps indexed history while new and updated sessions become selected", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "debrief-follow-"));
    temporaryDirectories.push(root);
    const codexRoot = path.join(root, "codex");
    const projectPath = path.join(root, "project");
    await fs.mkdir(codexRoot);
    await fs.mkdir(projectPath);
    const originalPath = path.join(codexRoot, "original.jsonl");
    const newPath = path.join(codexRoot, "new.jsonl");
    const originalContent = codexSession(
      projectPath,
      "Original recap",
      "2026-01-01T00:00:00.000Z",
    );
    await fs.writeFile(originalPath, originalContent);
    await fs.utimes(
      originalPath,
      new Date("2026-01-01T00:00:00.000Z"),
      new Date("2026-01-01T00:00:00.000Z"),
    );

    const logger = silentLogger();
    const db = openDatabase(path.join(root, "debrief.db"));
    const scanner = new Scanner(
      db,
      [new CodexAdapter(codexRoot, logger)],
      new GitAdapter(logger),
      logger,
    );

    await scanner.scan();
    await fs.writeFile(
      newPath,
      codexSession(
        projectPath,
        "New session recap",
        "2026-01-02T00:00:00.000Z",
      ),
    );
    await fs.utimes(
      newPath,
      new Date("2026-01-02T00:00:00.000Z"),
      new Date("2026-01-02T00:00:00.000Z"),
    );
    const newScan = await scanner.scan();
    const appendedRecord = `${JSON.stringify({
      timestamp: "2026-01-03T00:00:00.000Z",
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "Original updated again" }],
      },
    })}\n`;
    await fs.appendFile(originalPath, appendedRecord);
    await fs.utimes(
      originalPath,
      new Date("2026-01-03T00:00:00.000Z"),
      new Date("2026-01-03T00:00:00.000Z"),
    );
    const updatedScan = await scanner.scan();
    const sessions = db
      .prepare(
        "SELECT source_path, scan_offset FROM sessions ORDER BY source_path",
      )
      .all() as Array<{ source_path: string; scan_offset: number }>;

    expect(newScan).toMatchObject({
      discoveredFiles: 2,
      selectedFiles: 1,
      deferredFiles: 1,
      parsedFiles: 1,
    });
    expect(updatedScan).toMatchObject({
      discoveredFiles: 2,
      selectedFiles: 1,
      deferredFiles: 1,
      parsedFiles: 1,
      parsedBytes: Buffer.byteLength(appendedRecord),
    });
    expect(sessions).toEqual([
      {
        source_path: newPath,
        scan_offset: (await fs.stat(newPath)).size,
      },
      {
        source_path: originalPath,
        scan_offset: (await fs.stat(originalPath)).size,
      },
    ]);
    db.close();
  });

  it("drops legacy internal roles when merging an incremental extraction", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "debrief-roles-"));
    temporaryDirectories.push(root);
    const codexRoot = path.join(root, "codex");
    const projectPath = path.join(root, "project");
    const sourcePath = path.join(codexRoot, "session.jsonl");
    await fs.mkdir(codexRoot);
    await fs.mkdir(projectPath);
    await fs.writeFile(
      sourcePath,
      codexSession(
        projectPath,
        "Existing assistant outcome.",
        "2026-01-01T00:00:00.000Z",
      ),
    );

    const logger = silentLogger();
    const db = openDatabase(path.join(root, "debrief.db"));
    const scanner = new Scanner(
      db,
      [new CodexAdapter(codexRoot, logger)],
      new GitAdapter(logger),
      logger,
    );
    await scanner.scan();
    const summaryRow = db
      .prepare("SELECT id, state_summary FROM summaries")
      .get() as { id: number; state_summary: string };
    const stored = JSON.parse(summaryRow.state_summary) as {
      messages: Array<ReturnType<typeof message>>;
    };
    stored.messages.unshift(
      message("developer", "<environment_context>private</environment_context>"),
    );
    db.prepare("UPDATE summaries SET state_summary = ? WHERE id = ?").run(
      JSON.stringify(stored),
      summaryRow.id,
    );
    const appendedRecord = `${JSON.stringify({
      timestamp: "2026-01-02T00:00:00.000Z",
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "A later prompt." }],
      },
    })}\n`;
    await fs.appendFile(sourcePath, appendedRecord);

    const result = await scanner.scan();
    const updated = db
      .prepare("SELECT state_summary FROM summaries WHERE id = ?")
      .get(summaryRow.id) as { state_summary: string };
    const extraction = JSON.parse(updated.state_summary) as {
      digest: string;
      messages: Array<{ role: string }>;
    };

    expect(result.parsedBytes).toBe(Buffer.byteLength(appendedRecord));
    expect(extraction.messages.map(({ role }) => role)).toEqual([
      "assistant",
      "user",
    ]);
    expect(extraction.digest).toBe("Existing assistant outcome.");
    db.close();
  });

  it("logs malformed JSONL, leaves its offset unchanged, and keeps scanning", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "debrief-broken-"));
    temporaryDirectories.push(root);
    const codexRoot = path.join(root, "codex");
    await fs.mkdir(codexRoot);
    await fs.copyFile(
      path.resolve("packages/core/fixtures/malformed/broken.jsonl"),
      path.join(codexRoot, "broken.jsonl"),
    );
    const events: Array<Record<string, unknown>> = [];
    const base = silentLogger();
    const logger = {
      debug: base.debug.bind(base),
      info: base.info.bind(base),
      warn: base.warn.bind(base),
      error(object: Record<string, unknown>) {
        events.push(object);
      },
    };
    const db = openDatabase(path.join(root, "debrief.db"));
    const scanner = new Scanner(
      db,
      [new CodexAdapter(codexRoot, logger)],
      new GitAdapter(logger),
      logger,
    );

    const result = await scanner.scan();
    const session = db
      .prepare("SELECT scan_offset FROM sessions")
      .get() as { scan_offset: number };

    expect(result.skippedFiles).toBe(1);
    expect(session.scan_offset).toBe(0);
    expect(events).toContainEqual(
      expect.objectContaining({ event: "malformed_jsonl" }),
    );
    db.close();
  });

  it("counts a discovered session without a project path as skipped", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "debrief-missing-cwd-"));
    temporaryDirectories.push(root);
    const codexRoot = path.join(root, "codex");
    await fs.mkdir(codexRoot);
    await fs.writeFile(
      path.join(codexRoot, "missing-cwd.jsonl"),
      `${JSON.stringify({ type: "response_item", payload: {} })}\n`,
    );
    const logger = silentLogger();
    const db = openDatabase(path.join(root, "debrief.db"));
    const scanner = new Scanner(
      db,
      [new CodexAdapter(codexRoot, logger)],
      new GitAdapter(logger),
      logger,
    );

    const result = await scanner.scan();
    const sessionCount = (
      db.prepare("SELECT COUNT(*) AS count FROM sessions").get() as {
        count: number;
      }
    ).count;

    expect(result).toMatchObject({ discoveredFiles: 1, skippedFiles: 1 });
    expect(sessionCount).toBe(0);
    db.close();
  });

  it("does not bump SQLite data_version or inspect git on a 0-change re-scan", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "debrief-noop-scan-"));
    temporaryDirectories.push(root);
    const claudeRoot = path.join(root, "claude");
    const projectA = path.join(root, "repo-a");
    const projectB = path.join(root, "repo-b");
    await fs.mkdir(projectA, { recursive: true });
    await fs.mkdir(projectB, { recursive: true });

    const writeClaudeSession = async (projectPath: string, suffix: string) => {
      const dir = path.join(claudeRoot, projectPath.replaceAll(path.sep, "-"));
      await fs.mkdir(dir, { recursive: true });
      const filePath = path.join(dir, `session-${suffix}.jsonl`);
      const lines = [
        JSON.stringify({
          type: "user",
          timestamp: "2026-08-01T00:00:00.000Z",
          message: { role: "user", content: `Prompt ${suffix}` },
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-08-01T00:00:10.000Z",
          message: {
            id: `msg_${suffix}_1`,
            model: "claude-sonnet-4-5",
            role: "assistant",
            content: [{ type: "text", text: `Done ${suffix}` }],
            usage: {
              input_tokens: 50,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
              output_tokens: 20,
            },
          },
        }),
      ];
      await fs.writeFile(filePath, `${lines.join("\n")}\n`);
      return filePath;
    };

    const sessionA = await writeClaudeSession(projectA, "a");
    await writeClaudeSession(projectB, "b");

    const dbPath = path.join(root, "debrief.db");
    const db = openDatabase(dbPath);
    const observer = new Database(dbPath, { readonly: true });
    const logger = silentLogger();
    const inspectedProjects: string[] = [];
    const gitAdapter = new GitAdapter(logger);
    const originalInspect = gitAdapter.inspect.bind(gitAdapter);
    gitAdapter.inspect = async (projectPath: string) => {
      inspectedProjects.push(projectPath);
      return originalInspect(projectPath);
    };

    try {
      const scanner = new Scanner(
        db,
        [new ClaudeCodeAdapter(claudeRoot, logger)],
        gitAdapter,
        logger,
      );

      const first = await scanner.scan();
      expect(first).toMatchObject({ parsedFiles: 2, unchangedFiles: 0 });
      expect(inspectedProjects).toHaveLength(2);

      inspectedProjects.length = 0;
      const versionBefore = observer.pragma("data_version", { simple: true });
      const second = await scanner.scan();
      const versionAfter = observer.pragma("data_version", { simple: true });

      expect(second).toMatchObject({
        discoveredFiles: 2,
        selectedFiles: 2,
        parsedFiles: 0,
        unchangedFiles: 2,
        parsedBytes: 0,
        metadataBytesRead: 0,
      });
      expect(versionAfter).toBe(versionBefore);
      expect(inspectedProjects).toEqual([]);

      // Mutate only repo-a and verify only repo-a triggers git inspection and DB write.
      await fs.appendFile(
        sessionA,
        `${JSON.stringify({
          type: "assistant",
          timestamp: "2026-08-01T00:01:00.000Z",
          message: {
            id: "msg_a_2",
            model: "claude-sonnet-4-5",
            role: "assistant",
            content: [{ type: "text", text: "Follow-up A" }],
            usage: {
              input_tokens: 30,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
              output_tokens: 10,
            },
          },
        })}\n`,
      );

      const third = await scanner.scan();
      const versionAfterMutation = observer.pragma("data_version", {
        simple: true,
      });
      expect(third).toMatchObject({
        parsedFiles: 1,
        unchangedFiles: 1,
      });
      expect(inspectedProjects).toEqual([projectA]);
      expect(versionAfterMutation).not.toBe(versionAfter);
    } finally {
      observer.close();
      db.close();
    }
  });
});

describe("buildDigest", () => {
  it("uses the latest meaningful assistant outcome and removes memory transport", () => {
    expect(
      buildDigest([
        message("user", "Please inspect the parser."),
        message("assistant", "An older outcome."),
        message(
          "assistant",
          [
            "Implemented the parser.",
            "",
            "<oai-mem-citation>",
            "<citation_entries>private transport</citation_entries>",
            "</oai-mem-citation>",
          ].join("\n"),
        ),
      ]),
    ).toBe("Implemented the parser.");
  });

  it("skips an assistant message that contains only memory transport", () => {
    expect(
      buildDigest([
        message("assistant", "Earlier meaningful outcome."),
        message(
          "assistant",
          "<oai-mem-citation>transport only</oai-mem-citation>",
        ),
      ]),
    ).toBe("Earlier meaningful outcome.");
  });

  it("removes repeated complete blocks and an incomplete trailing transport block", () => {
    expect(
      buildDigest([
        message(
          "assistant",
          [
            "Outcome remains.",
            "<oai-mem-citation>first</oai-mem-citation>",
            "<oai-mem-citation source=\"local\">second</oai-mem-citation>",
            "<oai-mem-citation>trailing transport",
          ].join("\n"),
        ),
      ]),
    ).toBe("Outcome remains.");
  });

  it("uses a bounded generic fallback when no assistant outcome exists", () => {
    const digest = buildDigest([
      message("developer", "<environment_context>private</environment_context>"),
      message("user", "A prompt must not become the outcome."),
    ]);

    expect(digest).toBe(
      "No assistant outcome was captured for this session.",
    );
    expect(digest.length).toBeLessThan(80);
  });

  it("preserves legitimate Markdown, fenced code, and unrelated XML", () => {
    const outcome = [
      "## Result",
      "",
      "The parser keeps `<component-state>` as authored.",
      "",
      "```ts",
      "const ready = true;",
      "```",
    ].join("\n");

    expect(buildDigest([message("assistant", outcome)])).toBe(outcome);
  });
});

function codexSession(
  projectPath: string,
  message: string,
  timestamp: string,
): string {
  return [
    JSON.stringify({
      timestamp,
      type: "session_meta",
      payload: { cwd: projectPath },
    }),
    JSON.stringify({
      timestamp,
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: message }],
      },
    }),
    "",
  ].join("\n");
}

function codexSessionEvidence(input: {
  projectPath: string;
  outcome: string;
  touchedFile: string;
  startedAt: string;
  endedAt: string;
  totalTokens: number;
}): string {
  return `${[
    {
      timestamp: input.startedAt,
      type: "session_meta",
      payload: { cwd: input.projectPath },
    },
    {
      timestamp: input.endedAt,
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: input.outcome }],
      },
    },
    {
      timestamp: input.endedAt,
      type: "response_item",
      payload: {
        type: "function_call",
        arguments: JSON.stringify({ path: input.touchedFile }),
      },
    },
    {
      timestamp: input.endedAt,
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: {
            input_tokens: input.totalTokens - 1,
            cached_input_tokens: 0,
            cache_write_input_tokens: 0,
            output_tokens: 1,
            reasoning_output_tokens: 0,
            total_tokens: input.totalTokens,
          },
        },
      },
    },
  ].map((record) => JSON.stringify(record)).join("\n")}\n`;
}

function ruleExtraction(
  outcome: string,
  timestamp: string | null,
): RuleExtraction {
  return {
    messages: [{ role: "assistant", text: outcome, timestamp }],
    touchedFiles: [],
    startedAt: timestamp,
    endedAt: timestamp,
    gitBranch: null,
    model: null,
    cumulativeUsage: null,
    usageEvents: [],
  };
}

function message(role: string, text: string) {
  return {
    role,
    text,
    timestamp: "2026-01-01T00:00:00.000Z",
  };
}

import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase } from "../db.js";

const execFileAsync = promisify(execFile);
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      fs.rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe("debrief core CLI", () => {
  it("forwards an exact target path containing spaces", async () => {
    const fixture = await sessionFixture("debrief core cli target ");
    const result = await runCoreCli(fixture, [
      "scan",
      "--target-source",
      fixture.olderPath,
    ]);

    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toMatchObject({
      selectedFiles: 2,
      deferredFiles: 0,
    });
    const db = openDatabase(fixture.dbPath);
    expect(
      db.prepare("SELECT source_path FROM sessions ORDER BY source_path").all(),
    ).toEqual([
      { source_path: fixture.newerPath },
      { source_path: fixture.olderPath },
    ]);
    db.close();
  });

  it("rejects a missing or empty exact target value", async () => {
    const fixture = await sessionFixture("debrief-core-cli-invalid-");

    await expect(runCoreCli(fixture, ["scan", "--target-source"]))
      .rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining("--target-source requires a value"),
      });
    await expect(
      runCoreCli(fixture, ["scan", "--target-source", ""]),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("--target-source requires a value"),
    });
  });
});

async function sessionFixture(prefix: string): Promise<{
  root: string;
  dbPath: string;
  claudeRoot: string;
  codexRoot: string;
  olderPath: string;
  newerPath: string;
}> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  temporaryDirectories.push(root);
  const projectPath = path.join(root, "project");
  const claudeRoot = path.join(root, "claude");
  const codexRoot = path.join(root, "codex");
  const olderPath = path.join(codexRoot, "older session.jsonl");
  const newerPath = path.join(codexRoot, "newer.jsonl");
  await fs.mkdir(projectPath);
  await fs.mkdir(claudeRoot);
  await fs.mkdir(codexRoot);
  await fs.writeFile(
    olderPath,
    codexSession(projectPath, "Older outcome", "2026-01-01T00:00:00.000Z"),
  );
  await fs.writeFile(
    newerPath,
    codexSession(projectPath, "Newer outcome", "2026-01-02T00:00:00.000Z"),
  );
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
  return {
    root,
    dbPath: path.join(root, "debrief.db"),
    claudeRoot,
    codexRoot,
    olderPath,
    newerPath,
  };
}

async function runCoreCli(
  fixture: Awaited<ReturnType<typeof sessionFixture>>,
  args: string[],
) {
  return execFileAsync(
    path.resolve("node_modules/.bin/tsx"),
    [path.resolve("packages/core/src/cli.ts"), ...args],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        DEBRIEF_DB_PATH: fixture.dbPath,
        DEBRIEF_LOG_DIR: path.join(fixture.root, "logs"),
        DEBRIEF_CLAUDE_ROOT: fixture.claudeRoot,
        DEBRIEF_CODEX_ROOT: fixture.codexRoot,
        DEBRIEF_ANTIGRAVITY_ROOT: path.join(fixture.root, "antigravity"),
      },
    },
  );
}

function codexSession(
  projectPath: string,
  outcome: string,
  timestamp: string,
): string {
  return `${[
    { timestamp, type: "session_meta", payload: { cwd: projectPath } },
    {
      timestamp,
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: outcome }],
      },
    },
  ].map((record) => JSON.stringify(record)).join("\n")}\n`;
}

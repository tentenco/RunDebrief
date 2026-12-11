import fs from "node:fs/promises";
import path from "node:path";
import { openDatabase } from "@debrief/core";
import { afterEach, describe, expect, it } from "vitest";
import { LiveProcessDetector } from "../live-detection.js";
import type { CommandRunner } from "../types.js";
import { FakeClock, silentLogger, temporaryDirectory } from "./helpers.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      fs.rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe("LiveProcessDetector", () => {
  it("uses execFile-style argv for ps/lsof/tmux and upserts matching status", async () => {
    const root = await temporaryDirectory("debrief-live-");
    temporaryDirectories.push(root);
    const projectPath = path.join(root, "project with spaces");
    await fs.mkdir(projectPath);
    const db = openDatabase(path.join(root, "debrief.db"));
    const project = db
      .prepare("INSERT INTO projects (path, name) VALUES (?, 'fixture')")
      .run(projectPath);
    const calls: Array<{ executable: string; args: readonly string[] }> = [];
    const runner: CommandRunner = {
      async run(executable, args) {
        calls.push({ executable, args });
        if (executable === "ps") {
          return { stdout: "  101 /usr/local/bin/claude\n", stderr: "" };
        }
        if (executable === "lsof") {
          return {
            stdout: `p101\nfcwd\nn${path.join(projectPath, "src")}\n`,
            stderr: "",
          };
        }
        if (executable === "tmux") {
          return {
            stdout: `${projectPath}\twork:1.2\tzsh\n`,
            stderr: "",
          };
        }
        throw new Error(`Unexpected executable ${executable}`);
      },
    };
    const detector = new LiveProcessDetector(
      db,
      silentLogger(),
      runner,
      new FakeClock(Date.parse("2026-07-29T12:00:00.000Z")),
    );

    const live = await detector.poll();

    expect(live).toEqual([
      {
        projectId: Number(project.lastInsertRowid),
        projectPath,
        pid: 101,
        tool: "claude-code",
        tmuxTarget: "work:1.2",
      },
    ]);
    expect(detector.isProjectLive(Number(project.lastInsertRowid))).toBe(true);
    expect(calls).toEqual([
      {
        executable: "ps",
        args: ["-axo", "pid=,command="],
      },
      {
        executable: "lsof",
        args: ["-a", "-p", "101", "-d", "cwd", "-Fn"],
      },
      {
        executable: "tmux",
        args: [
          "list-panes",
          "-a",
          "-F",
          "#{pane_current_path}\t#{session_name}:#{window_index}.#{pane_index}\t#{pane_current_command}",
        ],
      },
    ]);
    expect(
      db.prepare("SELECT pid, tool, tmux_target FROM live_status").get(),
    ).toEqual({ pid: 101, tool: "claude-code", tmux_target: "work:1.2" });
    db.close();
  });

  it("treats an agent command in a tmux pane as live without a separate ps row", async () => {
    const root = await temporaryDirectory("debrief-tmux-");
    temporaryDirectories.push(root);
    const projectPath = path.join(root, "project");
    await fs.mkdir(projectPath);
    const db = openDatabase(path.join(root, "debrief.db"));
    const project = db
      .prepare("INSERT INTO projects (path, name) VALUES (?, 'fixture')")
      .run(projectPath);
    const runner: CommandRunner = {
      async run(executable) {
        if (executable === "ps") return { stdout: "", stderr: "" };
        if (executable === "tmux") {
          return {
            stdout: `${projectPath}\twork:0.0\tcodex\n`,
            stderr: "",
          };
        }
        throw new Error("No lsof call expected");
      },
    };
    const detector = new LiveProcessDetector(db, silentLogger(), runner);

    expect(await detector.poll()).toEqual([
      expect.objectContaining({
        projectId: Number(project.lastInsertRowid),
        pid: null,
        tool: "codex",
        tmuxTarget: "work:0.0",
      }),
    ]);
    db.close();
  });

  it("prefers nested project path over parent project path", async () => {
    const root = await temporaryDirectory("debrief-live-nested-");
    temporaryDirectories.push(root);
    const parentPath = path.join(root, "repo");
    const worktreePath = path.join(parentPath, "worktree");
    const nestedSrc = path.join(worktreePath, "src");
    await fs.mkdir(nestedSrc, { recursive: true });
    const db = openDatabase(path.join(root, "debrief.db"));
    try {
      const parent = db
        .prepare("INSERT INTO projects (path, name) VALUES (?, 'repo')")
        .run(parentPath);
      const worktree = db
        .prepare("INSERT INTO projects (path, name) VALUES (?, 'worktree')")
        .run(worktreePath);
      const runner: CommandRunner = {
        async run(executable) {
          if (executable === "ps") {
            return { stdout: " 201 /usr/local/bin/claude\n", stderr: "" };
          }
          if (executable === "lsof") {
            return { stdout: `p201\nfcwd\nn${nestedSrc}\n`, stderr: "" };
          }
          if (executable === "tmux") {
            return {
              stdout: `${worktreePath}\twork:2.0\tzsh\n`,
              stderr: "",
            };
          }
          throw new Error(`Unexpected executable ${executable}`);
        },
      };
      const detector = new LiveProcessDetector(db, silentLogger(), runner);
      const live = await detector.poll();

      expect(live).toEqual([
        {
          projectId: Number(worktree.lastInsertRowid),
          projectPath: worktreePath,
          pid: 201,
          tool: "claude-code",
          tmuxTarget: "work:2.0",
        },
      ]);
      expect(detector.isProjectLive(Number(worktree.lastInsertRowid))).toBe(true);
      expect(detector.isProjectLive(Number(parent.lastInsertRowid))).toBe(false);
    } finally {
      db.close();
    }
  });

  it("does not match a sibling path sharing a directory prefix", async () => {
    const root = await temporaryDirectory("debrief-live-sibling-");
    temporaryDirectories.push(root);
    const repoPath = path.join(root, "repo");
    const siblingPath = path.join(root, "repo-2");
    await fs.mkdir(repoPath, { recursive: true });
    await fs.mkdir(path.join(siblingPath, "sub"), { recursive: true });
    const db = openDatabase(path.join(root, "debrief.db"));
    try {
      const repo = db
        .prepare("INSERT INTO projects (path, name) VALUES (?, 'repo')")
        .run(repoPath);
      const runner: CommandRunner = {
        async run(executable) {
          if (executable === "ps") {
            return { stdout: " 301 /usr/local/bin/codex\n", stderr: "" };
          }
          if (executable === "lsof") {
            return { stdout: `p301\nfcwd\nn${siblingPath}\n`, stderr: "" };
          }
          if (executable === "tmux") {
            return {
              stdout: `${path.join(siblingPath, "sub")}\twork:3.0\tcodex\n`,
              stderr: "",
            };
          }
          throw new Error(`Unexpected executable ${executable}`);
        },
      };
      const detector = new LiveProcessDetector(db, silentLogger(), runner);

      expect(await detector.poll()).toEqual([]);
      expect(detector.isProjectLive(Number(repo.lastInsertRowid))).toBe(false);
      expect(db.prepare("SELECT * FROM live_status").all()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("clears stale live_status rows on the next poll when an agent exits", async () => {
    const root = await temporaryDirectory("debrief-live-exit-");
    temporaryDirectories.push(root);
    const projectPath = path.join(root, "repo");
    await fs.mkdir(projectPath);
    const db = openDatabase(path.join(root, "debrief.db"));
    try {
      const project = db
        .prepare("INSERT INTO projects (path, name) VALUES (?, 'repo')")
        .run(projectPath);
      let running = true;
      const runner: CommandRunner = {
        async run(executable) {
          if (executable === "ps") {
            return {
              stdout: running ? " 401 /usr/local/bin/claude\n" : "",
              stderr: "",
            };
          }
          if (executable === "lsof") {
            return { stdout: `p401\nfcwd\nn${projectPath}\n`, stderr: "" };
          }
          if (executable === "tmux") {
            return { stdout: "", stderr: "" };
          }
          throw new Error(`Unexpected executable ${executable}`);
        },
      };
      const detector = new LiveProcessDetector(db, silentLogger(), runner);

      const first = await detector.poll();
      expect(first).toHaveLength(1);
      expect(detector.isProjectLive(Number(project.lastInsertRowid))).toBe(true);
      expect(db.prepare("SELECT project_id FROM live_status").all()).toEqual([
        { project_id: Number(project.lastInsertRowid) },
      ]);

      running = false;
      const second = await detector.poll();
      expect(second).toEqual([]);
      expect(detector.isProjectLive(Number(project.lastInsertRowid))).toBe(false);
      expect(db.prepare("SELECT * FROM live_status").all()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("batches multiple PIDs in one lsof call and recovers partial stdout on exit", async () => {
    const root = await temporaryDirectory("debrief-live-batch-");
    temporaryDirectories.push(root);
    const repoA = path.join(root, "repo-a");
    const repoB = path.join(root, "repo-b");
    await fs.mkdir(repoA);
    await fs.mkdir(repoB);
    const db = openDatabase(path.join(root, "debrief.db"));
    try {
      const idA = Number(
        db.prepare("INSERT INTO projects (path, name) VALUES (?, 'a')").run(repoA).lastInsertRowid,
      );
      const idB = Number(
        db.prepare("INSERT INTO projects (path, name) VALUES (?, 'b')").run(repoB).lastInsertRowid,
      );
      const lsofCalls: Array<readonly string[]> = [];
      let simulateVanishedPid = false;
      const runner: CommandRunner = {
        async run(executable, args) {
          if (executable === "ps") {
            return {
              stdout: " 101 /usr/local/bin/claude\n 202 /usr/local/bin/codex\n",
              stderr: "",
            };
          }
          if (executable === "lsof") {
            lsofCalls.push(args);
            if (simulateVanishedPid) {
              const err = Object.assign(new Error("lsof exited 1"), {
                stdout: `p101\nfcwd\nn${repoA}\n`,
              });
              throw err;
            }
            return {
              stdout: `p101\nfcwd\nn${repoA}\np202\nfcwd\nn${repoB}\n`,
              stderr: "",
            };
          }
          if (executable === "tmux") {
            return { stdout: "", stderr: "" };
          }
          throw new Error(`Unexpected executable ${executable}`);
        },
      };
      const detector = new LiveProcessDetector(db, silentLogger(), runner);
      const live = await detector.poll();
      expect(lsofCalls).toEqual([["-a", "-p", "101,202", "-d", "cwd", "-Fn"]]);
      expect(live).toEqual([
        expect.objectContaining({ projectId: idA, pid: 101, tool: "claude-code" }),
        expect.objectContaining({ projectId: idB, pid: 202, tool: "codex" }),
      ]);

      simulateVanishedPid = true;
      const partial = await detector.poll();
      expect(partial).toEqual([
        expect.objectContaining({ projectId: idA, pid: 101, tool: "claude-code" }),
      ]);
    } finally {
      db.close();
    }
  });

  it("skips SQLite writes when live_status is unchanged and updates immediately on transitions", async () => {
    const root = await temporaryDirectory("debrief-live-noop-");
    temporaryDirectories.push(root);
    const repoPath = path.join(root, "repo");
    await fs.mkdir(repoPath);
    const dbPath = path.join(root, "debrief.db");
    const db = openDatabase(dbPath);
    const observer = openDatabase(dbPath);
    try {
      const projectId = Number(
        db.prepare("INSERT INTO projects (path, name) VALUES (?, 'repo')").run(repoPath).lastInsertRowid,
      );
      let state: "idle" | "claude" | "codex" = "idle";
      const runner: CommandRunner = {
        async run(executable) {
          if (executable === "ps") {
            if (state === "claude") return { stdout: " 501 /usr/local/bin/claude\n", stderr: "" };
            if (state === "codex") return { stdout: " 502 /usr/local/bin/codex\n", stderr: "" };
            return { stdout: "", stderr: "" };
          }
          if (executable === "lsof") {
            const pid = state === "claude" ? 501 : 502;
            return { stdout: `p${pid}\nfcwd\nn${repoPath}\n`, stderr: "" };
          }
          if (executable === "tmux") {
            return { stdout: "", stderr: "" };
          }
          throw new Error(`Unexpected executable ${executable}`);
        },
      };
      const detector = new LiveProcessDetector(db, silentLogger(), runner);

      // Initial idle poll against empty live_status does not write.
      const v0 = observer.pragma("data_version", { simple: true });
      expect(await detector.poll()).toEqual([]);
      expect(observer.pragma("data_version", { simple: true })).toBe(v0);

      // Agent starts -> writes.
      state = "claude";
      await detector.poll();
      const v1 = observer.pragma("data_version", { simple: true });
      expect(v1).not.toBe(v0);
      expect(detector.isProjectLive(projectId)).toBe(true);

      // Unchanged poll -> does NOT increment data_version.
      await detector.poll();
      expect(observer.pragma("data_version", { simple: true })).toBe(v1);

      // Agent switches tool/PID -> writes immediately.
      state = "codex";
      await detector.poll();
      const v2 = observer.pragma("data_version", { simple: true });
      expect(v2).not.toBe(v1);
      expect(db.prepare("SELECT pid, tool FROM live_status").get()).toEqual({
        pid: 502,
        tool: "codex",
      });

      // Agent exits -> clears live_status immediately.
      state = "idle";
      await detector.poll();
      const v3 = observer.pragma("data_version", { simple: true });
      expect(v3).not.toBe(v2);
      expect(db.prepare("SELECT * FROM live_status").all()).toEqual([]);
    } finally {
      observer.close();
      db.close();
    }
  });
});

it("recognizes agy CLI and Antigravity tmux commands without matching unrelated names", async () => {
  const root = await temporaryDirectory("debrief-antigravity-live-"); temporaryDirectories.push(root);
  const db = openDatabase(path.join(root, "debrief.db"));
  db.prepare("INSERT INTO projects (path,name) VALUES (?, 'fixture')").run(root);
  const runner: CommandRunner = { async run(executable) {
    if (executable === "ps") return {stdout:"101 /Users/demo/.local/bin/agy --continue\n102 /tmp/agy-helper\n",stderr:""};
    if (executable === "lsof") return {stdout:`p101\nfcwd\nn${root}\n`,stderr:""};
    if (executable === "tmux") return {stdout:`${root}\tcli:1.0\tantigravity\n`,stderr:""};
    throw new Error("unexpected command");
  }};
  try {
    const detector = new LiveProcessDetector(db, silentLogger(), runner);
    expect(await detector.poll()).toEqual([expect.objectContaining({tool:"antigravity",pid:101,tmuxTarget:"cli:1.0"})]);
    expect(db.prepare("SELECT tool FROM live_status").get()).toEqual({tool:"antigravity"});
  } finally {db.close();}
});

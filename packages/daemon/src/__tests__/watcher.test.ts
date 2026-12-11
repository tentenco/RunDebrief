import { EventEmitter } from "node:events";
import path from "node:path";
import type { FSWatcher, WatchOptions } from "chokidar";
import { describe, expect, it } from "vitest";
import { buildWatchPatterns, SessionFileWatcher } from "../watcher.js";
import { silentLogger } from "./helpers.js";

describe("session watch patterns", () => {
  it("keeps Claude top-level plus subagent usage and Codex recursive scope", () => {
    expect(
      buildWatchPatterns({
        claudeProjectsRoot: "/sessions/claude/projects",
        codexSessionsRoot: "/sessions/codex",
      }),
    ).toEqual([
      path.join("/sessions/claude/projects", "*", "*.jsonl"),
      path.join("/sessions/claude/projects", "*", "*", "subagents", "*.jsonl"),
      path.join("/sessions/codex", "**", "*.jsonl"),
    ]);
  });

  it("normalizes Claude subagent writes to their parent session and ignores subagent unlinks", async () => {
    const observed: string[] = [];
    const removed: string[] = [];
    const fake = new EventEmitter() as EventEmitter & { close(): Promise<void> };
    fake.close = async () => undefined;
    const watcher = new SessionFileWatcher(
      {
        claudeProjectsRoot: "/sessions/claude/projects",
        codexSessionsRoot: "/sessions/codex",
      },
      (source) => observed.push(source),
      (source) => removed.push(source),
      silentLogger(),
      undefined,
      () => fake as unknown as FSWatcher,
    );
    watcher.start();
    fake.emit(
      "change",
      "/sessions/claude/projects/-proj/abc-123/subagents/agent-1.jsonl",
    );
    fake.emit(
      "unlink",
      "/sessions/claude/projects/-proj/abc-123/subagents/agent-1.jsonl",
    );
    expect(observed).toEqual(["/sessions/claude/projects/-proj/abc-123.jsonl"]);
    expect(removed).toEqual([]);
    await watcher.close();
  });

  it("does not enqueue every historical file during watcher startup", async () => {
    let receivedOptions: WatchOptions | undefined;
    const fake = new EventEmitter() as EventEmitter & {
      close(): Promise<void>;
    };
    fake.close = async () => undefined;
    const watcher = new SessionFileWatcher(
      {
        claudeProjectsRoot: "/sessions/claude/projects",
        codexSessionsRoot: "/sessions/codex",
      },
      () => undefined,
      () => undefined,
      silentLogger(),
      undefined,
      (_patterns, options) => {
        receivedOptions = options;
        return fake as unknown as FSWatcher;
      },
    );

    watcher.start();
    expect(receivedOptions?.ignoreInitial).toBe(true);
    await watcher.close();
  });
});

it("watches Antigravity DB/WAL changes as a single conversation and keeps it on checkpoint", async () => {
  const observed: string[] = [];
  const removed: string[] = [];
  const fake = new EventEmitter() as EventEmitter & {close(): Promise<void>};
  fake.close = async () => undefined;
  const roots = {claudeProjectsRoot:"/claude",codexSessionsRoot:"/codex",antigravityConversationsRoot:"/agy/conversations"};
  expect(buildWatchPatterns(roots)).toContain("/agy/conversations/*.db-wal");
  const watcher = new SessionFileWatcher(roots, source => observed.push(source), source => removed.push(source), silentLogger(), undefined, () => fake as unknown as FSWatcher);
  watcher.start();
  fake.emit("change", "/agy/conversations/session.db-wal");
  fake.emit("change", "/agy/conversations/session.db");
  fake.emit("unlink", "/agy/conversations/session.db-wal");
  expect(observed).toEqual(["/agy/conversations/session.db", "/agy/conversations/session.db"]);
  expect(removed).toEqual([]);
  fake.emit("unlink", "/agy/conversations/session.db");
  expect(removed).toEqual(["/agy/conversations/session.db"]);
  await watcher.close();
});

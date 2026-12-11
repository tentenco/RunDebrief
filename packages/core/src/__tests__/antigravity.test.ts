import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { AntigravityAdapter } from "../adapters/antigravity.js";
import { openDatabase } from "../db.js";
import { Scanner } from "../scanner.js";
import { GitAdapter } from "../adapters/git.js";
import { silentLogger } from "./helpers.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true }))); });
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "debrief-antigravity-"));
  roots.push(root);
  const dir = path.join(root, "conversations");
  await fs.mkdir(dir);
  const file = path.join(dir, "fixture.db");
  const input = JSON.parse(await fs.readFile(path.resolve("packages/core/fixtures/antigravity/conversation.json"), "utf8"));
  const db = new Database(file);
  db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, metadata BLOB, step_payload BLOB); CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB)");
  db.prepare("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)").run(Buffer.from(input.trajectory, "hex"));
  const insert = db.prepare("INSERT INTO steps VALUES (?, ?, ?, ?, ?, ?)");
  for (const step of input.steps) insert.run(step.idx, step.step_type, step.status, step.step_format, Buffer.from(step.metadata, "hex"), Buffer.from(step.step_payload, "hex"));
  db.close();
  return { root, dir, file, input, adapter: new AntigravityAdapter(dir, silentLogger()) };
}

describe("Antigravity CLI", () => {
  it("discovers the source workspace and only consumes completed input/answer fields", async () => {
    const { adapter } = await fixture();
    const sources = [];
    for await (const source of adapter.discover()) if (source.projectPath !== null) sources.push(source);
    expect(sources).toHaveLength(1);
    expect(sources[0]).toMatchObject({ tool: "antigravity", projectPath: "/tmp/antigravity-fixture-project" });
    const parsed = await adapter.parseIncrement(sources[0]!, 0);
    expect(parsed).toMatchObject({ ok: true, nextOffset: 6, extraction: { messages: [
      { role: "user", text: "請修正登入問題。" },
      { role: "assistant", text: "已修正登入流程。\n\n```ts\nreturn true;\n```" },
      { role: "user", text: "再加上驗證。" },
    ], startedAt: "2026-10-12T00:00:00.123Z", endedAt: "2026-10-12T00:00:05.123Z", cumulativeUsage: null, usageEvents: [] } });
    expect(await adapter.parseIncrement(sources[0]!, 6)).toMatchObject({ ok: true, bytesParsed: 0, nextOffset: 6 });
  });
  it("captures a streaming step once it finishes, without duplicate prompts", async () => {
    const { adapter, file } = await fixture();
    const sources = [];
    for await (const source of adapter.discover()) if (source.projectPath !== null) sources.push(source);
    const before = await adapter.parseIncrement(sources[0]!, 0);
    expect(before.ok).toBe(true);
    const sourceDb = new Database(file);
    sourceDb.prepare("UPDATE steps SET status = 3 WHERE idx = 6").run();
    sourceDb.close();
    expect(await adapter.parseIncrement(sources[0]!, 6)).toMatchObject({ ok: true, nextOffset: 7, extraction: { messages: [{ role: "assistant", text: "正在產生回覆" }] } });
  });
  it("persists real tool labels, summaries, and logical scan offsets", async () => {
    const { root, adapter } = await fixture();
    const db = openDatabase(path.join(root, "debrief.db"));
    try {
      const scanner = new Scanner(db, [adapter], new GitAdapter(silentLogger()), silentLogger());
      const first = await scanner.scan();
      expect(first.parsedFiles).toBe(1);
      expect(db.prepare("SELECT tool, scan_offset FROM sessions").get()).toEqual({ tool: "antigravity", scan_offset: 6 });
      expect(JSON.parse((db.prepare("SELECT state_summary FROM summaries").get() as {state_summary: string}).state_summary).digest).toContain("已修正登入流程");
      expect((await scanner.scan()).parsedBytes).toBe(0);
      expect(db.prepare("SELECT COUNT(*) AS n FROM session_usage").get()).toEqual({n: 0});
    } finally { db.close(); }
  });
  it("imports every CLI conversation even when the workspace is shared", async () => {
    const { root, dir, file, adapter } = await fixture();
    await fs.copyFile(file, path.join(dir, "older.db"));
    const db = openDatabase(path.join(root, "debrief.db"));
    try {
      const scanner = new Scanner(db, [adapter], new GitAdapter(silentLogger()), silentLogger());
      expect((await scanner.scan()).selectedFiles).toBe(2);
      expect(db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE tool='antigravity'").get()).toEqual({n:2});
    } finally {db.close();}
  });
  it("reads uncheckpointed WAL updates and leaves original database bytes unchanged", async () => {
    const { file, adapter } = await fixture();
    const writer = new Database(file);
    writer.pragma("journal_mode = WAL");
    writer.pragma("wal_autocheckpoint = 0");
    writer.prepare("UPDATE steps SET status=3 WHERE idx=6").run();
    const original = await fs.readFile(file);
    try {
      const sources = [];
      for await (const source of adapter.discover()) if (source.projectPath !== null) sources.push(source);
      expect(await adapter.parseIncrement(sources[0]!, 6)).toMatchObject({ok:true,nextOffset:7});
      expect(await fs.readFile(file)).toEqual(original);
    } finally {writer.close();}
  });
  it("skips corrupt databases, missing roots, and unsupported payload encodings", async () => {
    const { dir, file, adapter } = await fixture();
    await fs.writeFile(path.join(dir, "corrupt.db"), "not sqlite");
    const sources = [];
    for await (const source of adapter.discover()) if (source.projectPath) if (source.projectPath !== null) sources.push(source);
    expect(sources).toHaveLength(1);
    const db = new Database(file);
    db.prepare("UPDATE steps SET step_format = 1 WHERE idx = 0").run();
    db.close();
    expect(await adapter.parseIncrement(sources[0]!, 0)).toMatchObject({ok: false, nextOffset: 0});
    const missing = new AntigravityAdapter(path.join(dir, "missing"), silentLogger());
    const none = [];
    for await (const source of missing.discover()) none.push(source);
    expect(none).toEqual([]);
  });
  it("does not follow conversation symlinks outside its root", async () => {
    const { root, dir, adapter } = await fixture();
    await fs.writeFile(path.join(root, "outside.db"), "private");
    await fs.symlink(path.join(root, "outside.db"), path.join(dir, "escaped.db"));
    const sources = [];
    for await (const source of adapter.discover()) if (source.projectPath !== null) sources.push(source);
    expect(sources).toHaveLength(1);
  });

  it("extracts per-turn Antigravity protobuf usage, resolves gen_metadata model names, and backfills already-scanned sessions without phantom writes", async () => {
    const varint = (value: number): Buffer => {
      const bytes: number[] = [];
      let n = value;
      while (n >= 0x80) {
        bytes.push((n & 0x7f) | 0x80);
        n = Math.floor(n / 128);
      }
      bytes.push(n);
      return Buffer.from(bytes);
    };
    const fInt = (num: number, val: number) => Buffer.concat([varint((num << 3) | 0), varint(val)]);
    const fBytes = (num: number, data: Buffer) => Buffer.concat([varint((num << 3) | 2), varint(data.length), data]);
    const fStr = (num: number, text: string) => fBytes(num, Buffer.from(text, "utf8"));

    const root = await fs.mkdtemp(path.join(os.tmpdir(), "debrief-antigravity-usage-"));
    roots.push(root);
    const dir = path.join(root, "conversations");
    await fs.mkdir(dir);
    const file = path.join(dir, "usage-conv.db");
    const sourceDb = new Database(file);
    sourceDb.exec(`
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, metadata BLOB, step_payload BLOB);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER DEFAULT 0);
      CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
    `);
    const workspaceUri = "file:///tmp/antigravity-usage-project";
    sourceDb.prepare("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)").run(
      fBytes(1, fStr(1, workspaceUri)),
    );
    const genBlob = fBytes(1, Buffer.concat([fInt(3, 1535), fStr(19, "gemini-4-neon")]));
    sourceDb.prepare("INSERT INTO gen_metadata VALUES (0, ?, ?)").run(genBlob, genBlob.length);

    const ts1 = fBytes(1, Buffer.concat([fInt(1, 1796884701), fInt(2, 0)]));
    const ts2 = fBytes(1, Buffer.concat([fInt(1, 1796884711), fInt(2, 0)]));
    const ts3 = fBytes(1, Buffer.concat([fInt(1, 1796884721), fInt(2, 0)]));
    // Turn 1: cold cache (19,362 uncached input, 911 output = 797 thinking + 114 response)
    const meta1 = Buffer.concat([
      ts1,
      fBytes(9, Buffer.concat([fInt(1, 1535), fInt(2, 19_362), fInt(3, 911), fStr(7, "resp-1"), fInt(9, 797), fInt(10, 114)])),
    ]);
    // Turn 2: warm cache (4,070 uncached + 19,363 cache read, 321 output = 144 thinking + 177 response)
    const meta2 = Buffer.concat([
      ts2,
      fBytes(9, Buffer.concat([fInt(1, 1535), fInt(2, 4_070), fInt(3, 321), fInt(5, 19_363), fStr(7, "resp-2"), fInt(9, 144), fInt(10, 177)])),
    ]);
    // Turn 3: terminal status=5 (error after billed generation)
    const meta3 = Buffer.concat([
      ts3,
      fBytes(9, Buffer.concat([fInt(1, 1535), fInt(2, 1_000), fInt(3, 50), fInt(5, 2_000), fStr(7, "resp-3"), fInt(9, 20)])),
    ]);
    const insertStep = sourceDb.prepare("INSERT INTO steps VALUES (?, ?, ?, 0, ?, X'')");
    insertStep.run(0, 15, 3, meta1);
    insertStep.run(1, 15, 3, meta2);
    insertStep.run(2, 15, 5, meta3);
    sourceDb.close();

    const db = openDatabase(path.join(root, "debrief.db"));
    try {
      const adapter = new AntigravityAdapter(dir, silentLogger());
      const scanner = new Scanner(db, [adapter], new GitAdapter(silentLogger()), silentLogger());

      // Simulate an already-scanned pre-D-053 Antigravity session (scan_offset = 3, zero session_usage)
      db.prepare("INSERT INTO projects (path, name) VALUES (?, 'antigravity-usage-project')").run("/tmp/antigravity-usage-project");
      const projectId = (db.prepare("SELECT id FROM projects").get() as { id: number }).id;
      db.prepare("INSERT INTO sessions (project_id, tool, source_path, scan_offset) VALUES (?, 'antigravity', ?, 3)").run(projectId, file);
      const sessionId = (db.prepare("SELECT id FROM sessions").get() as { id: number }).id;
      db.prepare(
        "INSERT INTO summaries (session_id, project_id, generated_at, model, state_summary, open_items, next_steps, decisions, key_files) VALUES (?, ?, '2026-12-10T00:00:00.000Z', 'rules-extraction', '{\"version\":1,\"digest\":\"ok\",\"messages\":[],\"git\":null}', '[]', '[]', '[]', '[]')",
      ).run(sessionId, projectId);

      // Scan backfills all 3 turns into session_usage_events & session_usage
      await scanner.scan();
      expect(db.prepare("SELECT COUNT(*) AS n FROM session_usage_events").get()).toEqual({ n: 3 });
      expect(db.prepare("SELECT provider, model, base_input_tokens, cache_read_input_tokens, input_tokens, output_tokens, reasoning_output_tokens, total_tokens, coverage FROM session_usage").get()).toEqual({
        provider: "antigravity",
        model: "gemini-4-neon",
        base_input_tokens: 24_432,
        cache_read_input_tokens: 21_363,
        input_tokens: 45_795,
        output_tokens: 1_282,
        reasoning_output_tokens: 961,
        total_tokens: 47_077,
        coverage: "complete",
      });

      // Subsequent scan on unchanged DB causes zero phantom writes
      const dvBefore = db.pragma("data_version", { simple: true });
      const second = await scanner.scan();
      expect(second.parsedBytes).toBe(0);
      expect(db.pragma("data_version", { simple: true })).toBe(dvBefore);
    } finally {
      db.close();
    }
  });
});

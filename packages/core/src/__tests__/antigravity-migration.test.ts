import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, expect, it } from "vitest";
import { openDatabase } from "../db.js";
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true }))); });
async function legacy() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "debrief-agy-migration-")); roots.push(root);
  const file = path.join(root, "debrief.db");
  const db = new Database(file);
  db.exec(await fs.readFile(path.resolve("packages/core/migrations/001_initial.sql"), "utf8"));
  db.exec("INSERT INTO projects (id,path,name,client,pinned,hidden) VALUES (11,'/fixture/project','Custom title','Custom client',1,1); INSERT INTO sessions (id,project_id,tool,source_path,scan_offset) VALUES (22,11,'codex','/fixture/session.jsonl',123); INSERT INTO summaries (id,session_id,project_id,model,state_summary,acknowledged) VALUES (33,22,11,'fixture','Keep summary',1); INSERT INTO session_usage (session_id,provider,total_tokens,coverage,covered_from_offset,covered_to_offset) VALUES (22,'codex',100,'complete',0,123); INSERT INTO session_usage_events (session_id,provider_message_id,total_tokens) VALUES (22,'message-1',100)");
  return {file,db};
}
it("upgrades both CHECK constraints while preserving IDs, child rows, and project edits", async () => {
  const {file,db:old} = await legacy(); old.close();
  const db = openDatabase(file);
  try {
    expect(db.prepare("SELECT name,client,pinned,hidden FROM projects WHERE id=11").get()).toEqual({name:"Custom title",client:"Custom client",pinned:1,hidden:1});
    expect(db.prepare("SELECT project_id,tool,scan_offset FROM sessions WHERE id=22").get()).toEqual({project_id:11,tool:"codex",scan_offset:123});
    expect(db.prepare("SELECT state_summary,acknowledged FROM summaries WHERE id=33").get()).toEqual({state_summary:"Keep summary",acknowledged:1});
    expect(db.prepare("SELECT total_tokens FROM session_usage WHERE session_id=22").get()).toEqual({total_tokens:100});
    expect(db.prepare("SELECT total_tokens FROM session_usage_events WHERE session_id=22").get()).toEqual({total_tokens:100});
    db.prepare("INSERT INTO sessions (id,project_id,tool,source_path) VALUES (23,11,'antigravity','/fixture/source.db')").run();
    db.prepare("INSERT INTO session_usage (session_id,provider,coverage,covered_from_offset,covered_to_offset) VALUES (23,'antigravity','partial',0,0)").run();
    expect(db.pragma("foreign_key_check")).toEqual([]);
    expect(db.pragma("foreign_keys", {simple:true})).toBe(1);
  } finally {db.close();}
  const reopened = openDatabase(file);
  expect(reopened.prepare("SELECT COUNT(*) AS n FROM sessions").get()).toEqual({n:2});
  reopened.close();
});
it("rolls back a failed upgrade and keeps the old constraint/data", async () => {
  const {file,db} = await legacy();
  db.pragma("foreign_keys = OFF");
  db.prepare("UPDATE sessions SET project_id=999 WHERE id=22").run(); db.close();
  expect(() => openDatabase(file)).toThrow("foreign key check");
  const check = new Database(file, {readonly:true});
  expect((check.prepare("SELECT sql FROM sqlite_master WHERE name='sessions'").get() as {sql:string}).sql).not.toContain("'antigravity'");
  expect(check.prepare("SELECT COUNT(*) AS n FROM summaries").get()).toEqual({n:1}); check.close();
});

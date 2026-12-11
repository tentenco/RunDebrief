import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";

const migrationPath = fileURLToPath(
  new URL("../migrations/001_initial.sql", import.meta.url),
);
const antigravityMigrationPath = fileURLToPath(
  new URL("../migrations/002_antigravity.sql", import.meta.url),
);
const indexesMigrationPath = fileURLToPath(
  new URL("../migrations/003_indexes.sql", import.meta.url),
);

export type DebriefDatabase = Database.Database;

function hasColumns(db: Database.Database, table: string, required: string[]): boolean {
  const cols = new Set(
    (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
      (column) => column.name,
    ),
  );
  return required.every((name) => cols.has(name));
}

export function openDatabase(dbPath: string): DebriefDatabase {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.exec(fs.readFileSync(migrationPath, "utf8"));
  try {
    const schema = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'sessions'").get() as { sql: string };
    if (/tool\s+TEXT\s+CHECK/i.test(schema.sql) && !schema.sql.includes("'antigravity'")) {
      db.pragma("foreign_keys = OFF");
      try {
        db.transaction(() => {
          db.exec(fs.readFileSync(antigravityMigrationPath, "utf8"));
          if ((db.pragma("foreign_key_check") as unknown[]).length > 0) throw new Error("Antigravity migration failed foreign key check");
        })();
      } finally { db.pragma("foreign_keys = ON"); }
    }
    const userVersion = db.pragma("user_version", { simple: true }) as number;
    if (
      userVersion < 3 &&
      hasColumns(db, "sessions", ["id", "project_id", "started_at", "ended_at"]) &&
      hasColumns(db, "summaries", ["id", "session_id", "project_id", "model", "generated_at"])
    ) {
      db.exec(fs.readFileSync(indexesMigrationPath, "utf8"));
    }
    return db;
  } catch (error) { db.close(); throw error; }
}

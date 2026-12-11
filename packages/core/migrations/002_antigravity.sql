-- Run transactionally with foreign_keys disabled on the connection, then
-- foreign_key_check before commit. IDs and child references remain unchanged.
CREATE TABLE sessions_antigravity (
  id INTEGER PRIMARY KEY,
  project_id INTEGER REFERENCES projects(id),
  tool TEXT CHECK(tool IN ('claude-code','codex','antigravity')),
  source_path TEXT UNIQUE,
  started_at TEXT, ended_at TEXT,
  git_branch TEXT,
  scan_offset INTEGER DEFAULT 0
);
INSERT INTO sessions_antigravity SELECT * FROM sessions;
DROP TABLE sessions;
ALTER TABLE sessions_antigravity RENAME TO sessions;

CREATE TABLE session_usage_antigravity (
  session_id INTEGER PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK(provider IN ('claude-code','codex','antigravity')),
  model TEXT,
  input_tokens INTEGER CHECK(input_tokens IS NULL OR input_tokens >= 0),
  base_input_tokens INTEGER CHECK(base_input_tokens IS NULL OR base_input_tokens >= 0),
  cache_read_input_tokens INTEGER CHECK(cache_read_input_tokens IS NULL OR cache_read_input_tokens >= 0),
  cache_creation_input_tokens INTEGER CHECK(cache_creation_input_tokens IS NULL OR cache_creation_input_tokens >= 0),
  output_tokens INTEGER CHECK(output_tokens IS NULL OR output_tokens >= 0),
  reasoning_output_tokens INTEGER CHECK(reasoning_output_tokens IS NULL OR reasoning_output_tokens >= 0),
  provider_total_tokens INTEGER CHECK(provider_total_tokens IS NULL OR provider_total_tokens >= 0),
  total_tokens INTEGER CHECK(total_tokens IS NULL OR total_tokens >= 0),
  observed_at TEXT,
  coverage TEXT NOT NULL CHECK(coverage IN ('complete','partial')),
  covered_from_offset INTEGER NOT NULL CHECK(covered_from_offset >= 0),
  covered_to_offset INTEGER NOT NULL CHECK(covered_to_offset >= covered_from_offset)
);
INSERT INTO session_usage_antigravity SELECT * FROM session_usage;
DROP TABLE session_usage;
ALTER TABLE session_usage_antigravity RENAME TO session_usage;
PRAGMA user_version = 2;

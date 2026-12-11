-- Additive, reversible secondary indexes (D-052 / PERF-004).
-- Zero table rewrites or row mutations.
-- Rollback: DROP INDEX IF EXISTS on each index below and PRAGMA user_version = 2.

CREATE INDEX IF NOT EXISTS idx_sessions_project_activity
  ON sessions(project_id, COALESCE(ended_at, started_at, '') DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_sessions_activity
  ON sessions(COALESCE(ended_at, started_at));

CREATE INDEX IF NOT EXISTS idx_summaries_session_model_gen
  ON summaries(session_id, model, COALESCE(generated_at, '') DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_summaries_project_session
  ON summaries(project_id, session_id);

PRAGMA user_version = 3;

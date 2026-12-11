import type {
  AgentTool,
  UsageDashboardBucket,
  UsageDashboardSnapshot,
} from "../types";
import { isMissingSessionUsageTable } from "./dashboard-query";

export interface UsageDashboardQueryReader {
  select<T>(query: string, bindValues?: unknown[]): Promise<T>;
}

interface UsageDashboardRow {
  usage_day: string;
  usage_tool: AgentTool;
  usage_model: string | null;
  indexed_sessions: number;
  observed_sessions: number;
  known_total_sessions: number;
  complete_sessions: number;
  partial_sessions: number;
  total_tokens: number;
  input_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
  output_tokens: number;
  reasoning_output_tokens: number;
}

export const USAGE_DASHBOARD_QUERY = String.raw`
WITH recent_sessions AS (
  SELECT s.id,
         date(COALESCE(s.ended_at, s.started_at), 'localtime') AS usage_day,
         s.tool AS usage_tool,
         u.session_id AS has_usage,
         u.model AS session_model,
         u.coverage,
         u.total_tokens,
         u.input_tokens,
         u.cache_read_input_tokens,
         u.cache_creation_input_tokens,
         u.output_tokens,
         u.reasoning_output_tokens
    FROM sessions s
    LEFT JOIN session_usage u ON u.session_id = s.id
   WHERE s.tool IN ('claude-code', 'codex', 'antigravity')
     AND COALESCE(s.ended_at, s.started_at) >= datetime('now', '-31 days')
     AND date(COALESCE(s.ended_at, s.started_at), 'localtime')
         BETWEEN date('now', 'localtime', '-29 days')
             AND date('now', 'localtime')
),
event_models AS (
  SELECT rs.id AS session_id,
         rs.usage_day,
         rs.usage_tool,
         e.model AS usage_model,
         rs.coverage,
         SUM(COALESCE(e.total_tokens, 0)) AS total_tokens,
         SUM(COALESCE(e.input_tokens, 0)) AS input_tokens,
         SUM(COALESCE(e.cache_read_input_tokens, 0)) AS cache_read_input_tokens,
         SUM(COALESCE(e.cache_creation_input_tokens, 0)) AS cache_creation_input_tokens,
         SUM(COALESCE(e.output_tokens, 0)) AS output_tokens,
         SUM(COALESCE(e.reasoning_output_tokens, 0)) AS reasoning_output_tokens,
         ROW_NUMBER() OVER (
           PARTITION BY rs.id
           ORDER BY SUM(COALESCE(e.total_tokens, 0)) DESC, COALESCE(e.model, '') ASC
         ) AS model_rank
    FROM recent_sessions rs
    JOIN session_usage_events e ON e.session_id = rs.id
   WHERE rs.has_usage IS NOT NULL
     AND rs.total_tokens IS NOT NULL
   GROUP BY rs.id, e.model
),
session_parts AS (
  SELECT usage_day,
         usage_tool,
         usage_model,
         CASE WHEN model_rank = 1 THEN 1 ELSE 0 END AS indexed_sessions,
         CASE WHEN model_rank = 1 THEN 1 ELSE 0 END AS observed_sessions,
         CASE WHEN model_rank = 1 THEN 1 ELSE 0 END AS known_total_sessions,
         CASE WHEN model_rank = 1 AND coverage = 'complete' THEN 1 ELSE 0 END AS complete_sessions,
         CASE WHEN model_rank = 1 AND coverage = 'partial' THEN 1 ELSE 0 END AS partial_sessions,
         total_tokens,
         input_tokens,
         cache_read_input_tokens,
         cache_creation_input_tokens,
         output_tokens,
         reasoning_output_tokens
    FROM event_models
  UNION ALL
  SELECT rs.usage_day,
         rs.usage_tool,
         rs.session_model AS usage_model,
         1 AS indexed_sessions,
         CASE WHEN rs.has_usage IS NOT NULL THEN 1 ELSE 0 END AS observed_sessions,
         CASE WHEN rs.total_tokens IS NOT NULL THEN 1 ELSE 0 END AS known_total_sessions,
         CASE WHEN rs.coverage = 'complete' THEN 1 ELSE 0 END AS complete_sessions,
         CASE WHEN rs.coverage = 'partial' THEN 1 ELSE 0 END AS partial_sessions,
         COALESCE(rs.total_tokens, 0) AS total_tokens,
         COALESCE(rs.input_tokens, 0) AS input_tokens,
         COALESCE(rs.cache_read_input_tokens, 0) AS cache_read_input_tokens,
         COALESCE(rs.cache_creation_input_tokens, 0) AS cache_creation_input_tokens,
         COALESCE(rs.output_tokens, 0) AS output_tokens,
         COALESCE(rs.reasoning_output_tokens, 0) AS reasoning_output_tokens
    FROM recent_sessions rs
   WHERE NOT (
     rs.has_usage IS NOT NULL
     AND rs.total_tokens IS NOT NULL
     AND EXISTS (SELECT 1 FROM session_usage_events e WHERE e.session_id = rs.id)
   )
)
SELECT usage_day,
       usage_tool,
       usage_model,
       SUM(indexed_sessions) AS indexed_sessions,
       SUM(observed_sessions) AS observed_sessions,
       SUM(known_total_sessions) AS known_total_sessions,
       SUM(complete_sessions) AS complete_sessions,
       SUM(partial_sessions) AS partial_sessions,
       SUM(total_tokens) AS total_tokens,
       SUM(input_tokens) AS input_tokens,
       SUM(cache_read_input_tokens) AS cache_read_input_tokens,
       SUM(cache_creation_input_tokens) AS cache_creation_input_tokens,
       SUM(output_tokens) AS output_tokens,
       SUM(reasoning_output_tokens) AS reasoning_output_tokens
  FROM session_parts
 GROUP BY usage_day, usage_tool, usage_model
 ORDER BY usage_day ASC, usage_tool ASC, usage_model ASC`;

export async function loadUsageDashboardSnapshot(
  reader: UsageDashboardQueryReader,
  now = new Date(),
): Promise<UsageDashboardSnapshot> {
  try {
    const rows = await reader.select<UsageDashboardRow[]>(
      USAGE_DASHBOARD_QUERY,
    );
    return {
      buckets: rows.map(mapUsageDashboardBucket),
      supported: true,
      loadedAt: now.toISOString(),
    };
  } catch (error) {
    if (!isMissingUsageDashboardTable(error)) throw error;
    return {
      buckets: [],
      supported: false,
      loadedAt: now.toISOString(),
    };
  }
}

function isMissingUsageDashboardTable(error: unknown): boolean {
  if (isMissingSessionUsageTable(error)) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /\bno such table:\s*(?:[^\s;,.]+\.)?["'`\[]?session_usage_events["'`\]]?(?:\s|$|;|,)/iu.test(
    message,
  );
}

function mapUsageDashboardBucket(
  row: UsageDashboardRow,
): UsageDashboardBucket {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(row.usage_day)) {
    throw new Error("Usage dashboard returned an invalid local day.");
  }
  if (
    row.usage_tool !== "codex" &&
    row.usage_tool !== "claude-code" &&
    row.usage_tool !== "antigravity"
  ) {
    throw new Error("Usage dashboard returned an unsupported Agent tool.");
  }
  return {
    day: row.usage_day,
    tool: row.usage_tool,
    model: row.usage_model,
    indexedSessions: nonnegativeInteger(row.indexed_sessions),
    observedSessions: nonnegativeInteger(row.observed_sessions),
    knownTotalSessions: nonnegativeInteger(row.known_total_sessions),
    completeSessions: nonnegativeInteger(row.complete_sessions),
    partialSessions: nonnegativeInteger(row.partial_sessions),
    totalTokens: nonnegativeInteger(row.total_tokens),
    inputTokens: nonnegativeInteger(row.input_tokens),
    cacheReadInputTokens: nonnegativeInteger(row.cache_read_input_tokens),
    cacheCreationInputTokens: nonnegativeInteger(
      row.cache_creation_input_tokens,
    ),
    outputTokens: nonnegativeInteger(row.output_tokens),
    reasoningOutputTokens: nonnegativeInteger(row.reasoning_output_tokens),
  };
}

function nonnegativeInteger(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error("Usage dashboard returned an invalid token aggregate.");
  }
  return value;
}

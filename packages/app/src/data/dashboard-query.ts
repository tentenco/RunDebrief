import type {
  AgentTool,
  LiveStatus,
  Project,
  ProjectDetail,
  Session,
  SessionUsage,
  Summary,
} from "../types";

export interface DashboardQueryReader {
  select<T>(query: string, bindValues?: unknown[]): Promise<T>;
}

export interface DashboardQueryMessages {
  projectMissing: string;
  summaryUnavailable: string;
}

export interface DashboardRow {
  project_id: number;
  project_path: string;
  project_name: string;
  project_client: string | null;
  project_pinned: number | null;
  project_hidden: number | null;
  project_brain_linked: number | null;
  project_last_activity_at: string | null;
  session_id: number | null;
  session_project_id: number | null;
  session_tool: AgentTool | null;
  session_started_at: string | null;
  session_ended_at: string | null;
  session_git_branch: string | null;
  summary_id: number | null;
  summary_generated_at: string | null;
  summary_model: string | null;
  summary_state_summary: string | null;
  summary_open_items: string | null;
  summary_next_steps: string | null;
  summary_decisions: string | null;
  summary_key_files: string | null;
  summary_blocked: number | null;
  summary_blocked_reason: string | null;
  summary_acknowledged: number | null;
  usage_session_id?: number | null;
  usage_provider?: AgentTool | null;
  usage_model?: string | null;
  usage_input_tokens?: number | null;
  usage_base_input_tokens?: number | null;
  usage_cache_read_input_tokens?: number | null;
  usage_cache_creation_input_tokens?: number | null;
  usage_output_tokens?: number | null;
  usage_reasoning_output_tokens?: number | null;
  usage_provider_total_tokens?: number | null;
  usage_total_tokens?: number | null;
  usage_observed_at?: string | null;
  usage_coverage?: "complete" | "partial" | null;
  usage_covered_from_offset?: number | null;
  usage_covered_to_offset?: number | null;
  live_pid: number | null;
  live_tool: AgentTool | null;
  live_tmux_target: string | null;
  live_detected_at: string | null;
}

const PROJECT_COLUMNS = String.raw`
  p.id AS project_id,
  p.path AS project_path,
  p.name AS project_name,
  p.client AS project_client,
  p.pinned AS project_pinned,
  p.hidden AS project_hidden,
  p.brain_linked AS project_brain_linked,
  p.last_activity_at AS project_last_activity_at`;

const SESSION_COLUMNS = String.raw`
  s.id AS session_id,
  s.project_id AS session_project_id,
  s.tool AS session_tool,
  s.started_at AS session_started_at,
  s.ended_at AS session_ended_at,
  s.git_branch AS session_git_branch`;

const SUMMARY_COLUMNS = String.raw`
  sm.id AS summary_id,
  sm.generated_at AS summary_generated_at,
  sm.model AS summary_model,
  sm.state_summary AS summary_state_summary,
  sm.open_items AS summary_open_items,
  sm.next_steps AS summary_next_steps,
  sm.decisions AS summary_decisions,
  sm.key_files AS summary_key_files,
  sm.blocked AS summary_blocked,
  sm.blocked_reason AS summary_blocked_reason,
  sm.acknowledged AS summary_acknowledged`;

const USAGE_COLUMNS = String.raw`
  u.session_id AS usage_session_id,
  u.provider AS usage_provider,
  u.model AS usage_model,
  u.input_tokens AS usage_input_tokens,
  u.base_input_tokens AS usage_base_input_tokens,
  u.cache_read_input_tokens AS usage_cache_read_input_tokens,
  u.cache_creation_input_tokens AS usage_cache_creation_input_tokens,
  u.output_tokens AS usage_output_tokens,
  u.reasoning_output_tokens AS usage_reasoning_output_tokens,
  u.provider_total_tokens AS usage_provider_total_tokens,
  u.total_tokens AS usage_total_tokens,
  u.observed_at AS usage_observed_at,
  u.coverage AS usage_coverage,
  u.covered_from_offset AS usage_covered_from_offset,
  u.covered_to_offset AS usage_covered_to_offset`;

const LIVE_COLUMNS = String.raw`
  live.pid AS live_pid,
  live.tool AS live_tool,
  live.tmux_target AS live_tmux_target,
  live.detected_at AS live_detected_at`;

function overviewQuery(includeUsage: boolean): string {
  return String.raw`
WITH ranked_sessions AS (
  SELECT s.id,
         s.project_id,
         ROW_NUMBER() OVER (
           PARTITION BY s.project_id
           ORDER BY COALESCE(s.ended_at, s.started_at, '') DESC, s.id DESC
         ) AS session_rank
    FROM sessions s
),
latest_sessions AS MATERIALIZED (
  SELECT id AS session_id, project_id
    FROM ranked_sessions
   WHERE session_rank = 1
),
ranked_summaries AS (
  SELECT sm.id AS summary_id,
         sm.session_id,
         ROW_NUMBER() OVER (
           PARTITION BY sm.session_id
           ORDER BY COALESCE(sm.generated_at, '') DESC, sm.id DESC
         ) AS summary_rank
    FROM summaries sm
   WHERE sm.model <> 'rules-extraction'
     AND sm.session_id IN (SELECT session_id FROM latest_sessions)
),
latest_summaries AS (
  SELECT summary_id, session_id
    FROM ranked_summaries
   WHERE summary_rank = 1
)
SELECT ${PROJECT_COLUMNS},
       ${SESSION_COLUMNS},
       ${SUMMARY_COLUMNS},
       ${includeUsage ? `${USAGE_COLUMNS},` : ""}
       ${LIVE_COLUMNS}
  FROM projects p
  LEFT JOIN latest_sessions ls_sess
    ON ls_sess.project_id = p.id
  LEFT JOIN sessions s
    ON s.id = ls_sess.session_id
  LEFT JOIN latest_summaries ls
    ON ls.session_id = s.id
  LEFT JOIN summaries sm
    ON sm.id = ls.summary_id
  ${includeUsage ? "LEFT JOIN session_usage u ON u.session_id = s.id" : ""}
  LEFT JOIN live_status live ON live.project_id = p.id
 ORDER BY p.id ASC`;
}

function projectDetailQuery(includeUsage: boolean): string {
  return String.raw`
WITH selected_project AS (
  SELECT id, path, name, client, pinned, hidden, brain_linked, last_activity_at
    FROM projects
   WHERE id = ?
),
project_sessions AS MATERIALIZED (
  SELECT s.id, s.project_id, s.tool, s.started_at, s.ended_at, s.git_branch
    FROM sessions s
    JOIN selected_project p ON p.id = s.project_id
),
ranked_summaries AS (
  SELECT sm.id AS summary_id,
         sm.session_id,
         ROW_NUMBER() OVER (
           PARTITION BY sm.session_id
           ORDER BY COALESCE(sm.generated_at, '') DESC, sm.id DESC
         ) AS summary_rank
    FROM summaries sm
   WHERE sm.model <> 'rules-extraction'
     AND sm.session_id IN (SELECT id FROM project_sessions)
),
latest_summaries AS (
  SELECT summary_id, session_id
    FROM ranked_summaries
   WHERE summary_rank = 1
)
SELECT ${PROJECT_COLUMNS},
       ${SESSION_COLUMNS},
       ${SUMMARY_COLUMNS},
       ${includeUsage ? `${USAGE_COLUMNS},` : ""}
       ${LIVE_COLUMNS}
  FROM selected_project p
  LEFT JOIN project_sessions s ON s.project_id = p.id
  LEFT JOIN latest_summaries ls ON ls.session_id = s.id
  LEFT JOIN summaries sm ON sm.id = ls.summary_id
  ${includeUsage ? "LEFT JOIN session_usage u ON u.session_id = s.id" : ""}
  LEFT JOIN live_status live ON live.project_id = p.id
 ORDER BY COALESCE(s.ended_at, s.started_at, '') DESC, s.id DESC`;
}

export const OVERVIEW_QUERY_WITH_USAGE = overviewQuery(true);
export const OVERVIEW_QUERY_WITHOUT_USAGE = overviewQuery(false);
export const PROJECT_DETAIL_QUERY_WITH_USAGE = projectDetailQuery(true);
export const PROJECT_DETAIL_QUERY_WITHOUT_USAGE = projectDetailQuery(false);

export async function loadDashboardOverview(
  reader: DashboardQueryReader,
  summaryUnavailable: string,
): Promise<Project[]> {
  const rows = await selectWithUsageFallback(
    reader,
    OVERVIEW_QUERY_WITH_USAGE,
    OVERVIEW_QUERY_WITHOUT_USAGE,
  );
  return rows.map((row) => mapProject(row, summaryUnavailable));
}

export async function loadDashboardProjectDetail(
  reader: DashboardQueryReader,
  projectId: number,
  messages: DashboardQueryMessages,
): Promise<ProjectDetail> {
  const rows = await selectWithUsageFallback(
    reader,
    PROJECT_DETAIL_QUERY_WITH_USAGE,
    PROJECT_DETAIL_QUERY_WITHOUT_USAGE,
    [projectId],
  );
  if (rows.length === 0) throw new Error(messages.projectMissing);
  const sessions = rows.flatMap((row) => {
    const session = mapSession(row, messages.summaryUnavailable);
    return session ? [session] : [];
  });
  return {
    project: mapProject(rows[0]!, messages.summaryUnavailable, sessions[0] ?? null),
    sessions,
  };
}

async function selectWithUsageFallback(
  reader: DashboardQueryReader,
  queryWithUsage: string,
  queryWithoutUsage: string,
  bindValues?: unknown[],
): Promise<DashboardRow[]> {
  try {
    return await reader.select<DashboardRow[]>(queryWithUsage, bindValues);
  } catch (error) {
    if (!isMissingSessionUsageTable(error)) throw error;
    return reader.select<DashboardRow[]>(queryWithoutUsage, bindValues);
  }
}

function mapProject(
  row: DashboardRow,
  summaryUnavailable: string,
  latestSession = mapSession(row, summaryUnavailable),
): Project {
  return {
    id: row.project_id,
    path: row.project_path,
    name: row.project_name,
    client: row.project_client,
    pinned: row.project_pinned === 1,
    hidden: row.project_hidden === 1,
    brainLinked: row.project_brain_linked === 1,
    lastActivityAt: row.project_last_activity_at,
    latestSession,
    liveStatus: mapLiveStatus(row),
    summaryState: !latestSession?.summary
      ? "awaiting-summary"
      : latestSession.summary.model === "rules-fallback"
        ? "degraded"
        : "ready",
  };
}

function mapSession(
  row: DashboardRow,
  summaryUnavailable: string,
): Session | null {
  if (
    row.session_id == null ||
    row.session_project_id == null ||
    row.session_tool == null
  ) {
    return null;
  }
  return {
    id: row.session_id,
    projectId: row.session_project_id,
    tool: row.session_tool,
    startedAt: row.session_started_at,
    endedAt: row.session_ended_at,
    gitBranch: row.session_git_branch,
    summary: mapSummary(row, summaryUnavailable),
    usage: mapSessionUsage(row),
  };
}

function mapSummary(
  row: DashboardRow,
  summaryUnavailable: string,
): Summary | null {
  if (row.summary_id == null || row.session_id == null || row.summary_model == null) {
    return null;
  }
  return {
    id: row.summary_id,
    sessionId: row.session_id,
    generatedAt: row.summary_generated_at,
    model: row.summary_model,
    stateSummary: row.summary_state_summary ?? summaryUnavailable,
    openItems: decodeStringArray(row.summary_open_items),
    nextSteps: decodeStringArray(row.summary_next_steps),
    decisions: decodeStringArray(row.summary_decisions),
    keyFiles: decodeStringArray(row.summary_key_files),
    blocked: row.summary_blocked === 1,
    blockedReason: row.summary_blocked_reason,
    acknowledged: row.summary_acknowledged === 1,
  };
}

function mapLiveStatus(row: DashboardRow): LiveStatus | null {
  if (
    row.live_pid == null &&
    row.live_tool == null &&
    row.live_tmux_target == null &&
    row.live_detected_at == null
  ) {
    return null;
  }
  return {
    pid: row.live_pid,
    tool: row.live_tool,
    tmuxTarget: row.live_tmux_target,
    detectedAt: row.live_detected_at,
  };
}

export function mapSessionUsage(row: DashboardRow): SessionUsage | null {
  if (
    row.usage_session_id == null ||
    row.usage_provider == null ||
    row.usage_coverage == null ||
    row.usage_covered_from_offset == null ||
    row.usage_covered_to_offset == null
  ) {
    return null;
  }
  return {
    provider: row.usage_provider,
    model: row.usage_model ?? null,
    inputTokens: row.usage_input_tokens ?? null,
    baseInputTokens: row.usage_base_input_tokens ?? null,
    cacheReadInputTokens: row.usage_cache_read_input_tokens ?? null,
    cacheCreationInputTokens: row.usage_cache_creation_input_tokens ?? null,
    outputTokens: row.usage_output_tokens ?? null,
    reasoningOutputTokens: row.usage_reasoning_output_tokens ?? null,
    providerTotalTokens: row.usage_provider_total_tokens ?? null,
    totalTokens: row.usage_total_tokens ?? null,
    observedAt: row.usage_observed_at ?? null,
    coverage: row.usage_coverage,
    coveredFromOffset: row.usage_covered_from_offset,
    coveredToOffset: row.usage_covered_to_offset,
  };
}

export function isMissingSessionUsageTable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const missingTableToken = /\bno such table:\s*([^\s;,]+)/iu.exec(
    message,
  )?.[1];
  if (!missingTableToken) return false;
  const segments = missingTableToken.split(".");
  if (segments.length > 2) return false;
  const tableIdentifier = segments.at(-1);
  if (!tableIdentifier) return false;
  return (
    unquoteSqliteIdentifier(tableIdentifier).toLocaleLowerCase() ===
    "session_usage"
  );
}

function unquoteSqliteIdentifier(identifier: string): string {
  const closingByOpening: Readonly<Record<string, string>> = {
    '"': '"',
    "'": "'",
    "`": "`",
    "[": "]",
  };
  const closing = closingByOpening[identifier[0] ?? ""];
  if (!closing) return identifier;
  return identifier.endsWith(closing)
    ? identifier.slice(1, -1)
    : identifier;
}

function decodeStringArray(value: string | null): string[] {
  if (!value || value === "[]") return [];
  try {
    const decoded: unknown = JSON.parse(value);
    return Array.isArray(decoded)
      ? decoded.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

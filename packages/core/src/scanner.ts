import path from "node:path";
import type { Statement } from "better-sqlite3";
import type { DebriefDatabase } from "./db.js";
import type {
  CoreLogger,
  DiscoveredSessionSource,
  ExtractedMessage,
  GitSnapshot,
  KnownSessionSource,
  RuleExtraction,
  ScanMetrics,
  ScanOptions,
  SessionAdapter,
  SessionSource,
  SubagentUsageSource,
  TokenUsage,
  TokenUsageEvent,
  ToolName,
  UsageBackfillSuccess,
  UsageExtraction,
} from "./types.js";
import { MESSAGE_LIMIT } from "./adapters/incremental.js";
import {
  abortReason,
  runWithConcurrency,
  throwIfAborted,
} from "./adapters/shared.js";
import { preferCumulativeUsage } from "./adapters/usage.js";
import { GitAdapter } from "./adapters/git.js";

const CLAUDE_USAGE_BACKFILL_FILE_LIMIT = 64 * 1024 * 1024;
const CODEX_USAGE_BACKFILL_TAIL_LIMIT = 8 * 1024 * 1024;
const ANTIGRAVITY_USAGE_BACKFILL_ESTIMATE = 2 * 1024 * 1024;
const USAGE_BACKFILL_SCAN_BUDGET = 512 * 1024 * 1024;
const MAX_TARGET_SOURCE_PATHS = 128;
const GIT_INSPECT_CONCURRENCY = 8;
const SUBAGENT_MTIME_GRACE_MS = 5_000;
const MAX_CHECKED_CACHE_ENTRIES = 8_192;

type PreparedStatement = Statement<unknown[]>;

interface ProjectRow {
  id: number;
}

interface SessionRow {
  id: number;
  project_id: number;
  tool: ToolName;
  source_path: string;
  scan_offset: number | null;
  started_at: string | null;
  ended_at: string | null;
  git_branch: string | null;
}

interface PreloadedSessionRow extends SessionRow {
  project_path: string;
}

interface SummaryRow {
  id: number;
  state_summary: string | null;
  key_files: string | null;
}

interface PreloadedSummaryRow extends SummaryRow {
  session_id: number;
}

interface SessionUsageRow {
  session_id: number;
  provider: ToolName;
  model: string | null;
  input_tokens: number | null;
  base_input_tokens: number | null;
  cache_read_input_tokens: number | null;
  cache_creation_input_tokens: number | null;
  output_tokens: number | null;
  reasoning_output_tokens: number | null;
  provider_total_tokens: number | null;
  total_tokens: number | null;
  observed_at: string | null;
  coverage: "complete" | "partial";
  covered_from_offset: number;
  covered_to_offset: number;
}

interface StoredRuleSummary {
  version: 1;
  digest: string;
  messages: ExtractedMessage[];
  git: GitSnapshot | null;
}

interface SelectedSession {
  adapter: SessionAdapter;
  source: DiscoveredSessionSource;
}

interface UsageBackfillBudget {
  remainingBytes: number;
}

interface PreparedUsageBackfill {
  result: UsageBackfillSuccess | null;
  partialBaseline: boolean;
}

type ScannerMetrics = ScanMetrics & {
  usageBackfillFiles: number;
  usageBackfillBytes: number;
  usageBackfillDeferred: number;
};

interface SubagentAgentState {
  maxObservedAtMs: number;
  eventTotals: Map<string, number | null>;
}

interface PreloadedSubagentEventRow {
  session_id: number;
  provider_message_id: string;
  total_tokens: number | null;
  observed_at: string | null;
}

interface PreloadedState {
  projectIdByPath: Map<string, number>;
  sessionsBySourcePath: Map<string, PreloadedSessionRow>;
  knownSources: Map<string, KnownSessionSource>;
  usageBySessionId: Map<number, SessionUsageRow>;
  ruleSummaryBySessionId: Map<number, SummaryRow>;
  subagentStateBySessionId: Map<number, Map<string, SubagentAgentState>>;
}

interface ScannerStatements {
  preloadProjects: PreparedStatement;
  preloadSessions: PreparedStatement;
  preloadUsage: PreparedStatement;
  preloadRuleSummaries: PreparedStatement;
  preloadSubagentEvents: PreparedStatement;
  countProjects: PreparedStatement;
  insertProject: PreparedStatement;
  selectProjectId: PreparedStatement;
  upsertSession: PreparedStatement;
  selectSession: PreparedStatement;
  updateSession: PreparedStatement;
  recomputeProjectLastActivity: PreparedStatement;
  deleteNonRuleSummaries: PreparedStatement;
  advanceProjectLastActivity: PreparedStatement;
  clearUsageEvents: PreparedStatement;
  clearSessionUsage: PreparedStatement;
  upsertUsageEvent: PreparedStatement;
  aggregateClaudeUsage: PreparedStatement;
  upsertSessionUsage: PreparedStatement;
  insertRuleSummary: PreparedStatement;
  updateRuleSummary: PreparedStatement;
}

export class Scanner {
  private statements: ScannerStatements | null = null;
  private readonly checkedSubagentFiles = new Map<string, string>();
  private readonly checkedEmptyAntigravityBackfill = new Map<string, string>();

  constructor(
    private readonly db: DebriefDatabase,
    private readonly adapters: SessionAdapter[],
    private readonly gitAdapter: GitAdapter,
    private readonly logger: CoreLogger,
  ) {}

  async scan(options: ScanOptions = {}): Promise<ScanMetrics> {
    const metrics: ScannerMetrics = {
      discoveredFiles: 0,
      discoveredSourceBytes: 0,
      metadataBytesRead: 0,
      selectedFiles: 0,
      selectedSourceBytes: 0,
      deferredFiles: 0,
      parsedFiles: 0,
      unchangedFiles: 0,
      skippedFiles: 0,
      parsedBytes: 0,
      usageBackfillFiles: 0,
      usageBackfillBytes: 0,
      usageBackfillDeferred: 0,
      projectCount: 0,
    };
    const stmts = this.getStatements();
    const preloaded = this.preloadState(stmts);
    const selectedByProject = new Map<string, SelectedSession>();
    const targetedBySource = new Map<string, SelectedSession>();
    const targetSourcePaths = boundedTargetSourcePaths(
      options.targetSourcePaths,
    );
    let eligibleFiles = 0;
    const gitCache = new Map<string, GitSnapshot | null>();
    const usageBackfillBudget: UsageBackfillBudget = {
      remainingBytes: boundedBackfillBudget(
        options.usageBackfillBudgetBytes,
      ),
    };

    for (const adapter of this.adapters) {
      throwIfAborted(options.signal);
      try {
        for await (const source of adapter.discover({
          knownSources: preloaded.knownSources,
          signal: options.signal,
        })) {
          throwIfAborted(options.signal);
          metrics.discoveredFiles += 1;
          metrics.discoveredSourceBytes += source.sourceSizeBytes;
          metrics.metadataBytesRead += source.metadataBytesRead;
          if (source.projectPath === null) {
            metrics.skippedFiles += 1;
            continue;
          }
          eligibleFiles += 1;
          if (targetSourcePaths.has(source.sourcePath)) {
            targetedBySource.set(source.sourcePath, { adapter, source });
          }
          // CLI conversations are few, and must remain visible even when a
          // different provider has a newer session for the same project.
          if (source.tool === "antigravity") {
            targetedBySource.set(source.sourcePath, { adapter, source });
            continue;
          }
          // Existing indexed Claude sessions that have unindexed or updated
          // subagent transcripts must also be visited for usage backfill even
          // when a newer session now leads the project.
          if (source.tool === "claude-code" && source.subagentUsageFiles?.length) {
            const existingSession = preloaded.sessionsBySourcePath.get(
              source.sourcePath,
            );
            if (
              existingSession &&
              selectPendingSubagents(
                source,
                existingSession,
                preloaded,
                this.checkedSubagentFiles,
              ).length > 0
            ) {
              targetedBySource.set(source.sourcePath, { adapter, source });
            }
          }
          const current = selectedByProject.get(source.projectPath);
          if (!current || isMoreRecentSource(source, current.source)) {
            selectedByProject.set(source.projectPath, { adapter, source });
          }
        }
      } catch (error) {
        if (options.signal?.aborted) throw abortReason(options.signal);
        this.logger.error(
          {
            event: "adapter_scan_failed",
            tool: adapter.tool,
            reason: error instanceof Error ? error.message : String(error),
          },
          "Adapter failed; continuing with remaining sources",
        );
      }
    }

    const selectedBySource = new Map<string, SelectedSession>();
    for (const candidate of selectedByProject.values()) {
      selectedBySource.set(candidate.source.sourcePath, candidate);
    }
    for (const candidate of targetedBySource.values()) {
      selectedBySource.set(candidate.source.sourcePath, candidate);
    }
    const selected = [...selectedBySource.values()].sort((left, right) => {
      const projectOrder = left.source.projectPath.localeCompare(
        right.source.projectPath,
      );
      return (
        projectOrder ||
        left.source.sourcePath.localeCompare(right.source.sourcePath)
      );
    });
    metrics.selectedFiles = selected.length;
    metrics.deferredFiles = eligibleFiles - selected.length;
    metrics.selectedSourceBytes = selected.reduce(
      (total, candidate) => total + candidate.source.sourceSizeBytes,
      0,
    );
    this.logger.info(
      {
        event: "scan_selection_complete",
        discoveredFiles: metrics.discoveredFiles,
        discoveredSourceBytes: metrics.discoveredSourceBytes,
        metadataBytesRead: metrics.metadataBytesRead,
        selectedFiles: metrics.selectedFiles,
        selectedSourceBytes: metrics.selectedSourceBytes,
        deferredFiles: metrics.deferredFiles,
      },
      "Selected newest session per project",
    );

    const activeCandidates: SelectedSession[] = [];
    for (const candidate of selected) {
      const existingSession = preloaded.sessionsBySourcePath.get(
        candidate.source.sourcePath,
      );
      const existingUsage = existingSession
        ? preloaded.usageBySessionId.get(existingSession.id)
        : undefined;
      const existingSummary = existingSession
        ? preloaded.ruleSummaryBySessionId.get(existingSession.id)
        : undefined;

      const pendingSubagents = selectPendingSubagents(
        candidate.source,
        existingSession,
        preloaded,
        this.checkedSubagentFiles,
      );

      if (
        pendingSubagents.length === 0 &&
        isUnchangedCompleteSession(
          candidate.source,
          existingSession,
          existingUsage,
          existingSummary,
        )
      ) {
        metrics.unchangedFiles += 1;
        continue;
      }
      activeCandidates.push(candidate);
    }

    if (activeCandidates.length > 0) {
      await this.prefetchGitSnapshots(
        activeCandidates,
        preloaded,
        gitCache,
        options.signal,
      );
    }

    for (const candidate of activeCandidates) {
      throwIfAborted(options.signal);
      try {
        await this.scanSource(
          candidate.adapter,
          candidate.source,
          stmts,
          preloaded,
          gitCache,
          usageBackfillBudget,
          metrics,
          options,
        );
      } catch (error) {
        if (options.signal?.aborted) throw abortReason(options.signal);
        metrics.skippedFiles += 1;
        this.logger.error(
          {
            event: "session_scan_failed",
            sourcePath: candidate.source.sourcePath,
            tool: candidate.source.tool,
            reason: error instanceof Error ? error.message : String(error),
          },
          "Skipping session after unexpected scanner error",
        );
      }
    }

    metrics.projectCount = (
      stmts.countProjects.get() as { count: number }
    ).count;
    this.logger.info(
      { event: "scan_complete", ...metrics },
      "Debrief scan complete",
    );
    return metrics;
  }

  private preloadState(stmts: ScannerStatements): PreloadedState {
    const projectIdByPath = new Map<string, number>();
    for (const row of stmts.preloadProjects.all() as Array<{
      id: number;
      path: string;
    }>) {
      projectIdByPath.set(row.path, row.id);
    }

    const sessionsBySourcePath = new Map<string, PreloadedSessionRow>();
    const knownSources = new Map<string, KnownSessionSource>();
    for (const row of stmts.preloadSessions.all() as PreloadedSessionRow[]) {
      sessionsBySourcePath.set(row.source_path, row);
      knownSources.set(row.source_path, {
        projectPath: row.project_path,
        sourceSizeBytes:
          row.tool === "antigravity" ? undefined : (row.scan_offset ?? 0),
      });
    }

    const usageBySessionId = new Map<number, SessionUsageRow>();
    for (const row of stmts.preloadUsage.all() as SessionUsageRow[]) {
      usageBySessionId.set(row.session_id, row);
    }

    const ruleSummaryBySessionId = new Map<number, SummaryRow>();
    for (const row of stmts.preloadRuleSummaries.all() as PreloadedSummaryRow[]) {
      ruleSummaryBySessionId.set(row.session_id, {
        id: row.id,
        state_summary: row.state_summary,
        key_files: row.key_files,
      });
    }

    const subagentStateBySessionId = new Map<
      number,
      Map<string, SubagentAgentState>
    >();
    for (const row of stmts.preloadSubagentEvents.all() as PreloadedSubagentEventRow[]) {
      const agentId = extractSubagentAgentId(row.provider_message_id);
      if (!agentId) continue;
      let byAgent = subagentStateBySessionId.get(row.session_id);
      if (!byAgent) {
        byAgent = new Map();
        subagentStateBySessionId.set(row.session_id, byAgent);
      }
      let state = byAgent.get(agentId);
      if (!state) {
        state = { maxObservedAtMs: 0, eventTotals: new Map() };
        byAgent.set(agentId, state);
      }
      state.eventTotals.set(row.provider_message_id, row.total_tokens);
      if (row.observed_at) {
        const parsedMs = Date.parse(row.observed_at);
        if (Number.isFinite(parsedMs) && parsedMs > state.maxObservedAtMs) {
          state.maxObservedAtMs = parsedMs;
        }
      }
    }

    return {
      projectIdByPath,
      sessionsBySourcePath,
      knownSources,
      usageBySessionId,
      ruleSummaryBySessionId,
      subagentStateBySessionId,
    };
  }

  private async prefetchGitSnapshots(
    candidates: readonly SelectedSession[],
    preloaded: PreloadedState,
    gitCache: Map<string, GitSnapshot | null>,
    signal?: AbortSignal,
  ): Promise<void> {
    const projectPaths: string[] = [];
    const seen = new Set<string>();
    for (const { source } of candidates) {
      if (seen.has(source.projectPath) || gitCache.has(source.projectPath)) {
        continue;
      }
      const existingSession = preloaded.sessionsBySourcePath.get(
        source.sourcePath,
      );
      const existingSummary = existingSession
        ? preloaded.ruleSummaryBySessionId.get(existingSession.id)
        : undefined;
      const likelyNeedsGit =
        !existingSession ||
        !existingSummary ||
        existingSession.project_path !== source.projectPath ||
        existingSession.tool !== source.tool ||
        (source.tool !== "antigravity" &&
          (existingSession.scan_offset ?? 0) !== source.sourceSizeBytes);
      if (likelyNeedsGit) {
        seen.add(source.projectPath);
        projectPaths.push(source.projectPath);
      }
    }

    if (projectPaths.length === 0) return;

    await runWithConcurrency(
      projectPaths,
      GIT_INSPECT_CONCURRENCY,
      async (projectPath) => {
        gitCache.set(projectPath, await this.gitAdapter.inspect(projectPath));
      },
      signal,
    );
  }

  private async scanSource(
    adapter: SessionAdapter,
    source: DiscoveredSessionSource,
    stmts: ScannerStatements,
    preloaded: PreloadedState,
    gitCache: Map<string, GitSnapshot | null>,
    usageBackfillBudget: UsageBackfillBudget,
    metrics: ScannerMetrics,
    options: ScanOptions,
  ): Promise<void> {
    throwIfAborted(options.signal);

    let projectId = preloaded.projectIdByPath.get(source.projectPath);
    if (projectId === undefined) {
      projectId = this.upsertProject(stmts, source.projectPath).id;
      preloaded.projectIdByPath.set(source.projectPath, projectId);
    }

    let session = preloaded.sessionsBySourcePath.get(source.sourcePath);
    if (
      session === undefined ||
      session.project_id !== projectId ||
      session.tool !== source.tool
    ) {
      const upserted = this.upsertSession(stmts, source, projectId);
      session = { ...upserted, project_path: source.projectPath };
      preloaded.sessionsBySourcePath.set(source.sourcePath, session);
    }

    const scanOffset = session.scan_offset ?? 0;
    const parsed = await adapter.parseIncrement(source, scanOffset, options);

    if (!parsed.ok) {
      metrics.skippedFiles += 1;
      return;
    }

    if (parsed.bytesParsed === 0) {
      metrics.unchangedFiles += 1;
    } else {
      metrics.parsedFiles += 1;
      metrics.parsedBytes += parsed.bytesParsed;
    }

    const existingUsage = preloaded.usageBySessionId.get(session.id);
    const sourceRestarted =
      (source.tool !== "antigravity" && scanOffset > source.sourceSizeBytes) ||
      parsed.nextOffset < scanOffset;
    const usageProviderChanged =
      existingUsage !== undefined &&
      existingUsage.provider !== source.tool;
    const usageReset = sourceRestarted || usageProviderChanged;
    const retainedUsage = usageReset ? undefined : existingUsage;
    const agFingerprint = sourceFingerprint(
      source.sourceSizeBytes,
      source.mtimeMs,
    );
    const antigravityBackfillCached =
      source.tool === "antigravity" &&
      this.checkedEmptyAntigravityBackfill.get(source.sourcePath) ===
        agFingerprint;
    const needsUsageBackfill =
      !sourceRestarted &&
      scanOffset > 0 &&
      !antigravityBackfillCached &&
      (retainedUsage === undefined || retainedUsage.coverage === "partial");
    const usageBackfill = needsUsageBackfill
      ? await this.prepareUsageBackfill(
          adapter,
          source,
          scanOffset,
          usageBackfillBudget,
          metrics,
          options,
        )
      : { result: null, partialBaseline: false };
    if (
      source.tool === "antigravity" &&
      usageBackfill.result !== null &&
      !usageExtractionHasEvidence(usageBackfill.result.extraction)
    ) {
      rememberBoundedCache(
        this.checkedEmptyAntigravityBackfill,
        source.sourcePath,
        agFingerprint,
      );
    }

    const pendingSubagents =
      source.tool === "claude-code" && adapter.parseSubagentUsage
        ? selectPendingSubagents(
            source,
            usageReset ? undefined : session,
            preloaded,
            this.checkedSubagentFiles,
          )
        : [];
    let subagentEvents: TokenUsageEvent[] = [];
    let hasNewSubagentEvents = false;
    if (pendingSubagents.length > 0 && adapter.parseSubagentUsage) {
      const subResult = await adapter.parseSubagentUsage(
        source,
        pendingSubagents,
        options,
      );
      if (subResult.ok) {
        metrics.usageBackfillBytes += subResult.bytesRead;
        for (const sub of pendingSubagents) {
          rememberBoundedCache(
            this.checkedSubagentFiles,
            sub.sourcePath,
            sourceFingerprint(sub.sourceSizeBytes, sub.mtimeMs),
          );
        }
        subagentEvents = subResult.extraction.usageEvents;
        const byAgent = usageReset
          ? undefined
          : preloaded.subagentStateBySessionId.get(session.id);
        hasNewSubagentEvents = subagentEvents.some((event) => {
          const agentId = extractSubagentAgentId(event.providerMessageId);
          const stored = agentId ? byAgent?.get(agentId) : undefined;
          if (!stored || !stored.eventTotals.has(event.providerMessageId)) {
            return true;
          }
          return (
            stored.eventTotals.get(event.providerMessageId) !==
            event.totalTokens
          );
        });
      }
    }

    const existing = preloaded.ruleSummaryBySessionId.get(session.id);
    const hasTranscriptChanges =
      parsed.bytesParsed > 0 ||
      parsed.nextOffset !== scanOffset ||
      sourceRestarted ||
      existing === undefined;
    const hasUsageChanges =
      usageReset ||
      usageExtractionHasEvidence(parsed.extraction) ||
      usageBackfill.partialBaseline ||
      hasNewSubagentEvents ||
      (usageBackfill.result !== null &&
        usageExtractionHasEvidence(usageBackfill.result.extraction));
    if (!hasTranscriptChanges && !hasUsageChanges) {
      return;
    }

    let merged: { summary: StoredRuleSummary; touchedFiles: string[] } | null =
      null;
    let startedAt = session.started_at;
    let endedAt = session.ended_at;
    let gitBranch = session.git_branch;
    if (hasTranscriptChanges) {
      let git = gitCache.get(source.projectPath);
      if (git === undefined && !gitCache.has(source.projectPath)) {
        git = await this.gitAdapter.inspect(source.projectPath);
        gitCache.set(source.projectPath, git);
      }

      merged = mergeExtraction(
        sourceRestarted ? undefined : existing,
        parsed.extraction,
        git ?? null,
      );
      startedAt = sourceRestarted
        ? parsed.extraction.startedAt
        : earliest(session.started_at, parsed.extraction.startedAt);
      endedAt = sourceRestarted
        ? parsed.extraction.endedAt
        : latest(session.ended_at, parsed.extraction.endedAt);
      gitBranch = sourceRestarted
        ? (parsed.extraction.gitBranch ?? git?.branch ?? null)
        : (parsed.extraction.gitBranch ??
          session.git_branch ??
          git?.branch ??
          null);
    }

    const persist = this.db.transaction(() => {
      if (usageReset) {
        this.clearSessionUsage(stmts, session.id);
      }
      if (hasTranscriptChanges && merged !== null) {
        stmts.updateSession.run(
          parsed.nextOffset,
          startedAt,
          endedAt,
          gitBranch,
          session.id,
        );

        if (sourceRestarted) {
          stmts.recomputeProjectLastActivity.run(projectId, projectId);
          stmts.deleteNonRuleSummaries.run(session.id);
        } else {
          stmts.advanceProjectLastActivity.run(
            endedAt,
            endedAt,
            endedAt,
            projectId,
          );
        }

        this.upsertRuleSummary(
          stmts,
          existing?.id ?? null,
          session.id,
          projectId,
          endedAt,
          merged,
        );
      }
      this.persistSessionUsage(stmts, {
        sessionId: session.id,
        provider: source.tool,
        previous: retainedUsage,
        incremental: parsed.extraction,
        backfill: usageBackfill,
        subagentEvents: hasNewSubagentEvents ? subagentEvents : [],
        scanOffset: sourceRestarted ? 0 : scanOffset,
        nextOffset: parsed.nextOffset,
        sourceSize: source.sourceSizeBytes,
      });
    });
    persist();

    if (parsed.bytesParsed > 0) {
      this.logger.info(
        {
          event: "session_scanned",
          sourcePath: source.sourcePath,
          tool: source.tool,
          parsedBytes: parsed.bytesParsed,
          scanOffset: parsed.nextOffset,
        },
        "Session increment parsed",
      );
    }
  }

  private getStatements(): ScannerStatements {
    if (this.statements) return this.statements;
    this.statements = {
      preloadProjects: this.db.prepare("SELECT id, path FROM projects"),
      preloadSessions: this.db.prepare(
        `SELECT
           sessions.id,
           sessions.project_id,
           sessions.tool,
           sessions.source_path,
           sessions.scan_offset,
           sessions.started_at,
           sessions.ended_at,
           sessions.git_branch,
           projects.path AS project_path
         FROM sessions
         JOIN projects ON projects.id = sessions.project_id`,
      ),
      preloadUsage: this.db.prepare(
        `SELECT session_id, provider, model, input_tokens, base_input_tokens,
                cache_read_input_tokens, cache_creation_input_tokens,
                output_tokens, reasoning_output_tokens, provider_total_tokens,
                total_tokens, observed_at, coverage,
                covered_from_offset, covered_to_offset
         FROM session_usage`,
      ),
      preloadRuleSummaries: this.db.prepare(
        `SELECT id, session_id, state_summary, key_files
         FROM summaries
         WHERE model = 'rules-extraction'
         ORDER BY id ASC`,
      ),
      preloadSubagentEvents: this.db.prepare(
        `SELECT session_id, provider_message_id, total_tokens, observed_at
         FROM session_usage_events
         WHERE provider_message_id LIKE 'subagent:%'`,
      ),
      countProjects: this.db.prepare("SELECT COUNT(*) AS count FROM projects"),
      insertProject: this.db.prepare(
        `INSERT INTO projects (path, name, client)
         VALUES (?, ?, NULL)
         ON CONFLICT(path) DO NOTHING`,
      ),
      selectProjectId: this.db.prepare(
        "SELECT id FROM projects WHERE path = ?",
      ),
      upsertSession: this.db.prepare(
        `INSERT INTO sessions (project_id, tool, source_path, scan_offset)
         VALUES (?, ?, ?, 0)
         ON CONFLICT(source_path) DO UPDATE SET
           project_id = excluded.project_id,
           tool = excluded.tool`,
      ),
      selectSession: this.db.prepare(
        `SELECT id, project_id, tool, source_path, scan_offset,
                started_at, ended_at, git_branch
         FROM sessions WHERE source_path = ?`,
      ),
      updateSession: this.db.prepare(
        `UPDATE sessions
           SET scan_offset = ?, started_at = ?, ended_at = ?, git_branch = ?
         WHERE id = ?`,
      ),
      recomputeProjectLastActivity: this.db.prepare(
        `UPDATE projects
           SET last_activity_at = (
             SELECT MAX(ended_at)
             FROM sessions
             WHERE project_id = ?
           )
         WHERE id = ?`,
      ),
      deleteNonRuleSummaries: this.db.prepare(
        `DELETE FROM summaries
         WHERE session_id = ? AND model <> 'rules-extraction'`,
      ),
      advanceProjectLastActivity: this.db.prepare(
        `UPDATE projects
           SET last_activity_at =
             CASE
               WHEN ? IS NULL THEN last_activity_at
               WHEN last_activity_at IS NULL OR ? > last_activity_at THEN ?
               ELSE last_activity_at
             END
         WHERE id = ?`,
      ),
      clearUsageEvents: this.db.prepare(
        "DELETE FROM session_usage_events WHERE session_id = ?",
      ),
      clearSessionUsage: this.db.prepare(
        "DELETE FROM session_usage WHERE session_id = ?",
      ),
      upsertUsageEvent: this.db.prepare(
        `INSERT INTO session_usage_events (
           session_id, provider_message_id, model,
           input_tokens, base_input_tokens,
           cache_read_input_tokens, cache_creation_input_tokens,
           output_tokens, reasoning_output_tokens,
           provider_total_tokens, total_tokens, observed_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id, provider_message_id) DO UPDATE SET
           model = COALESCE(excluded.model, session_usage_events.model),
           input_tokens = COALESCE(excluded.input_tokens, session_usage_events.input_tokens),
           base_input_tokens = COALESCE(excluded.base_input_tokens, session_usage_events.base_input_tokens),
           cache_read_input_tokens = COALESCE(excluded.cache_read_input_tokens, session_usage_events.cache_read_input_tokens),
           cache_creation_input_tokens = COALESCE(excluded.cache_creation_input_tokens, session_usage_events.cache_creation_input_tokens),
           output_tokens = COALESCE(excluded.output_tokens, session_usage_events.output_tokens),
           reasoning_output_tokens = COALESCE(excluded.reasoning_output_tokens, session_usage_events.reasoning_output_tokens),
           provider_total_tokens = COALESCE(excluded.provider_total_tokens, session_usage_events.provider_total_tokens),
           total_tokens = COALESCE(excluded.total_tokens, session_usage_events.total_tokens),
           observed_at = COALESCE(excluded.observed_at, session_usage_events.observed_at)`,
      ),
      aggregateClaudeUsage: this.db.prepare(
        `SELECT
           COUNT(*) AS event_count,
           CASE WHEN COUNT(*) = COUNT(input_tokens) THEN SUM(input_tokens) END AS input_tokens,
           CASE WHEN COUNT(*) = COUNT(base_input_tokens) THEN SUM(base_input_tokens) END AS base_input_tokens,
           CASE WHEN COUNT(*) = COUNT(cache_read_input_tokens) THEN SUM(cache_read_input_tokens) END AS cache_read_input_tokens,
           CASE WHEN COUNT(*) = COUNT(cache_creation_input_tokens) THEN SUM(cache_creation_input_tokens) END AS cache_creation_input_tokens,
           CASE WHEN COUNT(*) = COUNT(output_tokens) THEN SUM(output_tokens) END AS output_tokens,
           CASE WHEN COUNT(*) = COUNT(reasoning_output_tokens) THEN SUM(reasoning_output_tokens) END AS reasoning_output_tokens,
           CASE WHEN COUNT(*) = COUNT(provider_total_tokens) THEN SUM(provider_total_tokens) END AS provider_total_tokens,
           CASE WHEN COUNT(*) = COUNT(total_tokens) THEN SUM(total_tokens) END AS total_tokens,
           MAX(observed_at) AS observed_at
         FROM session_usage_events
         WHERE session_id = ?`,
      ),
      upsertSessionUsage: this.db.prepare(
        `INSERT INTO session_usage (
           session_id, provider, model,
           input_tokens, base_input_tokens,
           cache_read_input_tokens, cache_creation_input_tokens,
           output_tokens, reasoning_output_tokens,
           provider_total_tokens, total_tokens, observed_at,
           coverage, covered_from_offset, covered_to_offset
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           provider = excluded.provider,
           model = excluded.model,
           input_tokens = excluded.input_tokens,
           base_input_tokens = excluded.base_input_tokens,
           cache_read_input_tokens = excluded.cache_read_input_tokens,
           cache_creation_input_tokens = excluded.cache_creation_input_tokens,
           output_tokens = excluded.output_tokens,
           reasoning_output_tokens = excluded.reasoning_output_tokens,
           provider_total_tokens = excluded.provider_total_tokens,
           total_tokens = excluded.total_tokens,
           observed_at = excluded.observed_at,
           coverage = excluded.coverage,
           covered_from_offset = excluded.covered_from_offset,
           covered_to_offset = excluded.covered_to_offset`,
      ),
      insertRuleSummary: this.db.prepare(
        `INSERT INTO summaries (
           generated_at, model, state_summary,
           open_items, next_steps, decisions, key_files,
           blocked, blocked_reason, acknowledged,
           session_id, project_id
         ) VALUES (?, 'rules-extraction', ?, ?, ?, ?, ?, 0, NULL, 0, ?, ?)`,
      ),
      updateRuleSummary: this.db.prepare(
        `UPDATE summaries SET
           generated_at = ?,
           state_summary = ?,
           open_items = ?,
           next_steps = ?,
           decisions = ?,
           key_files = ?,
           session_id = ?,
           project_id = ?
         WHERE id = ?`,
      ),
    };
    return this.statements;
  }

  private upsertProject(
    stmts: ScannerStatements,
    projectPath: string,
  ): ProjectRow {
    const name = path.basename(projectPath) || projectPath;
    stmts.insertProject.run(projectPath, name);
    return stmts.selectProjectId.get(projectPath) as ProjectRow;
  }

  private upsertSession(
    stmts: ScannerStatements,
    source: SessionSource,
    projectId: number,
  ): SessionRow {
    stmts.upsertSession.run(projectId, source.tool, source.sourcePath);
    return stmts.selectSession.get(source.sourcePath) as SessionRow;
  }

  private async prepareUsageBackfill(
    adapter: SessionAdapter,
    source: DiscoveredSessionSource,
    scanOffset: number,
    budget: UsageBackfillBudget,
    metrics: ScannerMetrics,
    options: ScanOptions,
  ): Promise<PreparedUsageBackfill> {
    if (source.tool === "claude-code") {
      if (source.sourceSizeBytes > CLAUDE_USAGE_BACKFILL_FILE_LIMIT) {
        metrics.usageBackfillDeferred += 1;
        return { result: null, partialBaseline: true };
      }
    }
    if (!adapter.backfillUsage) {
      metrics.usageBackfillDeferred += 1;
      return { result: null, partialBaseline: true };
    }

    const estimatedBytes =
      source.tool === "codex"
        ? Math.min(
            source.sourceSizeBytes,
            CODEX_USAGE_BACKFILL_TAIL_LIMIT,
          )
        : source.tool === "antigravity"
          ? Math.min(
              source.sourceSizeBytes,
              ANTIGRAVITY_USAGE_BACKFILL_ESTIMATE,
            )
          : source.sourceSizeBytes;
    if (estimatedBytes > budget.remainingBytes) {
      metrics.usageBackfillDeferred += 1;
      return { result: null, partialBaseline: false };
    }

    budget.remainingBytes -= estimatedBytes;
    metrics.usageBackfillFiles += 1;
    const result = await adapter.backfillUsage(source, options);
    const actualBytes = Math.min(result.bytesRead, estimatedBytes);
    metrics.usageBackfillBytes += actualBytes;
    budget.remainingBytes += estimatedBytes - actualBytes;
    if (!result.ok) {
      this.logger.warn(
        {
          event: "usage_backfill_failed",
          tool: source.tool,
          sourcePath: source.sourcePath,
          scanOffset,
          reason: result.error,
        },
        "Usage-only backfill failed; retaining partial coverage",
      );
      return { result: null, partialBaseline: true };
    }
    return { result, partialBaseline: false };
  }

  private clearSessionUsage(stmts: ScannerStatements, sessionId: number): void {
    stmts.clearUsageEvents.run(sessionId);
    stmts.clearSessionUsage.run(sessionId);
  }

  private persistSessionUsage(
    stmts: ScannerStatements,
    input: {
      sessionId: number;
      provider: ToolName;
      previous: SessionUsageRow | undefined;
      incremental: UsageExtraction;
      backfill: PreparedUsageBackfill;
      subagentEvents: readonly TokenUsageEvent[];
      scanOffset: number;
      nextOffset: number;
      sourceSize: number;
    },
  ): void {
    const backfillExtraction = input.backfill.result?.extraction;
    const hasEvidence =
      input.previous !== undefined ||
      usageExtractionHasEvidence(input.incremental) ||
      input.subagentEvents.length > 0 ||
      (backfillExtraction !== undefined &&
        usageExtractionHasEvidence(backfillExtraction)) ||
      input.backfill.partialBaseline;
    if (!hasEvidence) return;

    const isEventProvider =
      input.provider === "claude-code" || input.provider === "antigravity";
    if (isEventProvider) {
      for (const event of backfillExtraction?.usageEvents ?? []) {
        this.upsertUsageEvent(stmts, input.sessionId, event);
      }
      for (const event of input.incremental.usageEvents) {
        this.upsertUsageEvent(stmts, input.sessionId, event);
      }
      for (const event of input.subagentEvents) {
        this.upsertUsageEvent(stmts, input.sessionId, event);
      }
    }

    const complete =
      input.previous?.coverage === "complete" ||
      (input.provider === "antigravity"
        ? input.scanOffset === 0 ||
          input.backfill.result?.coveredFromOffset === 0
        : (input.scanOffset === 0 && input.nextOffset >= input.sourceSize) ||
          (input.provider === "claude-code"
            ? input.backfill.result?.coveredFromOffset === 0 &&
              input.backfill.result.coveredToOffset >= input.sourceSize
            : backfillExtraction?.cumulativeUsage !== null &&
              backfillExtraction?.cumulativeUsage !== undefined) ||
          (input.provider === "codex" &&
            input.incremental.cumulativeUsage !== null));
    const coverage = complete ? "complete" : "partial";
    const coveredFromOffset = complete
      ? 0
      : Math.min(
          input.previous?.covered_from_offset ?? Number.MAX_SAFE_INTEGER,
          input.backfill.result?.coveredFromOffset ??
            Number.MAX_SAFE_INTEGER,
          input.backfill.partialBaseline ||
            usageExtractionHasEvidence(input.incremental) ||
            input.subagentEvents.length > 0
            ? input.scanOffset
            : Number.MAX_SAFE_INTEGER,
        );
    const resolvedCoveredFrom =
      coveredFromOffset === Number.MAX_SAFE_INTEGER
        ? input.scanOffset
        : coveredFromOffset;
    const coveredToOffset = Math.max(
      resolvedCoveredFrom,
      input.previous?.covered_to_offset ?? 0,
      input.backfill.result?.coveredToOffset ?? 0,
      input.nextOffset,
    );
    const model =
      input.incremental.model ??
      backfillExtraction?.model ??
      input.previous?.model ??
      null;
    const usage = isEventProvider
      ? this.aggregateClaudeUsage(stmts, input.sessionId)
      : selectCodexUsage(
          input.previous,
          backfillExtraction?.cumulativeUsage ?? null,
          input.incremental.cumulativeUsage,
        );

    stmts.upsertSessionUsage.run(
      input.sessionId,
      input.provider,
      model,
      ...usageValues(usage),
      coverage,
      resolvedCoveredFrom,
      coveredToOffset,
    );
  }

  private upsertUsageEvent(
    stmts: ScannerStatements,
    sessionId: number,
    event: TokenUsageEvent,
  ): void {
    stmts.upsertUsageEvent.run(
      sessionId,
      event.providerMessageId,
      event.model,
      ...usageValues(event),
    );
  }

  private aggregateClaudeUsage(
    stmts: ScannerStatements,
    sessionId: number,
  ): TokenUsage {
    const row = stmts.aggregateClaudeUsage.get(sessionId) as {
      event_count: number;
      input_tokens: number | null;
      base_input_tokens: number | null;
      cache_read_input_tokens: number | null;
      cache_creation_input_tokens: number | null;
      output_tokens: number | null;
      reasoning_output_tokens: number | null;
      provider_total_tokens: number | null;
      total_tokens: number | null;
      observed_at: string | null;
    };
    if (row.event_count === 0) return emptyTokenUsage();
    return tokenUsageFromRow(row);
  }

  private upsertRuleSummary(
    stmts: ScannerStatements,
    summaryId: number | null,
    sessionId: number,
    projectId: number,
    generatedAt: string | null,
    merged: { summary: StoredRuleSummary; touchedFiles: string[] },
  ): void {
    const values = [
      generatedAt ?? new Date().toISOString(),
      JSON.stringify(merged.summary),
      "[]",
      "[]",
      "[]",
      JSON.stringify(merged.touchedFiles),
      sessionId,
      projectId,
    ];

    if (summaryId === null) {
      stmts.insertRuleSummary.run(...values);
      return;
    }

    stmts.updateRuleSummary.run(...values, summaryId);
  }
}

function isUnchangedCompleteSession(
  source: DiscoveredSessionSource,
  existingSession: PreloadedSessionRow | undefined,
  existingUsage: SessionUsageRow | undefined,
  existingSummary: SummaryRow | undefined,
): boolean {
  if (source.tool === "antigravity") return false;
  if (!existingSession || !existingSummary) return false;
  if (
    existingSession.project_path !== source.projectPath ||
    existingSession.tool !== source.tool
  ) {
    return false;
  }
  const scanOffset = existingSession.scan_offset ?? 0;
  if (scanOffset <= 0 || scanOffset !== source.sourceSizeBytes) {
    return false;
  }
  return (
    existingUsage !== undefined &&
    existingUsage.provider === source.tool &&
    existingUsage.coverage === "complete"
  );
}

function boundedTargetSourcePaths(
  sourcePaths: readonly string[] | undefined,
): Set<string> {
  if (!sourcePaths) return new Set();
  if (sourcePaths.length > MAX_TARGET_SOURCE_PATHS) {
    throw new Error(
      `A scan accepts at most ${MAX_TARGET_SOURCE_PATHS} exact target sources`,
    );
  }
  return new Set(sourcePaths);
}

function usageExtractionHasEvidence(
  extraction: UsageExtraction,
): boolean {
  return (
    extraction.model !== null ||
    extraction.cumulativeUsage !== null ||
    extraction.usageEvents.length > 0
  );
}

function boundedBackfillBudget(requested: number | undefined): number {
  return requested !== undefined &&
    Number.isSafeInteger(requested) &&
    requested >= 0
    ? Math.min(requested, USAGE_BACKFILL_SCAN_BUDGET)
    : USAGE_BACKFILL_SCAN_BUDGET;
}

function selectCodexUsage(
  previous: SessionUsageRow | undefined,
  backfill: TokenUsage | null,
  incremental: TokenUsage | null,
): TokenUsage {
  let selected =
    previous?.provider === "codex"
      ? tokenUsageFromRow(previous)
      : null;
  if (backfill !== null) {
    selected = preferCumulativeUsage(selected, backfill);
  }
  if (incremental !== null) {
    selected = preferCumulativeUsage(selected, incremental);
  }
  return selected ?? emptyTokenUsage();
}

function tokenUsageFromRow(row: {
  input_tokens: number | null;
  base_input_tokens: number | null;
  cache_read_input_tokens: number | null;
  cache_creation_input_tokens: number | null;
  output_tokens: number | null;
  reasoning_output_tokens: number | null;
  provider_total_tokens: number | null;
  total_tokens: number | null;
  observed_at: string | null;
}): TokenUsage {
  return {
    inputTokens: safeStoredToken(row.input_tokens),
    baseInputTokens: safeStoredToken(row.base_input_tokens),
    cacheReadInputTokens: safeStoredToken(row.cache_read_input_tokens),
    cacheCreationInputTokens: safeStoredToken(
      row.cache_creation_input_tokens,
    ),
    outputTokens: safeStoredToken(row.output_tokens),
    reasoningOutputTokens: safeStoredToken(row.reasoning_output_tokens),
    providerTotalTokens: safeStoredToken(row.provider_total_tokens),
    totalTokens: safeStoredToken(row.total_tokens),
    observedAt: row.observed_at,
  };
}

function emptyTokenUsage(): TokenUsage {
  return {
    inputTokens: null,
    baseInputTokens: null,
    cacheReadInputTokens: null,
    cacheCreationInputTokens: null,
    outputTokens: null,
    reasoningOutputTokens: null,
    providerTotalTokens: null,
    totalTokens: null,
    observedAt: null,
  };
}

function safeStoredToken(value: number | null): number | null {
  return value !== null &&
    Number.isSafeInteger(value) &&
    value >= 0
    ? value
    : null;
}

function usageValues(usage: TokenUsage): Array<number | string | null> {
  return [
    usage.inputTokens,
    usage.baseInputTokens,
    usage.cacheReadInputTokens,
    usage.cacheCreationInputTokens,
    usage.outputTokens,
    usage.reasoningOutputTokens,
    usage.providerTotalTokens,
    usage.totalTokens,
    usage.observedAt,
  ];
}

function isMoreRecentSource(
  candidate: DiscoveredSessionSource,
  current: DiscoveredSessionSource,
): boolean {
  if (candidate.mtimeMs !== current.mtimeMs) {
    return candidate.mtimeMs > current.mtimeMs;
  }
  return candidate.sourcePath.localeCompare(current.sourcePath) > 0;
}

function mergeExtraction(
  existing: SummaryRow | undefined,
  incremental: RuleExtraction,
  git: GitSnapshot | null,
): { summary: StoredRuleSummary; touchedFiles: string[] } {
  const previous = decodeStoredSummary(existing?.state_summary);
  const previousFiles = decodeStringArray(existing?.key_files);
  const messages = [
    ...(previous?.messages ?? []),
    ...incremental.messages,
  ]
    .filter(isConversationMessage)
    .slice(-MESSAGE_LIMIT);
  const touchedFiles = [
    ...new Set([...previousFiles, ...incremental.touchedFiles]),
  ].sort();

  return {
    summary: {
      version: 1,
      digest: buildDigest(messages),
      messages,
      git,
    },
    touchedFiles,
  };
}

export function buildDigest(messages: ExtractedMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== "assistant") continue;
    const outcome = stripMemoryCitationTransport(message.text);
    if (outcome) return outcome;
  }

  return "No assistant outcome was captured for this session.";
}

function stripMemoryCitationTransport(value: string): string {
  return value
    .replace(
      /<oai-mem-citation(?:\s[^>]*)?>[\s\S]*?<\/oai-mem-citation\s*>/gi,
      "",
    )
    .replace(/<oai-mem-citation(?:\s[^>]*)?>[\s\S]*$/gi, "")
    .trim();
}

function isConversationMessage(value: unknown): value is ExtractedMessage {
  if (typeof value !== "object" || value === null) return false;
  if (!("role" in value) || !("text" in value) || !("timestamp" in value)) {
    return false;
  }
  return (
    (value.role === "user" || value.role === "assistant") &&
    typeof value.text === "string" &&
    (value.timestamp === null || typeof value.timestamp === "string")
  );
}

function decodeStoredSummary(
  value: string | null | undefined,
): StoredRuleSummary | null {
  if (!value) return null;
  try {
    const decoded: unknown = JSON.parse(value);
    if (
      typeof decoded === "object" &&
      decoded !== null &&
      "version" in decoded &&
      decoded.version === 1 &&
      "messages" in decoded &&
      Array.isArray(decoded.messages)
    ) {
      return decoded as StoredRuleSummary;
    }
  } catch {
    return null;
  }
  return null;
}

function decodeStringArray(value: string | null | undefined): string[] {
  if (!value) return [];
  try {
    const decoded: unknown = JSON.parse(value);
    return Array.isArray(decoded)
      ? decoded.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

function earliest(
  left: string | null,
  right: string | null,
): string | null {
  if (!left) return right;
  if (!right) return left;
  return left < right ? left : right;
}

function latest(left: string | null, right: string | null): string | null {
  if (!left) return right;
  if (!right) return left;
  return left > right ? left : right;
}

function sourceFingerprint(sizeBytes: number, mtimeMs: number): string {
  return `${sizeBytes}:${Math.trunc(mtimeMs)}`;
}

function rememberBoundedCache(
  cache: Map<string, string>,
  key: string,
  value: string,
): void {
  if (!cache.has(key) && cache.size >= MAX_CHECKED_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

function extractSubagentAgentId(providerMessageId: string): string | null {
  if (!providerMessageId.startsWith("subagent:")) return null;
  const rest = providerMessageId.slice("subagent:".length);
  const separator = rest.indexOf(":");
  if (separator <= 0) return null;
  return rest.slice(0, separator);
}

function selectPendingSubagents(
  source: DiscoveredSessionSource,
  existingSession: PreloadedSessionRow | undefined,
  preloaded: PreloadedState,
  checkedSubagentFiles: ReadonlyMap<string, string>,
): SubagentUsageSource[] {
  const files = source.subagentUsageFiles;
  if (!files || files.length === 0) return [];
  const byAgent = existingSession
    ? preloaded.subagentStateBySessionId.get(existingSession.id)
    : undefined;
  const pending: SubagentUsageSource[] = [];
  for (const sub of files) {
    if (sub.sourceSizeBytes <= 0) continue;
    if (
      checkedSubagentFiles.get(sub.sourcePath) ===
      sourceFingerprint(sub.sourceSizeBytes, sub.mtimeMs)
    ) {
      continue;
    }
    const existingAgent = byAgent?.get(sub.agentId);
    if (
      !existingAgent ||
      sub.mtimeMs > existingAgent.maxObservedAtMs + SUBAGENT_MTIME_GRACE_MS
    ) {
      pending.push(sub);
    }
  }
  return pending;
}

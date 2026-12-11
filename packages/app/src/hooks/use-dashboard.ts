import { useCallback, useEffect, useRef, useState } from "react";
import { reportRuntimeError } from "../data/runtime-diagnostics";
import i18n from "../i18n";
import { prependTurnPage, replaceWithFirstInput, TurnLogPageError } from "../lib/turn-log-pages";
import { withTimeout } from "../lib/timeout";
import type {
  DashboardRepository,
  DashboardSnapshot,
  IndexRevision,
  LiveStatus,
  Project,
  ProjectDetail,
  ProjectPatch,
  Session,
  SessionTurnLogState,
  SessionUsage,
  Summary,
} from "../types";

const POLL_INTERVAL_MS = 5_000;
export const INDEX_QUERY_TIMEOUT_MS = 5_000;
const TURN_LOG_TIMEOUT_MS = 30_000;
const TURN_LOG_CACHE_LIMIT = 5;
const IDLE_TURN_LOG: SessionTurnLogState = {
  status: "idle",
  page: null,
  error: null,
};

interface RefreshRequest {
  force: boolean;
  feedback: boolean;
  reloadConversation?: boolean;
}

interface RefreshOutcome {
  success: boolean;
  followUp: boolean;
}

export function useDashboard(repository: DashboardRepository | null) {
  const [snapshot, setSnapshot] = useState<DashboardSnapshot | null>(null);
  const [detail, setDetail] = useState<ProjectDetail | null>(null);
  const [selectedProjectId, setSelectedProjectId] = useState<number | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [revalidating, setRevalidating] = useState(false);
  const turnLogsRef = useRef<ReadonlyMap<number, SessionTurnLogState>>(
    new Map(),
  );
  const [turnLogs, setTurnLogs] = useState(turnLogsRef.current);
  const selectedRef = useRef<number | null>(null);
  const snapshotRef = useRef<DashboardSnapshot | null>(null);
  const selectionGenerationRef = useRef(0);
  const lastAcceptedRevisionRef = useRef<IndexRevision | null>(null);
  const refreshPromiseRef = useRef<Promise<boolean> | null>(null);
  const queuedRefreshRef = useRef<RefreshRequest | null>(null);
  const turnLogRequestsRef = useRef(new Map<number, Promise<void>>());
  const earlierRequestsRef = useRef(new Map<number, Promise<void>>());
  const turnLogFreshnessRef = useRef(new Map<number, string | null>());
  const detailRef = useRef<ProjectDetail | null>(null);
  const activeRef = useRef(false);
  const lifecycleRef = useRef(0);
  const repositoryRef = useRef(repository);
  repositoryRef.current = repository;
  const acknowledgeRequestsRef = useRef(new Set<number>());
  snapshotRef.current = snapshot;

  const commitTurnLog = useCallback(
    (sessionId: number, state: SessionTurnLogState) => {
      const next = new Map(turnLogsRef.current);
      next.delete(sessionId);
      next.set(sessionId, state);
      while (next.size > TURN_LOG_CACHE_LIMIT) {
        const oldest = next.keys().next().value;
        if (oldest === undefined) break;
        next.delete(oldest);
        turnLogRequestsRef.current.delete(oldest);
        earlierRequestsRef.current.delete(oldest);
        turnLogFreshnessRef.current.delete(oldest);
      }
      turnLogsRef.current = next;
      setTurnLogs(next);
    },
    [],
  );

  const touchTurnLogLru = useCallback((sessionId: number) => {
    const current = turnLogsRef.current;
    if (!current.has(sessionId)) return;
    let lastKey: number | undefined;
    for (const key of current.keys()) lastKey = key;
    if (lastKey === sessionId) return;
    const state = current.get(sessionId)!;
    const next = new Map(current);
    next.delete(sessionId);
    next.set(sessionId, state);
    turnLogsRef.current = next;
  }, []);

  const dismissError = useCallback(() => setError(null), []);

  const sessionFreshness = useCallback((sessionId: number) => {
    const session = detailRef.current?.sessions.find((candidate) => candidate.id === sessionId)
      ?? snapshotRef.current?.projects.find((project) => project.latestSession?.id === sessionId)?.latestSession;
    return session ? sourceFreshness(session) : null;
  }, []);

  const loadEarlierTurnLog = useCallback((sessionId: number, first = false): Promise<void> => {
    if (!repository || !activeRef.current || repositoryRef.current !== repository) return Promise.resolve();
    const existing = earlierRequestsRef.current.get(sessionId);
    if (existing) return existing;
    const cached = turnLogsRef.current.get(sessionId);
    const page = cached?.page;
    const cursor = first ? page?.firstCursor : page?.nextCursor;
    if (!cached || !page || !cursor || !page.sourceRevision || cached.stale || cached.refreshing || turnLogRequestsRef.current.has(sessionId)) return Promise.resolve();
    const lifecycle = lifecycleRef.current;
    const selection = selectionGenerationRef.current;
    const freshness = sessionFreshness(sessionId);
    const valid = () => activeRef.current && lifecycleRef.current === lifecycle && repositoryRef.current === repository;
    const sameSource = () => freshness === null || sessionFreshness(sessionId) === null || sessionFreshness(sessionId) === freshness;
    let pending!: Promise<void>;
    const owns = () => valid() && earlierRequestsRef.current.get(sessionId) === pending && turnLogsRef.current.get(sessionId)?.page === page;
    commitTurnLog(sessionId, { ...cached, earlierLoading: true, earlierError: null, earlierAdded: undefined });
    pending = (async () => {
      try {
        const older = await readWithTimeout(() => repository.loadSessionTurnLog(sessionId, 20, cursor), 5_000, "errors.turnLogTimeout");
        if (!owns() || selectionGenerationRef.current !== selection) return;
        if (!sameSource() && !page.inputsOnly) throw new TurnLogPageError("stale");
        const result = first ? replaceWithFirstInput(page, older) : prependTurnPage(page, cached.loadedPages ?? [page], older);
        commitTurnLog(sessionId, { ...cached, page: result.page, loadedPages: result.pages, earlierLoading: false, earlierError: null, earlierAdded: result.added });
      } catch (caught) {
        reportRuntimeError(caught);
        if (owns() && selectionGenerationRef.current === selection) {
          const kind = !sameSource() && !page.inputsOnly ? "stale" : caught instanceof TurnLogPageError ? caught.kind : "read";
          commitTurnLog(sessionId, { ...cached, earlierLoading: false, earlierAdded: undefined, stale: kind === "stale", earlierError: i18n.t(kind === "stale" ? "errors.earlierStale" : kind === "budget" ? "errors.earlierBudget" : "errors.earlierFailed") });
        }
      } finally {
        if (valid() && earlierRequestsRef.current.get(sessionId) === pending) {
          earlierRequestsRef.current.delete(sessionId);
          const current = turnLogsRef.current.get(sessionId);
          if (current?.earlierLoading && current.page === page) commitTurnLog(sessionId, { ...current, earlierLoading: false });
        }
      }
    })();
    earlierRequestsRef.current.set(sessionId, pending);
    return pending;
  }, [commitTurnLog, repository, sessionFreshness]);

  const loadTurnLog = useCallback(
    function readTurnLog(sessionId: number, options: { force?: boolean; earlier?: boolean; first?: boolean } = {}, followUpsRemaining = 1): Promise<void> {
      if (options.first) return loadEarlierTurnLog(sessionId, true);
      if (options.earlier) return loadEarlierTurnLog(sessionId);
      if (!repository || !activeRef.current || repositoryRef.current !== repository) return Promise.resolve();
      const lifecycle = lifecycleRef.current;
      const valid = () => activeRef.current && lifecycleRef.current === lifecycle && repositoryRef.current === repository;
      const cached = turnLogsRef.current.get(sessionId);
      const freshness = sessionFreshness(sessionId);
      const previousFreshness = turnLogFreshnessRef.current.get(sessionId);
      const changed = freshness !== null && previousFreshness != null && freshness !== previousFreshness;
      const existing = turnLogRequestsRef.current.get(sessionId);
      if (existing) {
        if (cached) touchTurnLogLru(sessionId);
        return existing;
      }
      if (!options.force && (cached?.stale || (changed && !cached?.page?.inputsOnly && (cached?.earlierLoading || (cached?.loadedPages?.length ?? 0) > 1)))) {
        earlierRequestsRef.current.delete(sessionId);
        if (cached) commitTurnLog(sessionId, { ...cached, earlierLoading: false, refreshing: false, stale: true, earlierError: i18n.t("errors.earlierStale") });
        return Promise.resolve();
      }
      if (cached?.status === "ready" && !options.force && (!changed || (cached.page?.inputsOnly && ((cached.loadedPages?.length ?? 0) > 1 || cached.page.hasNewer)))) {
        if (freshness !== null) turnLogFreshnessRef.current.set(sessionId, freshness);
        touchTurnLogLru(sessionId);
        return Promise.resolve();
      }
      earlierRequestsRef.current.delete(sessionId);
      turnLogFreshnessRef.current.set(sessionId, freshness);
      commitTurnLog(sessionId, {
        ...cached,
        earlierLoading: false,
        status: cached?.page ? "ready" : "loading",
        refreshing: Boolean(cached?.page),
        page: cached?.page ?? null,
        error: null,
      });
      let pending!: Promise<void>;
      const canCommit = () => valid() && turnLogRequestsRef.current.get(sessionId) === pending;
      const sourceStillCurrent = () => {
        const current = sessionFreshness(sessionId);
        return freshness === null || current === null || current === freshness;
      };
      pending = (async () => {
        try {
          const page = await readWithTimeout(
            () => repository.loadSessionTurnLog(sessionId, 20),
            TURN_LOG_TIMEOUT_MS,
            "errors.turnLogTimeout",
          );
          if (page.sessionId !== sessionId) throw new Error("Turn-log session identity mismatch");
          if (canCommit() && sourceStillCurrent()) {
            commitTurnLog(sessionId, { status: "ready", page, loadedPages: [page], error: null, refreshing: false });
          }
        } catch (caught) {
          reportRuntimeError(caught);
          if (canCommit() && sourceStillCurrent()) {
            commitTurnLog(sessionId, {
              ...cached,
              earlierLoading: false,
              status: cached?.page ? "ready" : "error",
              page: cached?.page ?? null,
              refreshing: false,
              error: i18n.t(cached?.page ? "errors.turnLogRefreshFailed" : "errors.turnLogLoadFailed"),
            });
          }
        } finally {
          if (canCommit()) {
            turnLogRequestsRef.current.delete(sessionId);
            if (!sourceStillCurrent()) {
              // The changed session may no longer be latest, so nobody else
              // necessarily requested it. Settle every owned read ourselves.
              if (followUpsRemaining > 0) {
                await readTurnLog(sessionId, { force: options.force }, followUpsRemaining - 1);
              } else {
                // A continuously changing source must not create an endless
                // automatic reread loop or leave its refresh control disabled.
                const historicalWindow = (cached?.loadedPages?.length ?? 0) > 1;
                commitTurnLog(sessionId, {
                  ...cached,
                  stale: historicalWindow || cached?.stale,
                  earlierError: historicalWindow ? i18n.t("errors.earlierStale") : cached?.earlierError,
                  earlierAdded: undefined,
                  earlierLoading: false,
                  status: cached?.page ? "ready" : "error",
                  page: cached?.page ?? null,
                  refreshing: false,
                  error: i18n.t(cached?.page ? "errors.turnLogRefreshFailed" : "errors.turnLogLoadFailed"),
                });
              }
            }
          }
        }
      })();
      turnLogRequestsRef.current.set(sessionId, pending);
      return pending;
    },
    [commitTurnLog, loadEarlierTurnLog, repository, sessionFreshness, touchTurnLogLru],
  );

  const refreshOnce = useCallback(
    async (force: boolean, reloadConversation = false): Promise<RefreshOutcome> => {
      if (!repository || !activeRef.current || repositoryRef.current !== repository) return { success: false, followUp: false };
      const lifecycle = lifecycleRef.current;
      const valid = () => activeRef.current && lifecycleRef.current === lifecycle && repositoryRef.current === repository;

      let before: IndexRevision | null = null;
      try {
        before = await readWithTimeout(
          () => repository.loadIndexRevision(),
          INDEX_QUERY_TIMEOUT_MS,
          "errors.indexTimeout",
        );
      } catch (caught) {
        reportRuntimeError(caught);
      }
      if (!valid()) return { success: false, followUp: false };
      if (
        !force &&
        before !== null &&
        before === lastAcceptedRevisionRef.current
      ) {
        setError(null);
        return { success: true, followUp: false };
      }

      setRevalidating(true);
      const selected = selectedRef.current;
      const selectionGeneration = selectionGenerationRef.current;
      try {
        const overviewPromise = readWithTimeout(
          () => repository.loadSnapshot(),
          INDEX_QUERY_TIMEOUT_MS,
          "errors.indexTimeout",
        );
        const detailPromise =
          selected === null
            ? null
            : readWithTimeout(
                () => repository.loadProjectDetail(selected),
                INDEX_QUERY_TIMEOUT_MS,
                "errors.detailRefreshTimeout",
              );
        const [overviewResult, detailResult] = await Promise.all([
          settle(overviewPromise),
          detailPromise ? settle(detailPromise) : Promise.resolve(null),
        ]);
        if (!valid()) return { success: false, followUp: false };
        if (!overviewResult.ok) throw overviewResult.error;

        let after: IndexRevision | null = null;
        try {
          after = await readWithTimeout(
            () => repository.loadIndexRevision(),
            INDEX_QUERY_TIMEOUT_MS,
            "errors.indexTimeout",
          );
        } catch (caught) {
          reportRuntimeError(caught);
        }

        if (!valid()) return { success: false, followUp: false };
        const followUp =
          before !== null && after !== null && before !== after;
        if (detailResult && !detailResult.ok) {
          reportRuntimeError(detailResult.error);
          if (
            selectionGenerationRef.current === selectionGeneration &&
            selectedRef.current === selected
          ) {
            const message = safeReadError(detailResult.error, "errors.detailRefreshFailed");
            if (detailRef.current === null) setDetailError(message);
            else setError(message);
            return { success: false, followUp };
          }
        }

        const nextSnapshot = reconcileSnapshot(
          snapshotRef.current,
          overviewResult.value,
        );
        snapshotRef.current = nextSnapshot;
        setSnapshot(nextSnapshot);
        if (
          detailResult?.ok &&
          selectionGenerationRef.current === selectionGeneration &&
          selectedRef.current === selected
        ) {
          detailRef.current = detailResult.value;
          setDetail(detailResult.value);
          setDetailError(null);
          const latestSession = detailResult.value.sessions[0];
          if (latestSession) void loadTurnLog(latestSession.id, { force: reloadConversation });
        }
        if (
          selectionGenerationRef.current === selectionGeneration &&
          selectedRef.current === selected
        ) {
          setError(null);
        }

        const stable = before !== null && after !== null && before === after;
        if (stable) lastAcceptedRevisionRef.current = after;
        return {
          success: true,
          followUp,
        };
      } catch (caught) {
        reportRuntimeError(caught);
        if (
          selectionGenerationRef.current === selectionGeneration &&
          selectedRef.current === selected
        ) {
          if (valid()) setError(safeReadError(caught, "errors.overviewRefreshFailed"));
        }
        return { success: false, followUp: false };
      } finally {
        if (valid()) setRevalidating(false);
      }
    },
    [loadTurnLog, repository],
  );

  const enqueueRefresh = useCallback(
    (request: RefreshRequest): Promise<boolean> => {
      if (!repository || !activeRef.current || repositoryRef.current !== repository) return Promise.resolve(false);
      const lifecycle = lifecycleRef.current;
      const valid = () => activeRef.current && lifecycleRef.current === lifecycle && repositoryRef.current === repository;
      if (request.feedback) setRefreshing(true);
      if (refreshPromiseRef.current) {
        queuedRefreshRef.current = mergeRefreshRequest(
          queuedRefreshRef.current,
          request,
        );
        return refreshPromiseRef.current;
      }

      const pending = (async () => {
        let current: RefreshRequest | null = request;
        let success = false;
        while (current && valid()) {
          queuedRefreshRef.current = null;
          const outcome = await refreshOnce(current.force, current.reloadConversation);
          if (!valid()) return false;
          success = outcome.success;
          if (outcome.followUp) {
            queuedRefreshRef.current = mergeRefreshRequest(
              queuedRefreshRef.current,
              { force: false, feedback: false },
            );
          }
          current = queuedRefreshRef.current;
        }
        return success;
      })();
      refreshPromiseRef.current = pending;
      void pending.finally(() => {
        if (valid() && refreshPromiseRef.current === pending) {
          refreshPromiseRef.current = null;
          setRefreshing(false);
        }
      });
      return pending;
    },
    [refreshOnce, repository],
  );

  const refresh = useCallback(
    () => enqueueRefresh({ force: true, feedback: true, reloadConversation: true }),
    [enqueueRefresh],
  );

  useEffect(() => {
    activeRef.current = true;
    lifecycleRef.current += 1;
    lastAcceptedRevisionRef.current = null;
    refreshPromiseRef.current = null;
    queuedRefreshRef.current = null;
    turnLogRequestsRef.current.clear();
    earlierRequestsRef.current.clear();
    acknowledgeRequestsRef.current.clear();
    turnLogFreshnessRef.current.clear();
    turnLogsRef.current = new Map();
    setTurnLogs(turnLogsRef.current);
    selectedRef.current = null;
    detailRef.current = null;
    snapshotRef.current = null;
    setSelectedProjectId(null);
    setDetail(null);
    setSnapshot(null);
    setError(null);
    setDetailLoading(false);
    setDetailError(null);
    setBusy(null);
    setRefreshing(false);
    setRevalidating(false);
    void enqueueRefresh({ force: true, feedback: false });
    const timer = window.setInterval(() => {
      if (snapshotRef.current) void enqueueRefresh({ force: false, feedback: false });
    }, POLL_INTERVAL_MS);
    return () => {
      activeRef.current = false;
      lifecycleRef.current += 1;
      selectionGenerationRef.current += 1;
      queuedRefreshRef.current = null;
      turnLogRequestsRef.current.clear();
    earlierRequestsRef.current.clear();
      window.clearInterval(timer);
    };
  }, [enqueueRefresh]);

  const selectProject = useCallback(
    async (projectId: number | null): Promise<boolean> => {
      if (!activeRef.current || repositoryRef.current !== repository) return false;
      if (
        projectId !== null &&
        projectId === selectedRef.current &&
        detailRef.current !== null &&
        detailRef.current.project.id === projectId
      ) {
        return true;
      }
      const lifecycle = lifecycleRef.current;
      const valid = () => activeRef.current && lifecycleRef.current === lifecycle && repositoryRef.current === repository;
      const generation = selectionGenerationRef.current + 1;
      selectionGenerationRef.current = generation;
      selectedRef.current = projectId;
      setSelectedProjectId(projectId);
      detailRef.current = null;
      setDetail(null);
      setDetailError(null);
      setError(null);
      if (projectId === null || !repository) {
        if (valid()) setDetailLoading(false);
        return false;
      }
      try {
        setDetailLoading(true);
        const nextDetail = await readWithTimeout(
          () => repository.loadProjectDetail(projectId),
          INDEX_QUERY_TIMEOUT_MS,
          "errors.detailTimeout",
        );
        if (
          !valid() || selectionGenerationRef.current !== generation ||
          selectedRef.current !== projectId
        ) {
          return false;
        }
        detailRef.current = nextDetail;
        setDetail(nextDetail);
        setDetailError(null);
        const latestSession = nextDetail.sessions[0];
        if (latestSession) void loadTurnLog(latestSession.id);
        setError(null);
        return true;
      } catch (caught) {
        reportRuntimeError(caught);
        if (
          selectionGenerationRef.current === generation &&
          selectedRef.current === projectId
        ) {
          if (valid()) setDetailError(safeReadError(caught, "errors.detailLoadFailed"));
        }
        return false;
      } finally {
        if (valid() && selectionGenerationRef.current === generation) {
          setDetailLoading(false);
        }
      }
    },
    [loadTurnLog, repository],
  );

  const updateProject = useCallback(
    async (projectId: number, patch: ProjectPatch): Promise<boolean> => {
      if (!repository || !activeRef.current || repositoryRef.current !== repository) return false;
      const lifecycle = lifecycleRef.current;
      const valid = () => activeRef.current && lifecycleRef.current === lifecycle && repositoryRef.current === repository;
      const busyKey = `project:${projectId}`;
      try {
        setBusy(busyKey);
        await repository.updateProject(projectId, patch);
        return valid() ? await enqueueRefresh({ force: true, feedback: false }) : false;
      } catch (caught) {
        reportRuntimeError(caught);
        if (valid()) setError(i18n.t("errors.projectUpdateFailed"));
        return false;
      } finally {
        if (valid()) setBusy((current) => (current === busyKey ? null : current));
      }
    },
    [enqueueRefresh, repository],
  );

  const acknowledge = useCallback(
    async (summaryId: number): Promise<boolean> => {
      if (!repository || !activeRef.current || repositoryRef.current !== repository || acknowledgeRequestsRef.current.has(summaryId)) {
        return false;
      }
      const lifecycle = lifecycleRef.current;
      const valid = () => activeRef.current && lifecycleRef.current === lifecycle && repositoryRef.current === repository;
      acknowledgeRequestsRef.current.add(summaryId);
      const busyKey = `summary:${summaryId}`;
      try {
        setBusy(busyKey);
        await repository.setAcknowledged(summaryId, true);
        return valid() ? await enqueueRefresh({ force: true, feedback: false }) : false;
      } catch (caught) {
        reportRuntimeError(caught);
        if (valid()) setError(i18n.t("errors.acknowledgeFailed"));
        return false;
      } finally {
        if (valid()) acknowledgeRequestsRef.current.delete(summaryId);
        if (valid()) setBusy((current) => (current === busyKey ? null : current));
      }
    },
    [enqueueRefresh, repository],
  );

  return {
    snapshot,
    detail,
    detailLoading,
    detailError,
    selectedProjectId,
    error,
    busy,
    refreshing,
    revalidating,
    turnLogs,
    refresh,
    dismissError,
    selectProject,
    loadTurnLog,
    updateProject,
    acknowledge,
  };
}

export function idleTurnLogState(): SessionTurnLogState {
  return IDLE_TURN_LOG;
}

function mergeRefreshRequest(
  current: RefreshRequest | null,
  incoming: RefreshRequest,
): RefreshRequest {
  return {
    force: (current?.force ?? false) || incoming.force,
    feedback: (current?.feedback ?? false) || incoming.feedback,
    reloadConversation: (current?.reloadConversation ?? false) || incoming.reloadConversation,
  };
}

async function settle<T>(
  promise: Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  try {
    return { ok: true, value: await promise };
  } catch (error) {
    return { ok: false, error };
  }
}

// Source-backed metadata only: name/client/pin/acknowledgment and generated
// summary text do not invalidate transcripts. This is not a native file token.
function sourceFreshness(session: Session): string {
  return JSON.stringify([session.tool, session.startedAt, session.endedAt, session.usage?.coveredToOffset ?? null]);
}

type ReadTimeoutKey = "errors.turnLogTimeout" | "errors.indexTimeout" | "errors.detailRefreshTimeout" | "errors.detailTimeout";

class DashboardReadTimeout extends Error {
  constructor(readonly messageKey: ReadTimeoutKey) { super(i18n.t(messageKey)); }
}

async function readWithTimeout<T>(read: () => Promise<T>, timeoutMs: number, timeoutKey: ReadTimeoutKey): Promise<T> {
  const promise = read();
  // Source failures are settled values; only our own timer can reject this race.
  // No native error message is interpreted as a known timeout.
  let result;
  try {
    result = await withTimeout(settle(promise), timeoutMs, i18n.t(timeoutKey));
  } catch {
    throw new DashboardReadTimeout(timeoutKey);
  }
  if (!result.ok) throw result.error;
  return result.value;
}

function safeReadError(error: unknown, fallbackKey: "errors.overviewRefreshFailed" | "errors.detailRefreshFailed" | "errors.detailLoadFailed"): string {
  return i18n.t(error instanceof DashboardReadTimeout ? error.messageKey : fallbackKey);
}

function reconcileSnapshot(
  previous: DashboardSnapshot | null,
  incoming: DashboardSnapshot,
): DashboardSnapshot {
  if (!previous || previous.projects.length === 0 || incoming.projects.length === 0) {
    return incoming;
  }
  const previousById = new Map<number, Project>();
  for (const project of previous.projects) {
    previousById.set(project.id, project);
  }
  let reusedCount = 0;
  const reconciled = incoming.projects.map((candidate) => {
    const existing = previousById.get(candidate.id);
    if (existing && projectsEqual(existing, candidate)) {
      reusedCount += 1;
      return existing;
    }
    return candidate;
  });
  if (
    reusedCount === previous.projects.length &&
    reconciled.length === previous.projects.length &&
    reconciled.every((project, index) => project === previous.projects[index])
  ) {
    return {
      ...incoming,
      projects: previous.projects,
    };
  }
  return {
    ...incoming,
    projects: reconciled,
  };
}

function projectsEqual(a: Project, b: Project): boolean {
  if (a === b) return true;
  return (
    a.id === b.id &&
    a.path === b.path &&
    a.name === b.name &&
    a.client === b.client &&
    a.pinned === b.pinned &&
    a.hidden === b.hidden &&
    a.brainLinked === b.brainLinked &&
    a.lastActivityAt === b.lastActivityAt &&
    a.summaryState === b.summaryState &&
    liveStatusesEqual(a.liveStatus, b.liveStatus) &&
    sessionsEqual(a.latestSession, b.latestSession)
  );
}

function liveStatusesEqual(a: LiveStatus | null, b: LiveStatus | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.pid === b.pid &&
    a.tool === b.tool &&
    a.tmuxTarget === b.tmuxTarget &&
    a.detectedAt === b.detectedAt
  );
}

function sessionsEqual(a: Session | null, b: Session | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.id === b.id &&
    a.projectId === b.projectId &&
    a.tool === b.tool &&
    a.startedAt === b.startedAt &&
    a.endedAt === b.endedAt &&
    a.gitBranch === b.gitBranch &&
    summariesEqual(a.summary, b.summary) &&
    usagesEqual(a.usage, b.usage)
  );
}

function summariesEqual(a: Summary | null, b: Summary | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.id === b.id &&
    a.sessionId === b.sessionId &&
    a.generatedAt === b.generatedAt &&
    a.model === b.model &&
    a.stateSummary === b.stateSummary &&
    a.blocked === b.blocked &&
    a.blockedReason === b.blockedReason &&
    a.acknowledged === b.acknowledged &&
    stringArraysEqual(a.openItems, b.openItems) &&
    stringArraysEqual(a.nextSteps, b.nextSteps) &&
    stringArraysEqual(a.decisions, b.decisions) &&
    stringArraysEqual(a.keyFiles, b.keyFiles)
  );
}

function usagesEqual(a: SessionUsage | null, b: SessionUsage | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.provider === b.provider &&
    a.model === b.model &&
    a.inputTokens === b.inputTokens &&
    a.baseInputTokens === b.baseInputTokens &&
    a.cacheReadInputTokens === b.cacheReadInputTokens &&
    a.cacheCreationInputTokens === b.cacheCreationInputTokens &&
    a.outputTokens === b.outputTokens &&
    a.reasoningOutputTokens === b.reasoningOutputTokens &&
    a.providerTotalTokens === b.providerTotalTokens &&
    a.totalTokens === b.totalTokens &&
    a.observedAt === b.observedAt &&
    a.coverage === b.coverage &&
    a.coveredFromOffset === b.coveredFromOffset &&
    a.coveredToOffset === b.coveredToOffset
  );
}

function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

import type { TFunction } from "i18next";
import {
  ArrowUpRight,
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronRight,
  CircleAlert,
  Clipboard,
  Copy,
  FileCode2,
  TerminalSquare,
  RefreshCw,
  X,
} from "lucide-react";
import {
  type FocusEvent as ReactFocusEvent,
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { reportRuntimeError } from "../data/runtime-diagnostics";
import { idleTurnLogState } from "../hooks/use-dashboard";
import { sessionHistoryWindow, SESSION_HISTORY_PAGE_SIZE, findHistoryDate, type HistoryDateMatch, type HistoryPosition, filterHistorySessions, type HistoryTool, groupHistoryByDate } from "../lib/session-history";
import { selectRecapSession } from "../lib/recap";
import { projectStatus } from "../lib/project-status";
import { formatDate, formatDateTime, formatRelative } from "../lib/time";
import type {
  Project,
  ProjectDetail,
  Session,
  SessionTurn,
  SessionTurnLogState,
} from "../types";
import {
  AgentUsageCell,
  SessionUsageStrip,
} from "./AgentUsage";
import { MarkdownContent } from "./MarkdownContent";
import { StatusBadge } from "./StatusBadge";
import { SummaryMarkdown } from "./SummaryMarkdown";

export interface InspectionNavigation {
  previous: string | null;
  next: string | null;
  pending: boolean;
  onPrevious(): void;
  onNext(): void;
}
interface DetailPanelProps {
  inspectionNavigation?: InspectionNavigation;
  onProjectDisplayed?(id: number): void;
  detail: ProjectDetail | null;
  loading: boolean;
  error?: string | null;
  busySummaryId: number | null;
  turnLogs: ReadonlyMap<number, SessionTurnLogState>;
  onRetry?(): void;
  onClose(): void;
  onCopyRecap(project: Project): void;
  onCopySessionRecap(project: Project, session: Session): Promise<boolean>;
  onCopyText?(text: string): Promise<void>;
  onOpenTerminal(project: Project): void;
  onAcknowledge(summaryId: number): Promise<boolean>;
  onLoadTurnLog(sessionId: number, options?: { force?: boolean; earlier?: boolean; first?: boolean }): void;
  onOpenExternalLink(url: string): void;
}

export function DetailPanel({
  inspectionNavigation,
  onProjectDisplayed,
  detail,
  loading,
  error = null,
  busySummaryId,
  turnLogs,
  onRetry,
  onClose,
  onCopyRecap,
  onCopySessionRecap,
  onCopyText,
  onOpenTerminal,
  onAcknowledge,
  onLoadTurnLog,
  onOpenExternalLink,
}: DetailPanelProps) {
  const { t } = useTranslation();
  const panelRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const wasOpenRef = useRef(false);
  const lastProjectIdRef = useRef<number | null>(null);
  const rememberedFocusRef = useRef<RememberedInspectorFocus | null>(null);
  const isOpen = Boolean(detail || loading || error);
  const projectId = detail?.project.id ?? null;
  useLayoutEffect(() => {
    if (projectId !== null && !loading) onProjectDisplayed?.(projectId);
  }, [projectId, detail, loading, onProjectDisplayed]);
  const [toolSelection, setToolSelection] = useState<{ projectId: number | null; tool: HistoryTool }>({ projectId: null, tool: "all" });
  const historyTool = toolSelection.projectId === projectId ? toolSelection.tool : "all";
  useEffect(() => { setToolSelection({ projectId, tool: "all" }); }, [projectId]);
  const historySessions = useMemo(() => filterHistorySessions(detail?.sessions ?? [], historyTool), [detail?.sessions, historyTool]);
  const mixedHistory = useMemo(() => new Set(detail?.sessions.map((session) => session.tool)).size > 1, [detail?.sessions]);
  const showToolFilter = mixedHistory || historyTool !== "all";
  const showHistoryControls = showToolFilter || historySessions.length > SESSION_HISTORY_PAGE_SIZE;
  const [historyPosition, setHistoryPosition] = useState<HistoryPosition>({ projectId: null, anchorId: null, offset: 0 });
  const [historyDate, setHistoryDate] = useState<{ projectId: number | null; draft: string; result: HistoryDateMatch | null }>({ projectId: null, draft: "", result: null });
  const dateDraft = historyDate.projectId === projectId ? historyDate.draft : "";
  const dateResult = historyDate.projectId === projectId && historySessions.length ? historyDate.result : null;
  useEffect(() => { setHistoryDate({ projectId, draft: "", result: null }); }, [projectId]);
  const history = sessionHistoryWindow(historySessions, projectId, historyPosition);
  const historyDays = groupHistoryByDate(history.entries);
  const [historyNavigationVersion, setHistoryNavigationVersion] = useState(0);
  const [historyTarget, setHistoryTarget] = useState<{ projectId: number | null; sessionId: number | null }>({ projectId: null, sessionId: null });
  const historyTargetId = historyTarget.projectId === projectId ? historyTarget.sessionId : null;
  useEffect(() => { setHistoryTarget({ projectId, sessionId: null }); }, [projectId]);
  const historyRangeRef = useRef<HTMLParagraphElement>(null);
  const historyNavigationRef = useRef(false);
  useLayoutEffect(() => {
    if (!historyNavigationRef.current) return;
    historyNavigationRef.current = false;
    const scroller = panelRef.current?.querySelector<HTMLElement>(".inspector-scroll");
    const timeline = panelRef.current?.querySelector<HTMLElement>(".inspector-timeline");
    const target = historyTargetId === null ? null : panelRef.current?.querySelector<HTMLElement>(`[data-session-id="${historyTargetId}"]`);
    const anchor = target ?? timeline;
    const stickyOffset = target && scroller ? stickyHistoryOffset(scroller) : 0;
    if (scroller && anchor) {
      scroller.scrollTop +=
        anchor.getBoundingClientRect().top -
        scroller.getBoundingClientRect().top -
        stickyOffset;
    }
    (target?.querySelector<HTMLElement>(".session-entry") ?? historyRangeRef.current ?? timeline?.querySelector<HTMLElement>("h3"))?.focus({ preventScroll: true });
  }, [history.start, history.end, historyPosition, historyTargetId]);
  useEffect(() => {
    setHistoryPosition((current) => {
      const anchorId = history.start > 0 ? history.entries[0]?.id ?? null : null;
      return current.projectId === projectId && current.anchorId === anchorId && current.offset === history.start
        ? current : { projectId, anchorId, offset: history.start, count: current.projectId === projectId ? current.count : undefined };
    });
  }, [projectId, history.start, history.entries[0]?.id]);
  const navigateHistory = (start: number, count = SESSION_HISTORY_PAGE_SIZE, keepDateResult = false, targetSessionId: number | null = null) => {
    if (!keepDateResult) setHistoryDate((current) => ({ ...current, result: null }));
    const offset = Math.max(0, start);
    historyNavigationRef.current = true;
    setHistoryNavigationVersion((version) => version + 1);
    setHistoryTarget({ projectId, sessionId: targetSessionId });
    setHistoryPosition({ projectId, anchorId: offset ? historySessions[offset]?.id ?? null : null, offset, count });

  };


  useLayoutEffect(() => {
    if (!isOpen) {
      wasOpenRef.current = false;
      lastProjectIdRef.current = null;
      rememberedFocusRef.current = null;
      return;
    }

    const opened = !wasOpenRef.current;
    const changedProject =
      !opened &&
      projectId !== null &&
      lastProjectIdRef.current !== null &&
      projectId !== lastProjectIdRef.current;

    if ((opened && !error) || changedProject) {
      closeRef.current?.focus();
    } else {
      restoreRemovedInspectorFocus(
        panelRef.current,
        closeRef.current,
        rememberedFocusRef.current,
      );
    }

    wasOpenRef.current = true;
    if (projectId !== null) lastProjectIdRef.current = projectId;
  }, [detail, error, isOpen, projectId, turnLogs]);

  const rememberFocus = (event: ReactFocusEvent<HTMLElement>) => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const controls = inspectorFocusControls(event.currentTarget);
    const index = controls.indexOf(target);
    if (index !== -1) {
      rememberedFocusRef.current = { element: target, index };
    }
  };

  const acknowledge = async (
    summaryId: number,
    source: HTMLButtonElement,
  ) => {
    const controls = panelRef.current
      ? inspectorFocusControls(panelRef.current)
      : [];
    const sourceIndex = controls.indexOf(source);
    try {
      await onAcknowledge(summaryId);
    } catch {
      // The hook reports safe failure guidance; this surface restores focus.
    }
    window.requestAnimationFrame(() => {
      if (source.isConnected && !source.disabled) {
        source.focus();
        return;
      }
      const nextControls = panelRef.current
        ? inspectorFocusControls(panelRef.current)
        : [];
      const fallbackIndex = Math.max(
        0,
        Math.min(sourceIndex, nextControls.length - 1),
      );
      nextControls[fallbackIndex]?.focus();
      if (!panelRef.current?.contains(document.activeElement)) {
        closeRef.current?.focus();
      }
    });
  };

  if (!detail && !loading && !error) return null;

  const project = detail?.project ?? null;
  const latestSession = project?.latestSession ?? null;
  const latestSummary = latestSession?.summary ?? null;
  const recapSession = !latestSummary ? selectRecapSession(detail?.sessions ?? []) : null;
  const previousSession = recapSession?.summary && recapSession.id !== latestSession?.id ? recapSession : null;

  return (
    <section
      ref={panelRef}
      className="detail-panel handoff-inspector"
      role="dialog"
      aria-modal="false"
      aria-label={
        project
          ? t("detail.ariaLabel", { project: project.name })
          : error
            ? t("recovery.detailTitle")
            : t("detail.loadingAria")
      }
      onFocusCapture={rememberFocus}
    >
      <header className="inspector-identity">
        <div className="inspector-header-controls">
          {project && inspectionNavigation && (
            <nav
              className="inspection-navigation"
              aria-label={t("detail.inspectionHistory")}
            >
              <button
                type="button"
                className="icon-button"
                disabled={
                  inspectionNavigation.previous === null ||
                  inspectionNavigation.pending
                }
                title={
                  inspectionNavigation.previous ?? t("detail.inspectionBack")
                }
                aria-label={
                  inspectionNavigation.previous
                    ? t("detail.inspectionPreviousNamed", {
                        project: inspectionNavigation.previous,
                      })
                    : t("detail.inspectionPrevious")
                }
                onClick={inspectionNavigation.onPrevious}
              >
                <ArrowLeft aria-hidden="true" />
              </button>
              <button
                type="button"
                className="icon-button"
                disabled={
                  inspectionNavigation.next === null ||
                  inspectionNavigation.pending
                }
                title={
                  inspectionNavigation.next ?? t("detail.inspectionForward")
                }
                aria-label={
                  inspectionNavigation.next
                    ? t("detail.inspectionNextNamed", {
                        project: inspectionNavigation.next,
                      })
                    : t("detail.inspectionNext")
                }
                onClick={inspectionNavigation.onNext}
              >
                <ArrowRight aria-hidden="true" />
              </button>
            </nav>
          )}
          <button
            type="button"
            className="icon-button inspector-close"
            ref={closeRef}
            aria-label={t("detail.close")}
            title={t("detail.close")}
            aria-keyshortcuts="Escape"
            onClick={onClose}
          >
            <X aria-hidden="true" />
          </button>
        </div>
        {project ? (
          <>
            <span className="project-avatar" aria-hidden="true">
              {project.name.slice(0, 1).toLocaleUpperCase()}
            </span>
            <div>
              <h2 id="detail-title">{project.name}</h2>
              <div className="inspector-location">
                <details key={project.id}>
                  <summary aria-label={t("detail.showProjectLocation")}><span>{project.path}</span></summary>
                  <p>{project.path}</p>
                </details>
                <CopyAction key={`location-${project.id}`} text={project.path} label={t("detail.copyProjectLocation")} scope={t("detail.projectLocation")} onCopyText={onCopyText} />
              </div>
            </div>
          </>
        ) : error && !loading ? (
          <div>
            <h2>{t("recovery.detailTitle")}</h2>
          </div>
        ) : (
          <div
            className="detail-title-skeleton"
            role="status"
            aria-label={t("detail.loading")}
          />
        )}
      </header>

      {!project && !loading && error && (
        <div className="detail-load-error" role="alert">
          <CircleAlert aria-hidden="true" />
          <p>{error}</p>
          {onRetry && (
            <button
              type="button"
              className="secondary-button"
              onClick={onRetry}
            >
              <RefreshCw aria-hidden="true" />
              {t("common.retry")}
            </button>
          )}
        </div>
      )}

      {project && (
        <>
          <div className="inspector-live-strip">
            <StatusBadge status={projectStatus(project)} />
            <span>
              {latestSession
                ? latestSession.tool === "claude-code"
                  ? t("common.claude")
                  : t(latestSession.tool === "antigravity" ? "common.antigravity" : "common.codex")
                : t("common.noSession")}
            </span>
            <code>{latestSession?.gitBranch ?? t("common.noBranch")}</code>
            <time>{formatRelative(project.lastActivityAt)}</time>
          </div>

          <div className="inspector-scroll">
            <section
              className="inspector-timeline"
              aria-labelledby="recent-sessions-title"
            >
              <header>
                <h3 id="recent-sessions-title" tabIndex={-1}>
                  {t(showHistoryControls ? "detail.sessionHistory" : "detail.recentSessions")}
                </h3>
                <span
                  aria-label={t("detail.sessionCount", {
                    count: detail?.sessions.length ?? 0,
                  })}
                >
                  {detail?.sessions.length ?? 0}
                </span>
              </header>
              {showHistoryControls && (
                <nav className="session-history-pages" aria-label={t("detail.sessionHistory")}>
                  {showToolFilter && <div className="session-history-tools segmented-control" role="group" aria-label={t("detail.historyToolsLabel")}>
                    {(["all", "claude-code", "codex", "antigravity"] as const).map((tool) => <button type="button" key={tool} aria-pressed={historyTool === tool} onClick={() => {
                      if (historyTool === tool) return;
                      historyNavigationRef.current = tool === "all" && !mixedHistory;
                      setToolSelection({ projectId, tool });
                      setHistoryTarget({ projectId, sessionId: null });
                      setHistoryPosition({ projectId, anchorId: null, offset: 0 });
                      setHistoryDate({ projectId, draft: "", result: null });
                    }}>{tool === "all" ? t("detail.historyAllTools") : t(tool === "claude-code" ? "common.claude" : tool === "antigravity" ? "common.antigravity" : "common.codex")}</button>)}
                  </div>}
                  <p ref={historyRangeRef} tabIndex={-1} className="session-history-range" aria-live="polite" aria-describedby={dateResult ? "session-history-date-result" : undefined}>
                    {t(historySessions.length !== (detail?.sessions.length ?? 0) ? "detail.historyFilteredRange" : "detail.historyRange", { start: historySessions.length ? history.start + 1 : 0, end: history.end, total: historySessions.length, full: detail?.sessions.length ?? 0 })}
                  </p>
                  {historySessions.length > SESSION_HISTORY_PAGE_SIZE && <form className="session-history-date" noValidate onSubmit={(event) => {
                    event.preventDefault();
                    const result = findHistoryDate(historySessions, dateDraft);
                    setHistoryDate({ projectId, draft: dateDraft, result });
                    if (result.kind === "exact" || result.kind === "older") navigateHistory(result.index, SESSION_HISTORY_PAGE_SIZE, true);
                  }}>
                    <label htmlFor="session-history-date-input">{t("detail.historyDateLabel")}</label>
                    <input
                      id="session-history-date-input"
                      type="date"
                      value={dateDraft}
                      aria-invalid={dateResult?.kind === "invalid" || undefined}
                      aria-describedby={dateResult ? "session-history-date-result" : undefined}
                      onChange={(event) => setHistoryDate({ projectId, draft: event.target.value, result: null })}
                      onKeyDown={(event) => {
                        if (event.key === "Escape" && dateDraft) {
                          event.preventDefault();
                          event.stopPropagation();
                          setHistoryDate({ projectId, draft: "", result: null });
                        }
                      }}
                    />
                    <button type="submit" className="quiet-text-button">{t("detail.historyDateGo")}</button>
                  </form>}
                  {dateResult && <p id="session-history-date-result" className="session-history-date-result" role="status">
                    {dateResult.kind === "invalid" ? t("detail.historyDateInvalid") : dateResult.kind === "missing" ? t("detail.historyDateMissing") : t(dateResult.kind === "exact" ? "detail.historyDateExact" : "detail.historyDateOlder", { date: formatDateTime(dateResult.endedAt) })}
                  </p>}
                  {historySessions.length > SESSION_HISTORY_PAGE_SIZE && <div>
                    <button type="button" className="quiet-text-button" disabled={history.start === 0} onClick={() => navigateHistory(history.start - SESSION_HISTORY_PAGE_SIZE, Math.min(history.start, SESSION_HISTORY_PAGE_SIZE))}>{t("detail.historyNewer")}</button>
                    <button type="button" className="quiet-text-button" disabled={history.end >= historySessions.length} onClick={() => navigateHistory(history.end)}>{t("detail.historyOlder")}</button>
                    {(history.start > 0 || history.end < Math.min(SESSION_HISTORY_PAGE_SIZE, historySessions.length)) && <button type="button" className="quiet-text-button" onClick={() => navigateHistory(0)}>{t("detail.historyLatest")}</button>}
                  </div>}
                </nav>
              )}
              {historySessions.length === 0 ? (
                <p className="detail-empty">{t(historyTool === "all" ? "detail.noSessions" : "detail.historyToolEmpty")}</p>
              ) : (
                <ol className="session-date-groups" role="list">
                  {historyDays.map((day, index) => (
                    <li key={`${project.id}:${historyTool}:${historyNavigationVersion}:${day.key}`}>
                      <SessionDateGroup
                        label={formatDate(day.timestamp)}
                        count={day.sessions.length}
                        initiallyOpen={index === 0 || day.sessions.some((session) => session.id === historyTargetId)}
                      >
                        {day.sessions.map((session) => (
                          <li key={`${project.id}:${session.id}`} data-session-id={session.id}>
                            <span className="timeline-node" aria-hidden="true" />
                            <article className="session-entry" tabIndex={-1}>
                              <header>
                                <div className="session-entry-identity">
                                  <strong>{formatDateTime(session.endedAt)}</strong>
                                  <span>
                                    {session.gitBranch ?? t("common.noBranch")}
                                  </span>

                                </div>
                              </header>
                              <TurnLog
                                onLoadFirst={() => onLoadTurnLog(session.id, { first: true })}
                                onViewParent={(parentId) => {
                                  const index = historySessions.findIndex((session) => session.id === parentId);
                                  if (index < 0) return;
                                  navigateHistory(index, SESSION_HISTORY_PAGE_SIZE, false, parentId);
                                  onLoadTurnLog(parentId);
                                }}
                                state={
                                  turnLogs.get(session.id) ?? idleTurnLogState()
                                }
                                onLoad={(force, earlier) => earlier ? onLoadTurnLog(session.id, { earlier: true }) : force ? onLoadTurnLog(session.id, { force: true }) : onLoadTurnLog(session.id)}
                                onCopyText={onCopyText}
                                onOpenExternalLink={onOpenExternalLink}
                              />
                              <details className="session-context">
                                <summary>{t("detail.sessionSummaryAndUsage")}</summary>
                                <div className="session-context-actions">
                                  <SessionRecapAction
                                    key={`${project.id}:${session.id}`}
                                    project={project}
                                    session={session}
                                    onCopy={onCopySessionRecap}
                                  />
                                  {session.summary &&
                                    !session.summary.acknowledged && (
                                      <button
                                        className="quiet-text-button"
                                        type="button"
                                        disabled={
                                          busySummaryId === session.summary.id
                                        }
                                        aria-busy={
                                          busySummaryId === session.summary.id ||
                                          undefined
                                        }
                                        onClick={(event) =>
                                          void acknowledge(
                                            session.summary!.id,
                                            event.currentTarget,
                                          )
                                        }
                                      >
                                        <Check aria-hidden="true" />
                                        {t("detail.acknowledge")}
                                      </button>
                                    )}
                                </div>

                                  <AgentUsageCell
                                    session={session}
                                    running={
                                      project.liveStatus !== null &&
                                      session.id === latestSession?.id
                                    }
                                    variant="recent"
                                  />
                              {session.summary ? (
                                <SummaryMarkdown
                                  onOpenExternalLink={onOpenExternalLink}
                                  key={`session-summary-${session.summary.id}`}
                                  className="session-summary"
                                  summary={session.summary}
                                />
                              ) : (
                                <p className="session-summary-state">
                                  {t("detail.sessionPending")}
                                </p>
                              )}
                              </details>
                            </article>
                          </li>
                        ))}
                      </SessionDateGroup>
                    </li>
                  ))}
                </ol>
              )}
            </section>
            <details key={`context-${project.id}`} className="inspector-context">
              <summary>{t("detail.summaryAndUsage")}</summary>
            <section className="inspector-summary">
              <header>
                <span>{t("detail.progress")}</span>
                <small>
                  {project.summaryState === "ready"
                    ? t("detail.sessionSummary")
                    : project.summaryState === "degraded"
                      ? t("detail.fallbackSummary")
                      : t("detail.awaitingSummary")}
                </small>
              </header>
              {latestSummary ? (
                <SummaryMarkdown
                  onOpenExternalLink={onOpenExternalLink}
                  key={`latest-summary-${latestSummary.id}`}
                  summary={latestSummary}
                />
              ) : (
                <p>{t("detail.summaryPending")}</p>
              )}
            </section>

            {previousSession?.summary && (
              <section className="previous-handoff" aria-labelledby="previous-handoff-title">
                <header>
                  <h3 id="previous-handoff-title">{t("detail.previousHandoff")}</h3>
                  <SessionRecapAction key={`previous-${project.id}-${previousSession.id}`} project={project} session={previousSession} onCopy={onCopySessionRecap} />
                </header>
                <div className="previous-handoff-source">
                  <time dateTime={previousSession.endedAt ?? previousSession.startedAt ?? undefined}>{formatDateTime(previousSession.endedAt ?? previousSession.startedAt)}</time>
                  <span>{previousSession.tool === "claude-code" ? t("common.claude") : t(previousSession.tool === "antigravity" ? "common.antigravity" : "common.codex")}</span>
                  <code>{previousSession.gitBranch ?? t("common.noBranch")}</code>
                </div>
                <p id="previous-handoff-copy-cue" className="previous-handoff-cue">{t("detail.previousHandoffCopyCue")}</p>
                <SummaryMarkdown onOpenExternalLink={onOpenExternalLink} key={`previous-summary-${project.id}-${previousSession.summary.id}`} summary={previousSession.summary} />
                {previousSession.summary.nextSteps.length > 0 && <DetailList title={t("detail.previousNextSteps")} items={previousSession.summary.nextSteps} />}
                <details className="previous-handoff-evidence">
                  <summary>{t("detail.previousEvidence")}</summary>
                  {previousSession.summary.blocked && <div>
                    <h4>{t("detail.previousBlocker")}</h4>
                    <MarkdownContent markdown={previousSession.summary.blockedReason ?? t("detail.blockedFallback")} />
                  </div>}
                  <DetailList title={t("detail.openItems")} items={previousSession.summary.openItems} />
                  <DetailList title={t("detail.decisions")} items={previousSession.summary.decisions} />
                  <DetailList title={t("detail.keyFiles")} items={previousSession.summary.keyFiles} files />
                </details>
              </section>
            )}

            {latestSession && (
              <SessionUsageStrip
                session={latestSession}
                running={project.liveStatus !== null}
              />
            )}

            {latestSummary?.nextSteps[0] && (
              <section className="inspector-next-step">
                <ArrowUpRight aria-hidden="true" />
                <div>
                  <span>{t("detail.nextStep")}</span>
                  <MarkdownContent
                    className="summary-markdown summary-markdown-compact"
                    markdown={latestSummary.nextSteps[0]}
                  />
                </div>
              </section>
            )}

            {latestSummary?.blocked && (
              <section className="inspector-blocker">
                <CircleAlert aria-hidden="true" />
                <div>
                  <span>{t("detail.blocked")}</span>
                  <MarkdownContent
                    className="summary-markdown summary-markdown-compact"
                    markdown={
                      latestSummary.blockedReason ??
                      t("detail.blockedFallback")
                    }
                  />
                </div>
              </section>
            )}

            {latestSummary && (
              <section
                className="inspector-accordions"
                aria-label={t("detail.evidence")}
              >
                <InspectorSection
                  title={t("detail.openItems")}
                  items={latestSummary.openItems}
                  countKey="detail.openItemCount"
                  defaultOpen
                />
                <InspectorSection
                  title={t("detail.decisions")}
                  items={latestSummary.decisions}
                  countKey="detail.decisionCount"
                />
                <InspectorSection
                  title={t("detail.keyFiles")}
                  items={latestSummary.keyFiles}
                  countKey="detail.fileCount"
                  files
                />
              </section>
            )}

            </details>
          </div>

          <footer className="inspector-actions">
            <button
              className="primary-button inspector-recap"
              type="button"
              aria-keyshortcuts="Meta+Enter"
              aria-describedby={previousSession ? "previous-handoff-copy-cue" : undefined}
              onClick={() => onCopyRecap(project)}
            >
              <Clipboard aria-hidden="true" />
              {t("detail.copy")}
              <kbd>⌘↩</kbd>
            </button>
            <button
              className="secondary-icon-button"
              type="button"
              aria-label={t("detail.openTerminal")}
              title={t("detail.openTerminal")}
              onClick={() => onOpenTerminal(project)}
            >
              <TerminalSquare aria-hidden="true" />
            </button>
            {latestSummary && !latestSummary.acknowledged && (
              <button
                className="secondary-icon-button"
                type="button"
                aria-label={t("detail.markAcknowledged")}
                title={t("detail.markAcknowledged")}
                disabled={busySummaryId === latestSummary.id}
                aria-busy={
                  busySummaryId === latestSummary.id || undefined
                }
                onClick={(event) =>
                  void acknowledge(latestSummary.id, event.currentTarget)
                }
              >
                <Check aria-hidden="true" />
              </button>
            )}
          </footer>
        </>
      )}
    </section>
  );
}

type SessionRecapCopyState = "idle" | "copying" | "copied" | "failed";
const COPY_RESET_MS = 1_600;

function SessionRecapAction({
  project,
  session,
  onCopy,
}: {
  project: Project;
  session: Session;
  onCopy(project: Project, session: Session): Promise<boolean>;
}) {
  const { t } = useTranslation();
  const [state, setState] = useState<SessionRecapCopyState>("idle");
  const buttonRef = useRef<HTMLButtonElement>(null);
  const mountedRef = useRef(true);
  const copyingRef = useRef(false);
  const restoreFocusRef = useRef(false);
  const resetTimerRef = useRef<number | null>(null);
  const date = formatDateTime(session.endedAt);
  const tool =
    session.tool === "claude-code" ? t("common.claude") : t(session.tool === "antigravity" ? "common.antigravity" : "common.codex");
  const scope = { date, tool };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (resetTimerRef.current !== null) {
        window.clearTimeout(resetTimerRef.current);
        resetTimerRef.current = null;
      }
    };
  }, []);

  useLayoutEffect(() => {
    if (state === "copying" || !restoreFocusRef.current) return;
    buttonRef.current?.focus();
    restoreFocusRef.current = false;
  }, [state]);

  const visibleLabel =
    state === "copying"
      ? t("detail.copyingSessionRecap")
      : state === "copied"
        ? t("detail.copiedSessionRecap")
        : state === "failed"
          ? t("detail.sessionRecapCopyFailedRetry")
          : t("detail.copySessionRecap");
  const ariaLabel =
    state === "copying"
      ? t("detail.copyingSessionRecapScope", scope)
      : state === "copied"
        ? t("detail.copiedSessionRecapScope", scope)
        : state === "failed"
          ? t("detail.retrySessionRecapScope", scope)
          : t("detail.copySessionRecapScope", scope);

  const copy = async () => {
    if (copyingRef.current) return;
    if (resetTimerRef.current !== null) {
      window.clearTimeout(resetTimerRef.current);
      resetTimerRef.current = null;
    }
    restoreFocusRef.current = document.activeElement === buttonRef.current;
    copyingRef.current = true;
    setState("copying");
    let copied = false;
    try {
      copied = await onCopy(project, session);
    } catch (error) {
      reportRuntimeError(error);
    } finally {
      copyingRef.current = false;
    }
    if (mountedRef.current) {
      setState(copied ? "copied" : "failed");
      if (copied) {
        resetTimerRef.current = window.setTimeout(() => {
          resetTimerRef.current = null;
          if (mountedRef.current) {
            setState((current) => (current === "copied" ? "idle" : current));
          }
        }, COPY_RESET_MS);
      }
    }
  };

  return (
    <button
      ref={buttonRef}
      className="quiet-text-button"
      type="button"
      disabled={state === "copying"}
      aria-busy={state === "copying" || undefined}
      aria-label={ariaLabel}
      data-copy-state={state}
      onClick={() => void copy()}
    >
      <Copy aria-hidden="true" />
      <span aria-live="polite">{visibleLabel}</span>
    </button>
  );
}

interface RememberedInspectorFocus {
  element: HTMLElement;
  index: number;
}

const INSPECTOR_FOCUS_SELECTOR = [
  "button:not(:disabled)",
  "summary",
  "a[href]",
  "input:not(:disabled)",
  "select:not(:disabled)",
  "textarea:not(:disabled)",
  '[tabindex]:not([tabindex="-1"])',
].join(",");

function restoreRemovedInspectorFocus(
  panel: HTMLElement | null,
  close: HTMLButtonElement | null,
  remembered: RememberedInspectorFocus | null,
) {
  if (!panel || !remembered || remembered.element.isConnected) return;
  if (document.activeElement && panel.contains(document.activeElement)) return;

  const controls = inspectorFocusControls(panel);
  const nearest = controls[Math.min(remembered.index, controls.length - 1)];
  (nearest ?? close)?.focus();
}

function inspectorFocusControls(panel: HTMLElement): HTMLElement[] {
  const hasLayout = panel.getClientRects().length > 0;
  return Array.from(
    panel.querySelectorAll<HTMLElement>(INSPECTOR_FOCUS_SELECTOR),
  ).filter((control) => {
    if (control.closest('[hidden], [aria-hidden="true"]')) return false;
    return !hasLayout || control.getClientRects().length > 0;
  });
}

function SessionDateGroup({
  label,
  count,
  initiallyOpen,
  children,
}: {
  label: string;
  count: number;
  initiallyOpen: boolean;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const entriesId = useId();
  const [expanded, setExpanded] = useState(initiallyOpen);
  return (
    <section className="session-date-group">
      <h4>
        <button
          type="button"
          className="session-date-toggle"
          aria-expanded={expanded}
          aria-controls={entriesId}
          onClick={() => setExpanded((current) => !current)}
        >
          <ChevronRight aria-hidden="true" />
          <span>{label}</span>
          <small>{t("detail.sessionCount", { count })}</small>
        </button>
      </h4>
      <ol id={entriesId} className="session-date-entries" role="list" hidden={!expanded}>
        {children}
      </ol>
    </section>
  );
}

function InspectorSection({
  title,
  items,
  countKey,
  files = false,
  defaultOpen = false,
}: {
  title: string;
  items: string[];
  countKey:
    | "detail.openItemCount"
    | "detail.decisionCount"
    | "detail.fileCount";
  files?: boolean;
  defaultOpen?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <details open={defaultOpen}>
      <summary>
        <span>
          {title}
          <small aria-label={t(countKey, { count: items.length })}>
            {items.length}
          </small>
        </span>
        <ChevronRight aria-hidden="true" />
      </summary>
      <DetailList title={title} items={items} files={files} hideTitle />
    </details>
  );
}

function TurnLog({
  onLoadFirst,
  onViewParent,
  state,
  onLoad,
  onCopyText,
  onOpenExternalLink,
}: {
  onLoadFirst(): void;
  onViewParent?(sessionId: number): void;
  state: SessionTurnLogState;
  onLoad(force?: boolean, earlier?: boolean): void;
  onCopyText?(text: string): Promise<void>;
  onOpenExternalLink(url: string): void;
}) {
  const { t } = useTranslation();
  const [filter, setFilter] = useState("");
  const [firstOnly, setFirstOnly] = useState(false);
  const firstFocusRef = useRef(false);
  const filterRef = useRef<HTMLInputElement>(null);
  const rootRef = useRef<HTMLElement>(null);
  const earlierButtonRef = useRef<HTMLButtonElement>(null);
  const pageHasFirst = Boolean(
    state.page?.turns.some(
      (turn) => turn.promptSource !== "system" && turn.ordinal === 1,
    ),
  );
  const showingFirst = firstOnly && pageHasFirst;
  const prevPageRef = useRef(state.page);
  useEffect(() => {
    const pageChanged = prevPageRef.current !== state.page;
    prevPageRef.current = state.page;
    if (firstOnly && pageChanged && !state.earlierLoading && !pageHasFirst) {
      firstFocusRef.current = false;
      setFirstOnly(false);
    }
  }, [firstOnly, pageHasFirst, state.earlierLoading, state.page]);

  const focusFirstInput = () => {
    const target = rootRef.current?.querySelector<HTMLElement>('.turn-log-inputs > li[value="1"] .turn-log-meta');
    const scroll = target?.closest<HTMLElement>(".inspector-scroll");
    if (target && scroll) {
      const stickyOffset = stickyHistoryOffset(scroll);
      scroll.scrollTop +=
        target.getBoundingClientRect().top -
        scroll.getBoundingClientRect().top -
        stickyOffset;
    }
    target?.focus({ preventScroll: true });
    return Boolean(target);
  };
  const requestFirst = () => {
    if (state.earlierLoading || state.refreshing || state.stale) return;
    if (showingFirst) {
      firstFocusRef.current = false;
      setFirstOnly(false);
      if (state.page?.hasNewer) onLoad(true);
      return;
    }
    setFilter("");
    firstFocusRef.current = true;
    setFirstOnly(true);
    if (state.page?.turns.some((turn) => turn.ordinal === 1)) {
      if (firstOnly && !filter && focusFirstInput()) firstFocusRef.current = false;
    } else if (state.page?.firstCursor) { onLoadFirst(); }
  };
  useLayoutEffect(() => {
    if (!firstFocusRef.current || state.earlierLoading) return;
    if (state.earlierError) { firstFocusRef.current = false; setFirstOnly(false); return; }
    if (focusFirstInput()) firstFocusRef.current = false;
  }, [firstOnly, state.page, state.earlierLoading, state.earlierError, filter]);
  const anchorRef = useRef<{
    candidates: Array<{ key: string; top: number }>;
    scroll: HTMLElement;
    page: SessionTurnLogState["page"];
    button: HTMLButtonElement | null;
    focused: boolean;
  } | null>(null);
  const requestEarlier = () => {
    if (state.earlierLoading || state.refreshing || state.stale) return;
    const root = rootRef.current;
    if (root) {
      let scroll: HTMLElement | null = root.parentElement;
      while (scroll && !/(auto|scroll)/.test(getComputedStyle(scroll).overflowY)) scroll = scroll.parentElement;
      scroll ??= document.documentElement;
      const viewport = scroll.getBoundingClientRect();
      const items = [...root.querySelectorAll<HTMLElement>(".turn-log-inputs > li")];
      const visible = items
        .filter((item) => {
          const rect = item.getBoundingClientRect();
          return rect.bottom > viewport.top && rect.top < viewport.bottom;
        })
        .reverse();
      const ordered = visible.length > 0 ? visible : items.slice(-1);
      const tail = items.at(-1);
      if (tail && !ordered.includes(tail)) ordered.push(tail);
      const candidates = ordered
        .filter((item) => Boolean(item.dataset.turnKey))
        .map((item) => ({
          key: item.dataset.turnKey!,
          top: item.getBoundingClientRect().top,
        }));
      if (candidates.length > 0) {
        anchorRef.current = {
          candidates,
          scroll,
          page: state.page,
          button: earlierButtonRef.current,
          focused: document.activeElement === earlierButtonRef.current,
        };
      }
    }
    onLoad(false, true);
  };
  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    if (!anchor || state.earlierLoading) return;
    if (state.page !== anchor.page) {
      const root = rootRef.current;
      const items = [...(root?.querySelectorAll<HTMLElement>(".turn-log-inputs > li") ?? [])];
      let target: HTMLElement | undefined;
      let matchedTop: number | undefined;
      for (const candidate of anchor.candidates) {
        const found = items.find((item) => item.dataset.turnKey === candidate.key);
        if (found) {
          target = found;
          matchedTop = candidate.top;
          break;
        }
      }
      if (target && matchedTop !== undefined) {
        anchor.scroll.scrollTop += target.getBoundingClientRect().top - matchedTop;
      } else if (items[0]) {
        const stickyOffset = stickyHistoryOffset(anchor.scroll);
        anchor.scroll.scrollTop +=
          items[0].getBoundingClientRect().top -
          anchor.scroll.getBoundingClientRect().top -
          stickyOffset;
        target = items[0];
      }
      if (!earlierButtonRef.current && anchor.focused && (document.activeElement === document.body || document.activeElement === anchor.button)) {
        (target?.querySelector<HTMLElement>(".turn-log-meta") ?? root?.querySelector<HTMLElement>(".turn-log-summary"))?.focus({ preventScroll: true });
      }
      anchorRef.current = null;
    } else if (state.earlierError) {
      if (state.stale && anchor.focused && (document.activeElement === document.body || document.activeElement === anchor.button)) {
        rootRef.current?.querySelector<HTMLElement>(".turn-log-refresh-controls button")?.focus();
      }
      anchorRef.current = null;
    }
  }, [state.page, state.earlierLoading, state.earlierError, state.stale]);

  if (state.status === "idle") {
    return (
      <div className="turn-log">
        <button className="turn-log-load" type="button" onClick={() => onLoad()}>
          {t("detail.viewConversation")}
        </button>
      </div>
    );
  }
  if (state.status === "loading" && !state.page) {
    return (
      <div className="turn-log">
        <p className="turn-log-state" role="status">
          {t("detail.loadingConversation")}
        </p>
      </div>
    );
  }
  if (state.status === "error" && !state.page) {
    return (
      <div className="turn-log">
        <div className="turn-log-error" role="alert">
          <p>{state.error}</p>
          <button type="button" onClick={() => onLoad()}>
            {t("common.retry")}
          </button>
        </div>
      </div>
    );
  }
  const page = state.page;
  if (!page) return null;
  const loadedInputs = page.turns.filter((turn) => turn.promptSource !== "system").sort((a, b) => b.ordinal - a.ordinal);
  const inputs = showingFirst ? loadedInputs.filter((turn) => turn.ordinal === 1) : loadedInputs;
  const systemTurns = page.turns.filter((turn) => turn.promptSource === "system");
  const query = filter.trim().toLocaleLowerCase();
  const visibleTurns = inputs.filter((turn) => turn.userPrompt.toLocaleLowerCase().includes(query));
  const partial = page.turns.length < page.totalTurns || Boolean(page.hasEarlier || page.hasNewer);

  const renderTurn = (turn: SessionTurn) => (
            <li key={`${page.sessionId}:${turn.ordinal}`} data-turn-key={`${page.sessionId}:${turn.ordinal}`} value={turn.ordinal}>
              <TurnPromptCard sessionId={page.sessionId} turn={turn} onCopyText={onCopyText} />
              {!page.inputsOnly && (
                <LazyTurnResponse
                  sessionId={page.sessionId}
                  turn={turn}
                  onCopyText={onCopyText}
                  onOpenExternalLink={onOpenExternalLink}
                />
              )}
            </li>
  );

  return (
    <section className="turn-log-container" ref={rootRef}>
    <details className="turn-log" open aria-label={t("detail.originalConversation")}>
      <summary className="turn-log-summary">
        <ChevronRight className="turn-log-chevron" aria-hidden="true" />
        <span className="turn-log-header">
          <h3 className="turn-log-title">{t("detail.originalConversation")}</h3>
          <span>
            {showingFirst ? t("detail.firstInput") : page.inputsOnly ? page.turns.length === 0 ? t("detail.noOriginalInputs") : t("detail.inputRange", { start: page.turns[0]!.ordinal, end: page.turns.at(-1)!.ordinal, total: page.totalTurns }) : page.turns.length === 0 ? t("detail.emptyConversation") : page.sourceRevision ? t("detail.turnRange", { start: page.turns[0]!.ordinal, end: page.turns.at(-1)!.ordinal, total: page.totalTurns }) : page.hasEarlier
              ? t("detail.latestTurns", {
                  visible: page.turns.length,
                  total: page.totalTurns,
                  count: page.totalTurns,
                })
              : t("detail.totalTurns", { count: page.totalTurns })}
          </span>
        </span>
      </summary>
      <div className="turn-log-content">
        {page.inputsOnly && (page.firstCursor || loadedInputs.some((turn) => turn.ordinal === 1)) && <div className="turn-log-first-controls">
          <button type="button" className="secondary-button" aria-pressed={showingFirst} aria-disabled={Boolean(state.earlierLoading || state.refreshing || state.stale)} onClick={requestFirst}>{t("detail.showFirstInput")}</button>
        </div>}
        {page.parentSessionId && onViewParent && <p className="turn-log-state">
          {t("detail.parentInputContext")}{" "}
          <button type="button" className="quiet-text-button" onClick={() => onViewParent(page.parentSessionId!)}>{t("detail.viewParentInputs")}</button>
        </p>}
        {inputs.length > 0 && <details className="turn-log-filter-disclosure">
          <summary>{t("detail.filterInputs")}{query ? ` · ${visibleTurns.length} / ${inputs.length}` : ""}</summary>
          <div className="turn-log-filter">
          <label htmlFor={`prompt-filter-${page.sessionId}`}>{t("detail.filterInputs")}</label>
          <div>
            <input
              ref={filterRef}
              id={`prompt-filter-${page.sessionId}`}
              name="prompt-filter"
              type="search"
              value={filter}
              aria-describedby={`prompt-filter-scope-${page.sessionId}`}
              onChange={(event) => setFilter(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape" && filter) {
                  event.preventDefault();
                  event.stopPropagation();
                  setFilter("");
                }
              }}
            />
            {filter && <button className="quiet-text-button" type="button" onClick={() => { setFilter(""); filterRef.current?.focus(); }}>{t("detail.clearInputFilter")}</button>}
          </div>
          <p id={`prompt-filter-scope-${page.sessionId}`} role="status">{t("detail.loadedInputScope", { visible: visibleTurns.length, total: inputs.length })}</p>
          </div>
        </details>}

        {inputs.length === 0 ? <p className="turn-log-state">{t(page.inputsOnly ? "detail.noOriginalInputs" : "detail.noLoadedInputs")}</p> : visibleTurns.length === 0 ? <p className="turn-log-state" role="status">{t("detail.noMatchingInputs")}</p> : null}
        <ol className="turn-log-list turn-log-inputs" role="list">
          {visibleTurns.map(renderTurn)}
        </ol>
        {(page.nextCursor || state.earlierError || page.continuationUnavailable || page.hasNewer) && <div className="turn-log-earlier-controls">
          {page.nextCursor && !state.stale && <button ref={earlierButtonRef} type="button" className="secondary-button" aria-disabled={Boolean(state.earlierLoading || state.refreshing)} aria-busy={state.earlierLoading === true} onClick={requestEarlier}>
            {state.earlierLoading ? t("detail.loadingEarlier") : state.earlierError ? t("detail.retryEarlier") : t("detail.loadEarlier")}
          </button>}
          {state.earlierError && <p role="alert">{state.earlierError}</p>}
          {page.continuationUnavailable && <p>{t("detail.earlierUnavailable")}</p>}
          {page.hasNewer && <p>{t(showingFirst ? "detail.firstInputWindow" : "detail.earlierWindow")}</p>}
        </div>}
        <span className="sr-only" role="status" aria-live="polite">{state.earlierAdded !== undefined ? t(page.hasEarlier ? "detail.earlierAddedMore" : "detail.earlierAddedAll", { count: state.earlierAdded }) : ""}</span>
        {systemTurns.length > 0 && <details className="turn-log-system-context">
          <summary>{t("detail.systemContext", { count: systemTurns.length })}</summary>
          <ol className="turn-log-list" role="list">{systemTurns.map(renderTurn)}</ol>
        </details>}
        {page.turns.length > 0 && <div className="turn-log-toolbar">
          <CopyAction
            onCopyText={onCopyText}
            text={page.inputsOnly ? serializeTurnLog([...inputs].reverse().map((turn) => ({ ...turn, assistantResponse: null })), t, true) : page.sourceRevision && partial ? `${t("detail.turnRange", { start: page.turns[0]!.ordinal, end: page.turns.at(-1)!.ordinal, total: page.totalTurns })}\n\n${serializeTurnLog(page.turns, t)}` : serializeTurnLog(page.turns, t)}
            label={
              page.inputsOnly ? t("detail.copyInputs") : partial
                ? t(page.sourceRevision ? "detail.copyTurnRange" : "detail.copyLoadedConversation")
                : t("detail.copyFullConversation")
            }
            scope={
              page.inputsOnly ? t("detail.loadedInputsScope", { visible: inputs.length, total: page.totalTurns }) : partial && page.sourceRevision
                ? t("detail.loadedTurnRangeScope", { start: page.turns[0]!.ordinal, end: page.turns.at(-1)!.ordinal, total: page.totalTurns })
                : partial ? t("detail.loadedConversationScope", {
                    visible: page.turns.length,
                    total: page.totalTurns,
                  })
                : t("detail.fullConversationScope", {
                    count: page.totalTurns,
                  })
            }
          />
        </div>}
        {page.skippedLines > 0 && (
          <p className="turn-log-warning">
            {t("detail.skippedLines", { count: page.skippedLines })}
          </p>
        )}

      </div>
    </details>
      <div className="turn-log-refresh-controls">
        <button type="button" className="secondary-button"
          aria-disabled={state.refreshing === true}
          aria-busy={state.refreshing === true}
          onClick={() => { if (!state.refreshing) { firstFocusRef.current = false; setFirstOnly(false); onLoad(true); } }}>
          <RefreshCw aria-hidden="true" />
          {state.refreshing ? t("detail.refreshingConversation") : showingFirst && page.inputsOnly ? t("detail.backLatestInputs") : (state.loadedPages?.length ?? 0) > 1 || page.hasNewer || state.stale ? t("detail.backLatest") : t("detail.refreshConversation")}
        </button>
        {state.refreshing && <span role="status">{t("detail.refreshingConversation")}</span>}
        {state.error && <p className="turn-log-refresh-error" role="alert">{state.error}</p>}
      </div>
    </section>
  );
}

function stickyHistoryOffset(scroller: HTMLElement): number {
  const stickyNav = scroller.querySelector<HTMLElement>(".session-history-pages");
  return stickyNav ? stickyNav.getBoundingClientRect().height : 0;
}

function LazyTurnResponse({
  sessionId,
  turn,
  onCopyText,
  onOpenExternalLink,
}: {
  sessionId: number;
  turn: SessionTurn;
  onCopyText?(text: string): Promise<void>;
  onOpenExternalLink(url: string): void;
}) {
  const { t } = useTranslation();
  const [opened, setOpened] = useState(false);

  return (
    <details
      className="turn-response"
      onToggle={(event) => {
        if (event.currentTarget.open && !opened) setOpened(true);
      }}
    >
      <summary onClick={() => setOpened(true)}>
        {t(
          turn.assistantResponse === null
            ? "detail.noAgentResponse"
            : "detail.viewAgentResponse",
        )}
      </summary>
      <section
        className="turn-response-card"
        aria-labelledby={`turn-${sessionId}-${turn.ordinal}-response`}
      >
        <header>
          <strong id={`turn-${sessionId}-${turn.ordinal}-response`}>
            {t("detail.agentResponse")}
          </strong>
          <CopyAction
            onCopyText={onCopyText}
            text={turn.assistantResponse ?? ""}
            label={t("detail.copyAgentResponse")}
            scope={t("detail.responseScope", {
              turn: turn.ordinal,
            })}
            disabled={turn.assistantResponse === null}
          />
        </header>
        {opened && (
          <MarkdownContent
            markdown={turn.assistantResponse ?? t("detail.noAgentResponse")}
            onOpenExternalLink={onOpenExternalLink}
          />
        )}
      </section>
    </details>
  );
}

function TurnPromptCard({
  sessionId,
  turn,
  onCopyText,
}: {
  sessionId: number;
  turn: SessionTurn;
  onCopyText?(text: string): Promise<void>;
}) {
  const { t } = useTranslation();
  const labelId = `turn-${sessionId}-${turn.ordinal}-prompt`;
  const formattedTimestamp = formatDateTime(turn.timestamp);
  const meta = (
    <h4 className="turn-log-meta" id={labelId} tabIndex={-1}>
      <span className="sr-only">
        {t("detail.transcriptTurn", { turn: turn.ordinal })}{" · "}
      </span>
      <span className="turn-log-author">
        {t(
          turn.promptSource === "user"
            ? "detail.userPrompt"
            : turn.promptSource === "system" ? "detail.systemPrompt" : "detail.unconfirmedPrompt",
        )}
      </span>
      <span className="turn-log-meta-separator" aria-hidden="true">
        ·
      </span>
      <time dateTime={turn.timestamp ?? undefined} title={formattedTimestamp}>
        {formattedTimestamp}
      </time>
    </h4>
  );
  const copyAction = (
    <CopyAction
      onCopyText={onCopyText}
      text={turn.userPrompt}
      label={t("detail.copyPrompt")}
      scope={t(
        turn.promptSource === "user"
          ? "detail.promptScope"
          : turn.promptSource === "system" ? "detail.systemPromptScope" : "detail.unconfirmedPromptScope",
        { turn: turn.ordinal },
      )}
    />
  );
  const prompt = <div className="turn-log-prompt">{turn.userPrompt}</div>;

  if (turn.promptSource === "system") {
    return (
      <details
        className="turn-log-prompt-card turn-log-system-prompt"
        data-prompt-source="system"
        aria-labelledby={labelId}
      >
        <summary className="turn-log-system-summary">
          <ChevronRight
            className="turn-log-prompt-chevron"
            aria-hidden="true"
          />
          {meta}
        </summary>
        <div className="turn-log-system-content">
          <div className="turn-log-system-actions">{copyAction}</div>
          {prompt}
        </div>
      </details>
    );
  }

  return (
    <section
      className="turn-log-prompt-card"
      data-prompt-source={turn.promptSource}
      aria-labelledby={labelId}
    >
      <header>
        {meta}
        {copyAction}
      </header>
      {prompt}
    </section>
  );
}

type CopyState = "idle" | "copying" | "copied" | "failed";

function CopyAction({
  text,
  label,
  scope,
  disabled = false,
  onCopyText,
}: {
  text: string;
  label: string;
  scope: string;
  disabled?: boolean;
  onCopyText?(text: string): Promise<void>;
}) {
  const { t } = useTranslation();
  const [result, setResult] = useState<{ status: CopyState; text: string }>({ status: "idle", text });
  const inFlight = useRef(false);
  const mountedRef = useRef(true);
  const resetTimerRef = useRef<number | null>(null);
  const state: CopyState = result.status === "copying" || result.text === text ? result.status : "idle";

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (resetTimerRef.current !== null) {
        window.clearTimeout(resetTimerRef.current);
        resetTimerRef.current = null;
      }
    };
  }, []);

  const visibleLabel =
    state === "copying"
      ? t("detail.copying")
      : state === "copied"
        ? t("detail.copied")
        : state === "failed"
          ? t("detail.copyFailedRetry")
          : label;
  const ariaLabel =
    state === "copying"
      ? t("detail.copyingScope", { scope })
      : state === "copied"
        ? t("detail.copiedScope", { scope })
        : state === "failed"
          ? t("detail.retryCopyScope", { scope })
          : t("detail.copyScope", { scope });

  const copy = async () => {
    if (disabled || inFlight.current) return;
    if (resetTimerRef.current !== null) {
      window.clearTimeout(resetTimerRef.current);
      resetTimerRef.current = null;
    }
    inFlight.current = true;
    setResult({ status: "copying", text });
    try {
      if (onCopyText) await onCopyText(text);
      else await navigator.clipboard.writeText(text);
      if (mountedRef.current) {
        setResult({ status: "copied", text });
        resetTimerRef.current = window.setTimeout(() => {
          resetTimerRef.current = null;
          if (mountedRef.current) {
            setResult((current) =>
              current.status === "copied" && current.text === text
                ? { status: "idle", text }
                : current,
            );
          }
        }, COPY_RESET_MS);
      }
    } catch {
      if (mountedRef.current) setResult({ status: "failed", text });
    } finally {
      inFlight.current = false;
    }
  };

  return (
    <button
      className="turn-copy-button"
      type="button"
      disabled={disabled}
      aria-disabled={disabled || state === "copying"}
      aria-busy={state === "copying"}
      data-copy-state={state}
      aria-label={ariaLabel}
      onClick={() => void copy()}
    >
      <Copy aria-hidden="true" />
      <span aria-live="polite">{visibleLabel}</span>
    </button>
  );
}

function serializeTurnLog(
  turns: Array<{
    ordinal: number;
    promptSource: "user" | "system" | "unconfirmed";
    userPrompt: string;
    assistantResponse: string | null;
    timestamp?: string | null;
  }>,
  t: TFunction,
  includeTimestamps = false,
): string {
  return turns
    .map((turn) => {
      const sections = [
        t("detail.transcriptTurn", { turn: turn.ordinal }),
        ...(includeTimestamps ? [turn.timestamp ?? t("time.unknown")] : []),
        `${t(
          turn.promptSource === "user"
            ? "detail.userPrompt"
            : turn.promptSource === "system" ? "detail.systemPrompt" : "detail.unconfirmedPrompt",
        )}\n${turn.userPrompt}`,
      ];
      if (turn.assistantResponse !== null) {
        sections.push(
          `${t("detail.agentResponse")}\n${turn.assistantResponse}`,
        );
      }
      return sections.join("\n\n");
    })
    .join("\n\n---\n\n");
}

function DetailList({
  title,
  items,
  files = false,
  hideTitle = false,
}: {
  title: string;
  items: string[];
  files?: boolean;
  hideTitle?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <section className="detail-list">
      {!hideTitle && <h3>{title}</h3>}
      {items.length > 0 ? (
        <ul>
          {items.map((item) => (
            <li key={item}>
              {files ? (
                <>
                  <FileCode2 aria-hidden="true" />
                  <code>{item}</code>
                </>
              ) : (
                <MarkdownContent
                  className="summary-markdown summary-markdown-compact"
                  markdown={item}
                />
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p>{t("detail.emptyItems")}</p>
      )}
    </section>
  );
}

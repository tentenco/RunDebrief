import {
  Check,
  CheckCircle2,
  ClipboardCopy,
  Clock3,
  Eye,
  Folder,
  GitBranch,
  LifeBuoy,
  Play,
  RotateCcw,
  TerminalSquare,
  X,
} from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { currentLocale } from "../i18n";
import {
  buildBatchRecoveryMarkdown,
  buildContinuationPrompt,
  buildResumeCommand,
  formatBeforeBootDuration,
  isActionableInterruptedItem,
  isValidExternalSessionId,
  type RecoveryTriageMap,
} from "../lib/recovery";
import { formatDateTime, formatRelative } from "../lib/time";
import type {
  AgentTool,
  RecoveryItem,
  RecoverySnapshot,
  RecoveryTriageStatus,
  RecoveryWindowMinutes,
} from "../types";

export type RecoveryFilterTab = "pending" | "restarted" | "resolved" | "all";

interface RecoveryViewProps {
  snapshot: RecoverySnapshot | null;
  loading: boolean;
  refreshing: boolean;
  error: string | null;
  windowMinutes: RecoveryWindowMinutes;
  triage: RecoveryTriageMap;
  toolFilter: "all" | AgentTool;
  query: string;
  onWindowChange(minutes: RecoveryWindowMinutes): void;
  onRetry(): void;
  onResumeInTerminal(item: RecoveryItem): Promise<boolean>;
  onCopyText(text: string): Promise<boolean>;
  onInspectProject(projectId: number): void;
  onSetItemTriage(sessionId: number, status: RecoveryTriageStatus | null): void;
  onClearTriage(): void;
  onClearFilters(): void;
}

const WINDOW_OPTIONS: readonly RecoveryWindowMinutes[] = [30, 120, 1440];

export function RecoveryView({
  snapshot,
  loading,
  refreshing,
  error,
  windowMinutes,
  triage,
  toolFilter,
  query,
  onWindowChange,
  onRetry,
  onResumeInTerminal,
  onCopyText,
  onInspectProject,
  onSetItemTriage,
  onClearTriage,
  onClearFilters,
}: RecoveryViewProps) {
  const { t } = useTranslation();
  const locale = currentLocale();
  const [tab, setTab] = useState<RecoveryFilterTab>("pending");
  const [busyResumeId, setBusyResumeId] = useState<number | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const [lastChange, setLastChange] = useState<RecoveryItem | null>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const tabRef = useRef<HTMLDivElement>(null);
  const timer = useRef<number | undefined>(undefined);
  const panelId = useId();
  useEffect(() => () => window.clearTimeout(timer.current), []);
  useEffect(() => {
    setConfirmReset(false);
  }, [query, toolFilter, windowMinutes, tab]);
  const normalizedQuery = query.trim().toLocaleLowerCase(locale);

  const categorized = useMemo(() => {
    const items = snapshot?.items ?? [];
    const matchesFilters = (item: RecoveryItem) => {
      if (toolFilter !== "all" && item.tool !== toolFilter) return false;
      if (!normalizedQuery) return true;
      const haystack = [
        item.projectName,
        item.projectPath,
        item.projectClient ?? "",
        item.gitBranch ?? "",
        item.lastUserPrompt ?? "",
        item.stateSummary ?? "",
        item.blockedReason ?? "",
        ...item.openItems,
        ...item.nextSteps,
        item.externalSessionId ?? "",
      ]
        .join(" ")
        .toLocaleLowerCase(locale);
      return normalizedQuery
        .split(/\s+/)
        .every((token) => haystack.includes(token));
    };

    const filtered = items.filter(matchesFilters);
    const pending: RecoveryItem[] = [];
    const restarted: RecoveryItem[] = [];
    const resolved: RecoveryItem[] = [];

    for (const item of filtered) {
      const status = triage[String(item.sessionId)];
      if (status === "resumed" || status === "dismissed") {
        resolved.push(item);
      } else if (item.signal === "restarted") {
        restarted.push(item);
      } else if (isActionableInterruptedItem(item)) {
        pending.push(item);
      }
    }

    return { filtered, pending, restarted, resolved };
  }, [locale, normalizedQuery, snapshot?.items, toolFilter, triage]);

  const visibleItems = useMemo(() => {
    switch (tab) {
      case "pending":
        return categorized.pending;
      case "restarted":
        return categorized.restarted;
      case "resolved":
        return categorized.resolved;
      case "all":
        return categorized.filtered;
    }
  }, [categorized, tab]);

  const displayedWindow =
    WINDOW_OPTIONS.find((minutes) => minutes === snapshot?.windowMinutes) ??
    windowMinutes;
  const filtered = toolFilter !== "all" || Boolean(normalizedQuery);
  const active =
    visibleItems.find((item) => item.sessionId === selectedId) ??
    visibleItems[0];
  const lastChanged =
    lastChange && triage[lastChange.sessionId] ? lastChange : null;
  const focusCurrent = () => {
    requestAnimationFrame(() => {
      const target =
        listRef.current?.querySelector<HTMLButtonElement>(
          '[aria-current="true"]',
        ) ??
        tabRef.current?.querySelector<HTMLButtonElement>(
          '[aria-selected="true"]',
        );
      target?.focus({ preventScroll: true });
      target?.scrollIntoView?.({ block: "nearest" });
    });
  };
  const changeTriage = (
    item: RecoveryItem,
    status: RecoveryTriageStatus | null,
  ) => {
    const index = visibleItems.indexOf(item);
    if (tab !== "all") {
      setSelectedId(
        (visibleItems[index + 1] ?? visibleItems[index - 1])?.sessionId ?? null,
      );
    }
    setLastChange(status ? item : null);
    onSetItemTriage(item.sessionId, status);
    focusCurrent();
  };
  const totalInterruptedPool =
    categorized.pending.length +
    categorized.restarted.length +
    categorized.resolved.length;
  const completedCount =
    categorized.restarted.length + categorized.resolved.length;
  const progressRatio =
    totalInterruptedPool > 0
      ? Math.round((completedCount / totalInterruptedPool) * 100)
      : 100;

  const markCopied = (key: string) => {
    setCopiedKey(key);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      setCopiedKey((current) => (current === key ? null : current));
    }, 1_800);
  };

  const handleCopyCommand = async (item: RecoveryItem) => {
    const ok = await onCopyText(buildResumeCommand(item));
    if (ok) markCopied(`cmd:${item.sessionId}`);
  };

  const handleCopyPrompt = async (item: RecoveryItem) => {
    const ok = await onCopyText(buildContinuationPrompt(item, locale));
    if (ok) markCopied(`prompt:${item.sessionId}`);
  };

  const handleCopyBatch = async () => {
    const targets = categorized.pending;
    if (targets.length === 0) return;
    const ok = await onCopyText(
      buildBatchRecoveryMarkdown(
        targets,
        snapshot?.bootTimeIso ?? null,
        locale,
      ),
    );
    if (ok) markCopied("batch");
  };

  const handleResume = async (item: RecoveryItem) => {
    setBusyResumeId(item.sessionId);
    try {
      const ok = await onResumeInTerminal(item);
      if (ok && item.signal !== "restarted") {
        changeTriage(item, "resumed");
      }
    } finally {
      setBusyResumeId((current) =>
        current === item.sessionId ? null : current,
      );
    }
  };

  if (loading && !snapshot) {
    return (
      <section
        className="recovery-view"
        aria-label={t("crashRecovery.ariaLabel")}
        aria-busy="true"
      >
        <div className="recovery-loading-card">
          <LifeBuoy aria-hidden="true" />
          <p>{t("crashRecovery.loading")}</p>
        </div>
      </section>
    );
  }

  if (error && !snapshot) {
    return (
      <section
        className="recovery-view"
        aria-label={t("crashRecovery.ariaLabel")}
      >
        <div className="state-screen" role="alert">
          <LifeBuoy aria-hidden="true" />
          <h2>{t("crashRecovery.loadErrorTitle")}</h2>
          <p>{t("crashRecovery.loadHelp")}</p>
          <button type="button" className="secondary-button" onClick={onRetry}>
            <RotateCcw aria-hidden="true" />
            {t("common.retry")}
          </button>
        </div>
      </section>
    );
  }

  return (
    <section
      className="recovery-view"
      aria-label={t("crashRecovery.ariaLabel")}
      aria-busy={refreshing}
    >
      {error && (
        <div className="recovery-inline" role="alert">
          <span>
            {t("crashRecovery.refreshFailed", {
              window: t(`crashRecovery.window.m${displayedWindow}`),
            })}
          </span>
          <button className="secondary-button" type="button" onClick={onRetry}>
            {t("common.retry")}
          </button>
        </div>
      )}
      <div className="recovery-summary-card">
        <div className="recovery-summary-top">
          <div className="recovery-boot-meta">
            <p className="recovery-boot-label">
              <Clock3 aria-hidden="true" />
              {snapshot?.bootTimeIso
                ? t("crashRecovery.bootTimeValue", {
                    time: formatDateTime(snapshot.bootTimeIso, locale),
                    relative: formatRelative(
                      snapshot.bootTimeIso,
                      new Date(),
                      locale,
                    ),
                  })
                : t("crashRecovery.bootTimeUnavailable")}
            </p>
            <p className="recovery-summary-subtitle">
              {filtered && totalInterruptedPool === 0
                ? t("crashRecovery.noFilteredTasks")
                : totalInterruptedPool > 0
                  ? t("crashRecovery.progressSummary", {
                      done: completedCount,
                      total: totalInterruptedPool,
                      pending: categorized.pending.length,
                    })
                  : t("crashRecovery.allClearSummary")}
            </p>
          </div>

          <div className="recovery-window-controls">
            <div
              className="segmented-control"
              role="group"
              aria-label={t("crashRecovery.windowLabel")}
            >
              {WINDOW_OPTIONS.map((minutes) => (
                <button
                  key={minutes}
                  type="button"
                  aria-pressed={
                    (error ? displayedWindow : windowMinutes) === minutes
                  }
                  onClick={() => onWindowChange(minutes)}
                >
                  {t(`crashRecovery.window.m${minutes}`)}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="secondary-button"
              disabled={categorized.pending.length === 0}
              onClick={() => void handleCopyBatch()}
            >
              {copiedKey === "batch" ? (
                <Check aria-hidden="true" />
              ) : (
                <ClipboardCopy aria-hidden="true" />
              )}
              {copiedKey === "batch"
                ? t("crashRecovery.batchCopied")
                : t("crashRecovery.copyBatch", {
                    count: categorized.pending.length,
                  })}
            </button>
          </div>
        </div>

        {totalInterruptedPool > 0 && (
          <div className="recovery-progress-row">
            <div
              className="recovery-progress-track"
              role="progressbar"
              aria-label={t("crashRecovery.progressBarLabel")}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={progressRatio}
            >
              <div
                className="recovery-progress-fill"
                style={{ width: `${progressRatio}%` }}
              />
            </div>
            <span className="recovery-progress-percent">{progressRatio}%</span>
          </div>
        )}
      </div>

      <div className="recovery-filter-bar">
        <div
          className="segmented-control"
          ref={tabRef}
          role="tablist"
          onKeyDown={(event) => {
            const tabs = Array.from(
              event.currentTarget.querySelectorAll("button"),
            );
            const index = tabs.indexOf(event.target as HTMLButtonElement);
            const next =
              event.key === "ArrowRight"
                ? (index + 1) % tabs.length
                : event.key === "ArrowLeft"
                  ? (index + tabs.length - 1) % tabs.length
                  : event.key === "Home"
                    ? 0
                    : event.key === "End"
                      ? tabs.length - 1
                      : -1;
            if (next < 0) return;
            event.preventDefault();
            tabs[next]?.focus();
            tabs[next]?.click();
          }}
          aria-label={t("crashRecovery.filterLabel")}
        >
          {(
            [
              ["pending", categorized.pending.length],
              ["restarted", categorized.restarted.length],
              ["resolved", categorized.resolved.length],
              ["all", categorized.filtered.length],
            ] as const
          ).map(([key, count]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={tab === key}
              id={panelId + key}
              aria-controls={panelId}
              tabIndex={tab === key ? 0 : -1}
              onClick={() => setTab(key)}
            >
              {t(`crashRecovery.tabs.${key}`, { count })}
            </button>
          ))}
        </div>

        {Object.keys(triage).length > 0 && (
          <button
            type="button"
            className="recovery-reset-button"
            aria-expanded={confirmReset}
            onClick={() => setConfirmReset(!confirmReset)}
          >
            <RotateCcw aria-hidden="true" />
            {t("crashRecovery.resetTriage")}
          </button>
        )}
      </div>
      {confirmReset ? (
        <div className="recovery-inline">
          <span>
            {t("crashRecovery.resetScope", {
              count: Object.keys(triage).length,
            })}
          </span>
          <button
            type="button"
            className="secondary-button"
            onClick={() => {
              setConfirmReset(false);
              setLastChange(null);
              onClearTriage();
              setTab("pending");
              focusCurrent();
            }}
          >
            {t("crashRecovery.resetAll")}
          </button>
          <button
            type="button"
            className="secondary-button"
            onClick={() => setConfirmReset(false)}
          >
            {t("common.cancel")}
          </button>
        </div>
      ) : (
        lastChanged && (
          <div className="recovery-inline" role="status">
            <span>
              {t("crashRecovery.processed", { name: lastChanged.projectName })}
            </span>
            <button
              type="button"
              className="secondary-button"
              onClick={() => {
                onSetItemTriage(lastChanged.sessionId, null);
                setSelectedId(lastChanged.sessionId);
                setTab(
                  isActionableInterruptedItem(lastChanged) ? "pending" : "all",
                );
                setLastChange(null);
                focusCurrent();
              }}
            >
              {t("crashRecovery.undoMark")}
            </button>
          </div>
        )
      )}
      <div role="tabpanel" id={panelId} aria-labelledby={panelId + tab}>
        {!active ? (
          <div className="state-screen recovery-empty-state">
            {filtered ? (
              <>
                <LifeBuoy aria-hidden="true" />
                <h2>{t("crashRecovery.filteredTitle")}</h2>
                <p>{t("crashRecovery.filteredHelp")}</p>
                {categorized.filtered.length > 0 && (
                  <button
                    type="button"
                    className="primary-button"
                    onClick={() => {
                      setTab("all");
                      focusCurrent();
                    }}
                  >
                    {t("crashRecovery.tabs.all", {
                      count: categorized.filtered.length,
                    })}
                  </button>
                )}
                <button
                  type="button"
                  className="secondary-button"
                  onClick={onClearFilters}
                >
                  {t("app.clearFilters")}
                </button>
              </>
            ) : (
              <>
                <CheckCircle2 aria-hidden="true" />
                <h2>{t(`crashRecovery.empty.${tab}.title`)}</h2>
                <p>{t(`crashRecovery.empty.${tab}.description`)}</p>
                {tab === "pending" && windowMinutes < 1440 ? (
                  <button
                    type="button"
                    className="secondary-button"
                    onClick={() => onWindowChange(1440)}
                  >
                    {t("crashRecovery.expandWindow")}
                  </button>
                ) : tab !== "all" && categorized.filtered.length > 0 ? (
                  <button
                    type="button"
                    className="secondary-button"
                    onClick={() => {
                      setTab("all");
                      focusCurrent();
                    }}
                  >
                    {t("crashRecovery.tabs.all", {
                      count: categorized.filtered.length,
                    })}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="secondary-button"
                    onClick={onRetry}
                  >
                    {t("app.refresh")}
                  </button>
                )}
              </>
            )}
          </div>
        ) : (
          <div className="recovery-split">
            <ul
              className="recovery-list"
              ref={listRef}
              aria-label={t("crashRecovery.listLabel", {
                count: visibleItems.length,
              })}
            >
              {visibleItems.map((entry, index) => {
                const current = entry.sessionId === active.sessionId;
                return (
                  <li key={entry.sessionId}>
                    <button
                      type="button"
                      tabIndex={current ? 0 : -1}
                      aria-current={current}
                      onClick={() => setSelectedId(entry.sessionId)}
                      onKeyDown={(event) => {
                        const next =
                          event.key === "ArrowDown"
                            ? index + 1
                            : event.key === "ArrowUp"
                              ? index - 1
                              : event.key === "Home"
                                ? 0
                                : event.key === "End"
                                  ? visibleItems.length - 1
                                  : null;
                        if (next === null) return;
                        event.preventDefault();
                        const target = visibleItems[next];
                        if (target) {
                          setSelectedId(target.sessionId);
                          focusCurrent();
                        }
                      }}
                    >
                      <span className="queue-meta" data-tool={entry.tool}>
                        {t(
                          entry.tool === "claude-code"
                            ? "common.claude"
                            : entry.tool === "codex"
                              ? "common.codex"
                              : "common.antigravity",
                        )}
                        <span>
                          {formatRelative(
                            entry.endedAt ?? entry.startedAt,
                            new Date(),
                            locale,
                          )}
                        </span>
                      </span>
                      <strong>{entry.projectName}</strong>
                      <span>
                        {entry.lastUserPrompt ||
                          entry.stateSummary ||
                          entry.projectPath}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
            <RecoveryDetails
              key={active.sessionId}
              item={active}
              triage={triage}
              busyResumeId={busyResumeId}
              copiedKey={copiedKey}
              onSetItemTriage={changeTriage}
              onInspectProject={onInspectProject}
              handleResume={handleResume}
              handleCopyCommand={handleCopyCommand}
              handleCopyPrompt={handleCopyPrompt}
            />
          </div>
        )}
      </div>
    </section>
  );
}

function RecoveryDetails({
  item,
  triage,
  busyResumeId,
  copiedKey,
  onSetItemTriage,
  onInspectProject,
  handleResume,
  handleCopyCommand,
  handleCopyPrompt,
}: {
  item: RecoveryItem;
  triage: RecoveryTriageMap;
  busyResumeId: number | null;
  copiedKey: string | null;
  onSetItemTriage(
    item: RecoveryItem,
    status: RecoveryTriageStatus | null,
  ): void;
  onInspectProject(projectId: number): void;
  handleResume(item: RecoveryItem): Promise<void>;
  handleCopyCommand(item: RecoveryItem): Promise<void>;
  handleCopyPrompt(item: RecoveryItem): Promise<void>;
}) {
  const { t } = useTranslation();
  const locale = currentLocale();
  const triageStatus = triage[String(item.sessionId)] ?? null;
  const resumeCmd = buildResumeCommand(item);
  const beforeBoot = formatBeforeBootDuration(item.secondsBeforeBoot, locale);
  const isBusy = busyResumeId === item.sessionId;
  const toolLabel =
    item.tool === "claude-code"
      ? t("common.claude")
      : item.tool === "codex"
        ? t("common.codex")
        : t("common.antigravity");
  const signalTone =
    triageStatus !== null
      ? "resolved"
      : item.signal === "restarted"
        ? "running"
        : item.signal === "in-flight"
          ? "attention"
          : item.signal === "pre-reboot"
            ? "stale"
            : "neutral";

  return (
    <article
      className="recovery-card"
      data-signal={item.signal}
      data-triage={triageStatus ?? "active"}
      data-testid={`recovery-card-${item.sessionId}`}
    >
      <div className="recovery-card-header">
        <div className="recovery-card-identity">
          <span className="recovery-tool-pill" data-tool={item.tool}>
            {toolLabel}
          </span>
          <h3 className="recovery-project-name">{item.projectName}</h3>
          {item.projectClient && (
            <span className="recovery-client-tag">{item.projectClient}</span>
          )}
          {item.gitBranch && (
            <span className="recovery-branch-tag">
              <GitBranch aria-hidden="true" />
              {item.gitBranch}
            </span>
          )}
        </div>

        <div className="recovery-card-badges">
          <span className="recovery-signal-pill" data-tone={signalTone}>
            {item.signal === "restarted"
              ? t("crashRecovery.signal.restarted", {
                  pid: item.livePid ?? "",
                })
              : (beforeBoot ?? t(`crashRecovery.signal.${item.signal}`))}
          </span>
          {item.inFlightReason && item.signal !== "restarted" && (
            <span className="recovery-reason-pill">
              {t(`crashRecovery.inFlight.${item.inFlightReason}`, {
                defaultValue: t("crashRecovery.inFlight.generic"),
              })}
            </span>
          )}
          {triageStatus ? (
            <button
              type="button"
              className="recovery-triage-btn"
              onClick={() => onSetItemTriage(item, null)}
            >
              <RotateCcw aria-hidden="true" />
              {t("crashRecovery.undoTriage")}
            </button>
          ) : (
            <>
              <button
                type="button"
                className="recovery-triage-btn"
                title={t("crashRecovery.markResumedHelp")}
                onClick={() => onSetItemTriage(item, "resumed")}
              >
                <Check aria-hidden="true" />
                {t("crashRecovery.markResumed")}
              </button>
              <button
                type="button"
                className="icon-button recovery-dismiss-btn"
                aria-label={t("crashRecovery.dismissItem", {
                  name: item.projectName,
                })}
                title={t("crashRecovery.dismissHelp")}
                onClick={() => onSetItemTriage(item, "dismissed")}
              >
                <X aria-hidden="true" />
              </button>
            </>
          )}
        </div>
      </div>

      <div className="recovery-path-row">
        <span className="recovery-path-text" title={item.projectPath}>
          <Folder aria-hidden="true" />
          {item.projectPath}
        </span>
        {item.externalSessionId && (
          <code className="recovery-session-id" title={item.externalSessionId}>
            {item.externalSessionId.slice(0, 12)}
          </code>
        )}
        {item.endedAt && (
          <span className="recovery-timestamp">
            {formatRelative(item.endedAt, new Date(), locale)}
          </span>
        )}
      </div>

      {!isValidExternalSessionId(item.externalSessionId) && (
        <p className="resume-warning">{t("crashRecovery.fallbackWarning")}</p>
      )}
      <div className="recovery-card-actions">
        <button
          type="button"
          className="primary-button"
          disabled={busyResumeId !== null}
          onClick={() => void handleResume(item)}
        >
          <Play aria-hidden="true" />
          {isBusy
            ? t("crashRecovery.resuming")
            : item.signal === "restarted"
              ? t("crashRecovery.openAnotherSession")
              : t("crashRecovery.resumeInTerminal")}
        </button>
        <button
          type="button"
          className="secondary-button"
          onClick={() => void handleCopyPrompt(item)}
        >
          {copiedKey === `prompt:${item.sessionId}` ? (
            <Check aria-hidden="true" />
          ) : (
            <ClipboardCopy aria-hidden="true" />
          )}
          {copiedKey === `prompt:${item.sessionId}`
            ? t("crashRecovery.promptCopied")
            : t("crashRecovery.copyContinuationPrompt")}
        </button>
        <button
          type="button"
          className="secondary-button"
          onClick={() => onInspectProject(item.projectId)}
        >
          <Eye aria-hidden="true" />
          {t("crashRecovery.inspectProject")}
        </button>
      </div>

      <div className="recovery-context-grid">
        <div className="recovery-context-box recovery-prompt-box">
          <p className="recovery-context-label">
            {t("crashRecovery.lastPromptLabel")}
          </p>
          <p className="recovery-context-body">
            {item.lastUserPrompt ?? t("crashRecovery.noPromptRecorded")}
          </p>
        </div>

        <div className="recovery-context-box">
          <p className="recovery-context-label">
            {t("crashRecovery.beforeCrashLabel")}
          </p>
          <p className="recovery-context-body">
            {item.stateSummary ?? t("crashRecovery.noSummaryYet")}
          </p>
          {item.blockedReason?.trim() && (
            <p className="resume-warning">
              <strong>{t("project.blocked")}</strong> {item.blockedReason}
            </p>
          )}
          {(item.openItems.length > 0 || item.nextSteps.length > 0) && (
            <ul className="recovery-next-list">
              {item.openItems.map((entry, index) => (
                <li key={`open:${index}`}>{entry}</li>
              ))}
              {item.nextSteps.map((entry, index) => (
                <li key={`next:${index}`}>{entry}</li>
              ))}
            </ul>
          )}
        </div>
      </div>

      <div className="recovery-command-strip">
        <TerminalSquare aria-hidden="true" />
        <code className="recovery-command-code">{resumeCmd}</code>
        <button
          type="button"
          className="secondary-button recovery-copy-cmd-btn"
          onClick={() => void handleCopyCommand(item)}
        >
          {copiedKey === `cmd:${item.sessionId}` ? (
            <Check aria-hidden="true" />
          ) : (
            <ClipboardCopy aria-hidden="true" />
          )}
          {copiedKey === `cmd:${item.sessionId}`
            ? t("crashRecovery.copiedShort")
            : t("crashRecovery.copyCommand")}
        </button>
      </div>
    </article>
  );
}

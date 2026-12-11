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
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { currentLocale } from "../i18n";
import {
  buildBatchRecoveryMarkdown,
  buildContinuationPrompt,
  buildResumeCommand,
  formatBeforeBootDuration,
  isActionableInterruptedItem,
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
}: RecoveryViewProps) {
  const { t } = useTranslation();
  const locale = currentLocale();
  const [tab, setTab] = useState<RecoveryFilterTab>("pending");
  const [busyResumeId, setBusyResumeId] = useState<number | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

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
        item.externalSessionId ?? "",
      ]
        .join(" ")
        .toLocaleLowerCase(locale);
      return haystack.includes(normalizedQuery);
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
    window.setTimeout(() => {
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
    const targets =
      categorized.pending.length > 0
        ? categorized.pending
        : categorized.filtered;
    if (targets.length === 0) return;
    const ok = await onCopyText(
      buildBatchRecoveryMarkdown(targets, snapshot?.bootTimeIso ?? null, locale),
    );
    if (ok) markCopied("batch");
  };

  const handleResume = async (item: RecoveryItem) => {
    setBusyResumeId(item.sessionId);
    try {
      const ok = await onResumeInTerminal(item);
      if (ok && item.signal !== "restarted") {
        onSetItemTriage(item.sessionId, "resumed");
      }
    } finally {
      setBusyResumeId((current) => (current === item.sessionId ? null : current));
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
      <section className="recovery-view" aria-label={t("crashRecovery.ariaLabel")}>
        <div className="state-screen" role="alert">
          <LifeBuoy aria-hidden="true" />
          <h2>{t("crashRecovery.loadErrorTitle")}</h2>
          <p>{error}</p>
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
              {totalInterruptedPool > 0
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
                  aria-pressed={windowMinutes === minutes}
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
                : t("crashRecovery.copyBatch", { count: categorized.pending.length })}
            </button>
          </div>
        </div>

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
      </div>

      <div className="recovery-filter-bar">
        <div
          className="segmented-control"
          role="tablist"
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
              aria-pressed={tab === key}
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
            onClick={onClearTriage}
          >
            <RotateCcw aria-hidden="true" />
            {t("crashRecovery.resetTriage")}
          </button>
        )}
      </div>

      {visibleItems.length === 0 ? (
        <div className="state-screen recovery-empty-state">
          <CheckCircle2 aria-hidden="true" />
          <h2>{t(`crashRecovery.empty.${tab}.title`)}</h2>
          <p>{t(`crashRecovery.empty.${tab}.description`)}</p>
          {tab === "pending" && windowMinutes < 1440 && (
            <button
              type="button"
              className="secondary-button"
              onClick={() => onWindowChange(1440)}
            >
              {t("crashRecovery.expandWindow")}
            </button>
          )}
        </div>
      ) : (
        <ul
          className="recovery-list"
          aria-label={t("crashRecovery.listLabel", { count: visibleItems.length })}
        >
          {visibleItems.map((item) => {
            const triageStatus = triage[String(item.sessionId)] ?? null;
            const resumeCmd = buildResumeCommand(item);
            const beforeBoot = formatBeforeBootDuration(
              item.secondsBeforeBoot,
              locale,
            );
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
              <li
                key={item.sessionId}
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
                      <span className="recovery-client-tag">
                        {item.projectClient}
                      </span>
                    )}
                    {item.gitBranch && (
                      <span className="recovery-branch-tag">
                        <GitBranch aria-hidden="true" />
                        {item.gitBranch}
                      </span>
                    )}
                  </div>

                  <div className="recovery-card-badges">
                    <span
                      className="recovery-signal-pill"
                      data-tone={signalTone}
                    >
                      {item.signal === "restarted"
                        ? t("crashRecovery.signal.restarted", {
                            pid: item.livePid ?? "",
                          })
                        : beforeBoot ??
                          t(`crashRecovery.signal.${item.signal}`)}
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
                        onClick={() => onSetItemTriage(item.sessionId, null)}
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
                          onClick={() =>
                            onSetItemTriage(item.sessionId, "resumed")
                          }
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
                          onClick={() =>
                            onSetItemTriage(item.sessionId, "dismissed")
                          }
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
                    <code className="recovery-session-id">
                      {item.externalSessionId.slice(0, 12)}
                    </code>
                  )}
                  {item.endedAt && (
                    <span className="recovery-timestamp">
                      {formatRelative(item.endedAt, new Date(), locale)}
                    </span>
                  )}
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
                    {(item.openItems.length > 0 ||
                      item.nextSteps.length > 0) && (
                      <ul className="recovery-next-list">
                        {item.openItems.slice(0, 2).map((entry) => (
                          <li key={`open:${entry}`}>{entry}</li>
                        ))}
                        {item.nextSteps.slice(0, 2).map((entry) => (
                          <li key={`next:${entry}`}>{entry}</li>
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

                <div className="recovery-card-actions">
                  <button
                    type="button"
                    className="primary-button"
                    disabled={isBusy}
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
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

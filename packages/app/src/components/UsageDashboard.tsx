import type { TFunction } from "i18next";
import { AlertTriangle, RotateCcw } from "lucide-react";
import type { CSSProperties } from "react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { currentLocale } from "../i18n";
import { formatDateTime, formatRelative } from "../lib/time";
import type {
  AccountEvidenceSource,
  AccountOverviewSnapshot,
  AccountSourceState,
  AgentTool,
  LocalAccountProfile,
  LocalToolUsage,
  LocalToolUsageSource,
  LocalToolUsageState,
  LocalUsageTool,
  UsageDashboardBucket,
  UsageDashboardSnapshot,
} from "../types";

type UsageToolFilter = "all" | AgentTool;
type UsageRange = 7 | 30;

interface UsageDashboardProps {
  snapshot: UsageDashboardSnapshot | null;
  error: string | null;
  refreshing: boolean;
  accountSnapshot?: AccountOverviewSnapshot | null;
  accountError?: string | null;
  accountRefreshing?: boolean;
  toolFilter: UsageToolFilter;
  onRetry(): void;
  onRetryAccounts?(): void;
}

interface DailyUsage {
  day: string;
  totalTokens: number;
  codexTokens: number;
  antigravityTokens: number;
  claudeTokens: number;
  knownTotalSessions: number;
  observedTools: Set<AgentTool>;
}

interface UsageAggregate {
  indexedSessions: number;
  observedSessions: number;
  knownTotalSessions: number;
  completeSessions: number;
  partialSessions: number;
  totalTokens: number;
  inputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
}

export function UsageDashboard({
  snapshot,
  error,
  refreshing,
  accountSnapshot = null,
  accountError = null,
  accountRefreshing = false,
  toolFilter,
  onRetry,
  onRetryAccounts,
}: UsageDashboardProps) {
  const { t } = useTranslation();
  const [range, setRange] = useState<UsageRange>(7);
  const view = useMemo(
    () => buildUsageView(snapshot, range, toolFilter),
    [range, snapshot, toolFilter],
  );
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const selectedDay = view.days.find((day) => day.day === selectedDate)
    ?? view.days.find((day) => day.totalTokens === view.maximumDailyTokens)
    ?? view.days.find((day) => day.observedTools.size > 0) ?? view.days[0];
  const retryAccounts = onRetryAccounts ?? onRetry;
  const supported = Boolean(snapshot?.supported);
  const hasMetrics =
    supported &&
    view.aggregate.indexedSessions > 0 &&
    view.aggregate.knownTotalSessions > 0;

  return (
    <section
      className="usage-dashboard"
      aria-label={t("usageDashboard.ariaLabel")}
      aria-busy={refreshing || undefined}
    >
      {!snapshot && !error ? (
        <UsageDashboardLoading />
      ) : !snapshot && error ? (
        <section className="usage-dashboard-state" role="alert">
          <AlertTriangle aria-hidden="true" />
          <h2>{t("usageDashboard.errorTitle")}</h2>
          <p>{t("usageDashboard.errorDescription")}</p>
          <button className="secondary-button" type="button" onClick={onRetry}>
            <RotateCcw aria-hidden="true" />
            {t("common.retry")}
          </button>
        </section>
      ) : !supported ? (
        <section className="usage-dashboard-state">
          <h2>{t("usageDashboard.unsupportedTitle")}</h2>
          <p>{t("usageDashboard.unsupportedDescription")}</p>
        </section>
      ) : (
        <>
          <div className="usage-dashboard-toolbar">
            <p>{t("usageDashboard.observedSource")}</p>
            <div
              className="segmented-control usage-range-control"
              role="group"
              aria-label={t("usageDashboard.rangeLabel")}
            >
              {([7, 30] as const).map((days) => (
                <button
                  key={days}
                  type="button"
                  aria-pressed={range === days}
                  onClick={() => setRange(days)}
                >
                  {t("usageDashboard.rangeDays", { count: days })}
                </button>
              ))}
            </div>
          </div>

          {view.aggregate.indexedSessions === 0 ? (
            toolFilter === "antigravity" ? (
              <UsageDashboardAntigravityNotice />
            ) : (
              <UsageDashboardEmpty filtered={toolFilter !== "all"} />
            )
          ) : view.aggregate.knownTotalSessions === 0 ? (
            <UsageDashboardNoTotals indexed={view.aggregate.indexedSessions} />
          ) : (
            <dl className="usage-summary-grid">
              <UsageMetric
                label={t("usageDashboard.observedTokens")}
                value={formatCompact(view.aggregate.totalTokens)}
                exact={t("usageDashboard.exactTokens", {
                  value: formatExact(view.aggregate.totalTokens),
                })}
              />
              <UsageMetric
                label={t("usageDashboard.trackedSessions")}
                value={formatExact(view.aggregate.knownTotalSessions)}
                exact={t("usageDashboard.trackedSessionsExact", {
                  known: formatExact(view.aggregate.knownTotalSessions),
                  indexed: formatExact(view.aggregate.indexedSessions),
                })}
              />
              <UsageMetric
                label={t("usageDashboard.activeDays")}
                value={formatExact(view.activeDays)}
                exact={t("usageDashboard.activeDaysExact", {
                  active: formatExact(view.activeDays),
                  range,
                })}
              />
              <UsageMetric
                label={t("usageDashboard.metadataCoverage")}
                value={formatPercent(
                  view.aggregate.knownTotalSessions /
                    view.aggregate.indexedSessions,
                )}
                exact={t("usageDashboard.coverageExact", {
                  known: formatExact(view.aggregate.knownTotalSessions),
                  indexed: formatExact(view.aggregate.indexedSessions),
                })}
              />
            </dl>
          )}
        </>
      )}

      {hasMetrics && (
        <>
          <section className="usage-trend-panel" aria-labelledby="usage-trend-title">
            <header className="usage-section-header">
              <div>
                <h2 id="usage-trend-title">{t("usageDashboard.dailyTrend")}</h2>
                <p>{t("usageDashboard.dailyTrendDescription")}</p>
              </div>
              {toolFilter === "all" && (
                <ul className="usage-legend" role="list">
                  <li data-tool="codex">{t("common.codex")}</li>
                  <li data-tool="antigravity">{t("common.antigravity")}</li>
                  <li data-tool="claude-code">{t("common.claude")}</li>
                </ul>
              )}
            </header>
            <ol
              className="usage-chart"
              role="list"
              aria-label={t("usageDashboard.chartAria", { range })}
              data-range={range}
            >
              {view.days.map((day, index) => (
                <UsageDayBar
                  key={day.day}
                  day={day}
                  maximum={view.maximumDailyTokens}
                  selected={day === selectedDay}
                  onSelect={() => setSelectedDate(day.day)}
                  showLabel={
                    range === 7 || index % 5 === 0 || index === view.days.length - 1
                  }
                />
              ))}
            </ol>
            {selectedDay && (
              <div className="usage-day-detail" role="status" aria-atomic="true">
                <time dateTime={selectedDay.day}>{formatDayLong(selectedDay.day)}</time>
                <strong>{selectedDay.observedTools.size ? `${formatExact(selectedDay.totalTokens)} ${t("usage.tokens")}` : t("usageDashboard.noDay")}</strong>
                {toolFilter === "all" && (
                  <>
                    <span data-tool="codex">{t("common.codex")} {selectedDay.observedTools.has("codex") ? formatExact(selectedDay.codexTokens) : "—"}</span>
                    <span data-tool="antigravity">{t("common.antigravity")} {selectedDay.observedTools.has("antigravity") ? formatExact(selectedDay.antigravityTokens) : "—"}</span>
                    <span data-tool="claude-code">{t("common.claude")} {selectedDay.observedTools.has("claude-code") ? formatExact(selectedDay.claudeTokens) : "—"}</span>
                  </>
                )}
              </div>
            )}
          </section>

          <div className="usage-detail-grid">
            <section aria-labelledby="usage-models-title">
              <header className="usage-section-header">
                <div>
                  <h2 id="usage-models-title">{t("usageDashboard.topModels")}</h2>
                  <p>{t("usageDashboard.topModelsDescription")}</p>
                </div>
              </header>
              <ol className="usage-model-list" role="list">
                {view.models.map((model) => (
                  <li key={`${model.tool}:${model.model ?? "unknown"}`}>
                    <div>
                      <strong>{model.model ?? t("usage.modelUnavailable")}</strong>
                      <span>{toolName(model.tool)}</span>
                    </div>
                    <div className="usage-model-value">
                      <strong title={formatExact(model.totalTokens)}>
                        {formatCompact(model.totalTokens)}
                      </strong>
                      <span
                        aria-hidden="true"
                        data-tool={model.tool}
                        style={
                          {
                            "--usage-model-share": `${Math.max(
                              2,
                              (model.totalTokens /
                                Math.max(view.models[0]?.totalTokens ?? 0, 1)) *
                                100,
                            )}%`,
                          } as CSSProperties
                        }
                      />
                    </div>
                  </li>
                ))}
              </ol>
            </section>

            <section aria-labelledby="usage-mix-title">
              <header className="usage-section-header">
                <div>
                  <h2 id="usage-mix-title">{t("usageDashboard.tokenEvidence")}</h2>
                  <p>{t("usageDashboard.tokenEvidenceDescription")}</p>
                </div>
              </header>
              <dl className="usage-token-list">
                <UsageTokenRow
                  label={t("usage.input")}
                  value={view.aggregate.inputTokens}
                />
                <UsageTokenRow
                  label={t("usage.output")}
                  value={view.aggregate.outputTokens}
                />
                <UsageTokenRow
                  label={t("usageDashboard.cacheRead")}
                  value={view.aggregate.cacheReadInputTokens}
                />
                <UsageTokenRow
                  label={t("usageDashboard.cacheCreation")}
                  value={view.aggregate.cacheCreationInputTokens}
                />
                <UsageTokenRow
                  label={t("usage.reasoning")}
                  value={view.aggregate.reasoningOutputTokens}
                />
              </dl>
            </section>
          </div>

          <aside className="usage-coverage-note" role="note">
            <strong>{t("usageDashboard.coverageTitle")}</strong>
            <p>
              {t("usageDashboard.coverageDescription", {
                known: formatExact(view.aggregate.knownTotalSessions),
                observed: formatExact(view.aggregate.observedSessions),
                indexed: formatExact(view.aggregate.indexedSessions),
                partial: formatExact(view.aggregate.partialSessions),
              })}
            </p>
          </aside>
        </>
      )}

      {supported && (
        <p className="usage-method-note">{t("usageDashboard.methodNote")}</p>
      )}

      <LocalToolUsageSection
        snapshot={accountSnapshot}
        error={accountError}
        refreshing={accountRefreshing}
        toolFilter={toolFilter}
        onRetry={retryAccounts}
      />

      <AccountOverviewSection
        snapshot={accountSnapshot}
        error={accountError}
        refreshing={accountRefreshing}
        toolFilter={toolFilter}
        onRetry={retryAccounts}
      />
    </section>
  );
}

function LocalToolUsageSection({
  snapshot,
  error,
  refreshing,
  toolFilter,
  onRetry,
}: {
  snapshot: AccountOverviewSnapshot | null;
  error: string | null;
  refreshing: boolean;
  toolFilter: UsageToolFilter;
  onRetry(): void;
}) {
  const { t } = useTranslation();
  const observations = (snapshot?.localToolUsage30d ?? []).filter(
    (observation) => toolFilter === "all" || (
      toolFilter === "antigravity" && observation.tool === "gemini-antigravity"
    ),
  );

  return (
    <section
      className="usage-account-panel usage-local-tool-panel"
      aria-labelledby="usage-local-tools-title"
      aria-busy={refreshing}
    >
      <header className="usage-section-header usage-account-header">
        <div>
          <h2 id="usage-local-tools-title">
            {t("usageDashboard.localToolsTitle")}
          </h2>
          <p>{t("usageDashboard.localToolsDescription")}</p>
        </div>
        <span className="usage-account-source-state">
          {t("usageDashboard.localToolsRange")}
        </span>
      </header>

      {!snapshot && !error ? (
        <div
          className="usage-account-loading"
          aria-label={t("usageDashboard.localToolsLoading")}
        >
          {[0, 1, 2, 3].map((row) => <span key={row} />)}
        </div>
      ) : !snapshot && error ? (
        <div className="usage-account-message" role="alert">
          <strong>{t("usageDashboard.localToolsErrorTitle")}</strong>
          <p>{t("usageDashboard.localToolsErrorDescription")}</p>
          <button className="secondary-button" type="button" onClick={onRetry}>
            <RotateCcw aria-hidden="true" />
            {t("common.retry")}
          </button>
        </div>
      ) : toolFilter === "codex" || toolFilter === "claude-code" ? (
        <div className="usage-account-message">
          <strong>{t("usageDashboard.localToolsFilteredTitle")}</strong>
          <p>{t("usageDashboard.localToolsFilteredDescription")}</p>
        </div>
      ) : observations.length === 0 ? (
        <div className="usage-account-message">
          <strong>{t("usageDashboard.localToolsEmptyTitle")}</strong>
          <p>{t("usageDashboard.localToolsEmptyDescription")}</p>
        </div>
      ) : (
        <div
          className="usage-account-table"
          role="group"
          aria-label={t("usageDashboard.localToolsAriaLabel")}
        >
          <div className="usage-account-columns" aria-hidden="true">
            <span>{t("usageDashboard.localToolAgent")}</span>
            <span>{t("usageDashboard.localToolSource")}</span>
            <span>{t("usageDashboard.localToolTokens")}</span>
            <span>{t("usageDashboard.localToolCoverage")}</span>
          </div>
          <ul className="usage-account-list" role="list">
            {observations.map((observation) => (
              <LocalToolUsageRow
                key={observation.tool}
                observation={observation}
                observedAt={snapshot?.loadedAtEpochSeconds ?? 0}
              />
            ))}
          </ul>
        </div>
      )}

      <p className="usage-account-partial">
        {t("usageDashboard.localToolsMethodNote")}
      </p>
    </section>
  );
}

function LocalToolUsageRow({
  observation,
  observedAt,
}: {
  observation: LocalToolUsage;
  observedAt: number;
}) {
  const { t } = useTranslation();
  const modelNames = observation.models
    .map((model) => model.model)
    .filter((model): model is string => Boolean(model));
  const modelLabel = modelNames.length > 0
    ? modelNames.slice(0, 2).join(", ")
    : t("usage.modelUnavailable");
  const lastUsedIso = observation.lastActivityAtEpochSeconds
    ? new Date(observation.lastActivityAtEpochSeconds * 1_000).toISOString()
    : null;
  const observedAtDate = new Date(observedAt * 1_000);

  return (
    <li data-state={observation.state}>
      <div className="usage-account-identity">
        <div className="usage-account-meta-line">
          <span>{t("usageDashboard.localEvidence")}</span>
          <strong data-state={observation.state}>
            {localToolStateLabel(observation.state, t)}
          </strong>
        </div>
        <strong>{localToolName(observation.tool, t)}</strong>
        <span title={modelLabel}>{modelLabel}</span>
      </div>

      <div className="usage-account-profiles">
        <strong>{localToolSourceLabel(observation.source, t)}</strong>
        <span>{localToolSourceDetail(observation.source, t)}</span>
      </div>

      <div className="usage-account-activity">
        {observation.totalTokens === null ? (
          <span>{t("usageDashboard.localTokensUnavailable")}</span>
        ) : (
          <>
            <strong
              title={t("usageDashboard.localTokensExact", {
                tool: localToolName(observation.tool, t),
                tokens: formatExact(observation.totalTokens),
              })}
            >
              {formatCompact(observation.totalTokens)}
            </strong>
            <span>
              {observation.requestCount > 0
                ? t("usageDashboard.requests", {
                    value: formatExact(observation.requestCount),
                  })
                : t("usageDashboard.localObservedSessions", {
                    value: formatExact(observation.observedSessions),
                  })}
            </span>
          </>
        )}
      </div>

      <div className="usage-account-last-used">
        <strong>
          {localToolCoverageLabel(observation, t)}
        </strong>
        {lastUsedIso ? (
          <time dateTime={lastUsedIso} title={formatDateTime(lastUsedIso)}>
            {formatRelative(lastUsedIso, observedAtDate)}
          </time>
        ) : (
          <span>{t("usageDashboard.localNoActivity")}</span>
        )}
      </div>
    </li>
  );
}

function localToolName(
  tool: LocalUsageTool,
  t: TFunction,
): string {
  if (tool === "grok") return t("usageDashboard.localGrok");
  if (tool === "deepseek") return t("usageDashboard.localDeepseek");
  if (tool === "muse") return t("usageDashboard.localMuse");
  return t("usageDashboard.localAntigravity");
}

function localToolStateLabel(
  state: LocalToolUsageState,
  t: TFunction,
): string {
  if (state === "available") return t("usageDashboard.localStateAvailable");
  if (state === "partial") return t("usageDashboard.localStatePartial");
  if (state === "metadata-unavailable") {
    return t("usageDashboard.localStateMetadataUnavailable");
  }
  if (state === "unreadable") return t("usageDashboard.localStateUnreadable");
  return t("usageDashboard.localStateMissing");
}

function localToolSourceLabel(
  source: LocalToolUsageSource,
  t: TFunction,
): string {
  if (source === "cc-switch") return t("usageDashboard.ccSwitchSource");
  if (source === "grok-native") return t("usageDashboard.localSourceGrok");
  if (source === "deepseek-native") return t("usageDashboard.localSourceDeepseek");
  if (source === "muse-native") return t("usageDashboard.localSourceMuse");
  return t("usageDashboard.localSourceAntigravity");
}

function localToolSourceDetail(
  source: LocalToolUsageSource,
  t: TFunction,
): string {
  return source === "cc-switch"
    ? t("usageDashboard.localSourceProxyDetail")
    : t("usageDashboard.localSourceNativeDetail");
}

function localToolCoverageLabel(
  observation: LocalToolUsage,
  t: TFunction,
): string {
  if (observation.state === "metadata-unavailable") {
    return t("usageDashboard.localCoverageUnavailable", {
      indexed: formatExact(observation.indexedSessions),
    });
  }
  if (observation.state === "missing") {
    return t("usageDashboard.localCoverageMissing");
  }
  if (observation.state === "unreadable") {
    return t("usageDashboard.localCoverageUnreadable");
  }
  return t("usageDashboard.localCoverageExact", {
    observed: formatExact(observation.observedSessions),
    indexed: formatExact(observation.indexedSessions),
  });
}

function AccountOverviewSection({
  snapshot,
  error,
  refreshing,
  toolFilter,
  onRetry,
}: {
  snapshot: AccountOverviewSnapshot | null;
  error: string | null;
  refreshing: boolean;
  toolFilter: UsageToolFilter;
  onRetry(): void;
}) {
  const { t } = useTranslation();
  const profiles = (snapshot?.profiles ?? []).filter(
    (profile) => toolFilter === "all" || profile.tool === toolFilter,
  );
  const unattributedActivity = (snapshot?.unattributedActivity30d ?? []).filter(
    (observation) =>
      toolFilter === "all" || observation.tool === toolFilter,
  );
  const sourceState = snapshot?.sourceStatus.ccSwitch ?? null;
  const sourceStatusLabel = snapshot
    ? accountSourceStatus(
        sourceState,
        snapshot.sourceStatus.ccSwitchSchemaVersion,
        t,
      )
    : null;
  const nativePartial = snapshot
    ? [
        snapshot.sourceStatus.nativeCodex,
        snapshot.sourceStatus.nativeClaude,
      ].some((state) => state === "unreadable")
    : false;

  return (
    <section
      className="usage-account-panel"
      aria-labelledby="usage-accounts-title"
      aria-busy={refreshing}
    >
      <header className="usage-section-header usage-account-header">
        <div>
          <h2 id="usage-accounts-title">{t("usageDashboard.accountsTitle")}</h2>
          <p>{t("usageDashboard.accountsDescription")}</p>
        </div>
        {snapshot && (
          <span
            className="usage-account-source-state"
            data-state={sourceState}
            title={sourceStatusLabel ?? undefined}
          >
            {sourceStatusLabel}
          </span>
        )}
      </header>

      {!snapshot && !error ? (
        <div
          className="usage-account-loading"
          aria-label={t("usageDashboard.accountsLoading")}
        >
          {[0, 1, 2, 3].map((row) => <span key={row} />)}
        </div>
      ) : !snapshot && error ? (
        <div className="usage-account-message" role="alert">
          <strong>{t("usageDashboard.accountsErrorTitle")}</strong>
          <p>{t("usageDashboard.accountsErrorDescription")}</p>
          <button className="secondary-button" type="button" onClick={onRetry}>
            <RotateCcw aria-hidden="true" />
            {t("common.retry")}
          </button>
        </div>
      ) : profiles.length === 0 ? (
        <div className="usage-account-message">
          <strong>{t("usageDashboard.accountsEmptyTitle")}</strong>
          <p>
            {toolFilter === "all"
              ? t("usageDashboard.accountsEmptyDescription")
              : t("usageDashboard.accountsFilteredEmptyDescription")}
          </p>
        </div>
      ) : (
        <div
          className="usage-account-table"
          role="group"
          aria-label={t("usageDashboard.accountsAriaLabel")}
        >
          <div className="usage-account-columns" aria-hidden="true">
            <span>{t("usageDashboard.accountIdentity")}</span>
            <span>{t("usageDashboard.accountProfiles")}</span>
            <span>{t("usageDashboard.accountActivity")}</span>
            <span>{t("usageDashboard.accountLastActivity")}</span>
          </div>
          <ul className="usage-account-list" role="list">
            {profiles.map((profile) => (
              <AccountProfileRow
                key={profile.id}
                profile={profile}
                observedAt={snapshot?.loadedAtEpochSeconds ?? 0}
              />
            ))}
          </ul>
        </div>
      )}

      {unattributedActivity.length > 0 && (
        <aside className="usage-account-unattributed" role="note">
          <div>
            <strong>{t("usageDashboard.unattributedActivityTitle")}</strong>
            <p>{t("usageDashboard.unattributedActivityDescription")}</p>
          </div>
          <dl>
            {unattributedActivity.map((observation) => (
              <div key={observation.tool}>
                <dt>{toolName(observation.tool)}</dt>
                <dd>
                  <strong
                    title={t("usageDashboard.unattributedActivityExact", {
                      tool: toolName(observation.tool),
                      tokens: formatExact(observation.activity.totalTokens),
                      requests: formatExact(observation.activity.requestCount),
                    })}
                  >
                    {formatCompact(observation.activity.totalTokens)}
                  </strong>
                  <span>
                    {t("usageDashboard.requests", {
                      value: formatExact(observation.activity.requestCount),
                    })}
                  </span>
                </dd>
              </div>
            ))}
          </dl>
        </aside>
      )}

      {(nativePartial || (snapshot && error)) && (
        <p className="usage-account-partial" role="note">
          {snapshot && error
            ? t("usageDashboard.accountsErrorDescription")
            : t("usageDashboard.sourcePartial")}
        </p>
      )}
    </section>
  );
}

function AccountProfileRow({
  profile,
  observedAt,
}: {
  profile: LocalAccountProfile;
  observedAt: number;
}) {
  const { t } = useTranslation();
  const tool = toolName(profile.tool);
  const identity =
    profile.displayName ??
    profile.email ??
    profile.profileNames[0] ??
    t(
      profile.kind === "account"
        ? "usageDashboard.accountFallback"
        : "usageDashboard.profileFallback",
      { tool },
    );
  const secondaryIdentity =
    profile.email && profile.email !== identity ? profile.email : null;
  const planOrganization = profile.plan && profile.organization
    ? t("usageDashboard.planAndOrganization", {
        plan: profile.plan,
        organization: profile.organization,
      })
    : profile.plan ?? profile.organization;
  const activeLabel = profile.activeNative && profile.activeInCcSwitch
    ? t("usageDashboard.active")
    : profile.activeInCcSwitch
      ? t("usageDashboard.ccSwitchActive")
      : profile.activeNative
        ? t("usageDashboard.nativeActive")
        : null;
  const activity = profile.activity30d;
  const lastUsedIso = activity?.lastUsedAtEpochSeconds
    ? new Date(activity.lastUsedAtEpochSeconds * 1_000).toISOString()
    : null;
  const observedAtDate = new Date(observedAt * 1_000);

  return (
    <li>
      <div className="usage-account-identity">
        <div className="usage-account-meta-line">
          <span data-tool={profile.tool}>{tool}</span>
          <span>
            {t(
              profile.kind === "account"
                ? "usageDashboard.accountKind"
                : "usageDashboard.profileKind",
            )}
          </span>
          {activeLabel && <strong>{activeLabel}</strong>}
        </div>
        <strong title={identity}>{identity}</strong>
        {secondaryIdentity && <span title={secondaryIdentity}>{secondaryIdentity}</span>}
        {planOrganization && <span title={planOrganization}>{planOrganization}</span>}
      </div>

      <div className="usage-account-profiles">
        <strong>{accountSourceLabel(profile.source, t)}</strong>
        {profile.profileNames.length > 0 && (
          <span title={profile.profileNames.join(", ")}>
            {t("usageDashboard.profileList", {
              profiles: profile.profileNames.join(", "),
            })}
          </span>
        )}
      </div>

      <div className="usage-account-activity">
        {activity ? (
          <>
            <strong
              title={t("usageDashboard.observedActivityExact", {
                tokens: formatExact(activity.totalTokens),
                requests: formatExact(activity.requestCount),
              })}
            >
              {formatCompact(activity.totalTokens)}
            </strong>
            <span>
              {t("usageDashboard.requests", {
                value: formatExact(activity.requestCount),
              })}
            </span>
          </>
        ) : (
          <span>{t("usageDashboard.activityNotAvailable")}</span>
        )}
      </div>

      <div className="usage-account-last-used">
        {lastUsedIso ? (
          <time dateTime={lastUsedIso} title={formatDateTime(lastUsedIso)}>
            {formatRelative(lastUsedIso, observedAtDate)}
          </time>
        ) : (
          <span>{t("usageDashboard.noAttributedActivity")}</span>
        )}
      </div>
    </li>
  );
}

function accountSourceLabel(
  source: AccountEvidenceSource,
  t: TFunction,
): string {
  if (source === "native") return t("usageDashboard.nativeSource");
  if (source === "cc-switch") return t("usageDashboard.ccSwitchSource");
  return t("usageDashboard.combinedSource");
}

function accountSourceStatus(
  state: AccountSourceState | null,
  schemaVersion: number | null,
  t: TFunction,
): string {
  if (state === "available") {
    return schemaVersion === null
      ? t("usageDashboard.sourceAvailableUnknownVersion")
      : t("usageDashboard.sourceAvailable", { version: schemaVersion });
  }
  if (state === "unreadable") return t("usageDashboard.sourceUnreadable");
  if (state === "incompatible") return t("usageDashboard.sourceIncompatible");
  return t("usageDashboard.sourceMissing");
}

function UsageMetric({
  label,
  value,
  exact,
}: {
  label: string;
  value: string;
  exact: string;
}) {
  return (
    <div title={exact} aria-label={`${label}: ${exact}`}>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}

function UsageDayBar({
  day,
  maximum,
  showLabel,
  selected,
  onSelect,
}: {
  selected: boolean;
  onSelect(): void;
  day: DailyUsage;
  maximum: number;
  showLabel: boolean;
}) {
  const { t } = useTranslation();
  const label = day.observedTools.size ? t("usageDashboard.dayAria", {
    date: formatDayLong(day.day),
    total: formatExact(day.totalTokens),
    codex: day.observedTools.has("codex") ? formatExact(day.codexTokens) : "—",
    antigravity: day.observedTools.has("antigravity") ? formatExact(day.antigravityTokens) : "—",
    claude: day.observedTools.has("claude-code") ? formatExact(day.claudeTokens) : "—",
    sessions: formatExact(day.knownTotalSessions),
  }) : `${formatDayLong(day.day)} · ${t("usageDashboard.noDay")}`;
  return (
    <li className="usage-bar-column">
      <button
        type="button"
        aria-label={label}
        aria-pressed={selected}
        tabIndex={selected ? 0 : -1}
        onClick={onSelect}
        onKeyDown={(event) => {
          const row = event.currentTarget.closest("li");
          const target = event.key === "ArrowRight" ? row?.nextElementSibling
            : event.key === "ArrowLeft" ? row?.previousElementSibling
            : event.key === "Home" ? row?.parentElement?.firstElementChild
            : event.key === "End" ? row?.parentElement?.lastElementChild : null;
          if (!target) return;
          event.preventDefault();
          const button = target.querySelector("button");
          button?.focus();
          button?.click();
        }}
      >
      <span className="usage-bar-track" aria-hidden="true">
        {day.codexTokens > 0 && (
          <span
            data-tool="codex"
            style={barHeight(day.codexTokens, maximum)}
          />
        )}
        {day.antigravityTokens > 0 && (
          <span
            data-tool="antigravity"
            style={barHeight(day.antigravityTokens, maximum)}
          />
        )}
        {day.claudeTokens > 0 && (
          <span
            data-tool="claude-code"
            style={barHeight(day.claudeTokens, maximum)}
          />
        )}
      </span>
      <span className="usage-day-label" data-visible={showLabel} aria-hidden="true">
        {formatDayShort(day.day)}
      </span>
      </button>
    </li>
  );
}

function UsageTokenRow({ label, value }: { label: string; value: number }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd title={formatExact(value)}>{formatCompact(value)}</dd>
    </div>
  );
}

function UsageDashboardEmpty({ filtered }: { filtered: boolean }) {
  const { t } = useTranslation();
  return (
    <div className="usage-dashboard-empty">
      <h2>{t("usageDashboard.emptyTitle")}</h2>
      <p>
        {filtered
          ? t("usageDashboard.emptyFilteredDescription")
          : t("usageDashboard.emptyDescription")}
      </p>
    </div>
  );
}

function UsageDashboardAntigravityNotice() {
  const { t } = useTranslation();
  return (
    <div className="usage-dashboard-empty">
      <h2>{t("usageDashboard.antigravityNoticeTitle")}</h2>
      <p>{t("usageDashboard.antigravityNoticeDescription")}</p>
    </div>
  );
}

function UsageDashboardNoTotals({ indexed }: { indexed: number }) {
  const { t } = useTranslation();
  return (
    <div className="usage-dashboard-empty">
      <h2>{t("usageDashboard.noTotalsTitle")}</h2>
      <p>{t("usageDashboard.noTotalsDescription", { count: indexed })}</p>
    </div>
  );
}

function UsageDashboardLoading() {
  const { t } = useTranslation();
  return (
    <section
      className="usage-dashboard-loading"
      aria-label={t("usageDashboard.loading")}
      aria-busy="true"
    >
      <div className="summary-skeleton"><span /><span /></div>
      <div className="usage-loading-metrics">
        {[0, 1, 2, 3].map((item) => <span key={item} />)}
      </div>
      <div className="usage-loading-chart" />
    </section>
  );
}

function buildUsageView(
  snapshot: UsageDashboardSnapshot | null,
  range: UsageRange,
  toolFilter: UsageToolFilter,
) {
  const endDay = localDay(snapshot?.loadedAt ?? new Date().toISOString());
  const days = enumerateDays(endDay, range);
  const startDay = days[0] ?? endDay;
  const buckets = (snapshot?.buckets ?? []).filter(
    (bucket) =>
      bucket.day >= startDay &&
      bucket.day <= endDay &&
      (toolFilter === "all" || bucket.tool === toolFilter),
  );
  const aggregate = sumBuckets(buckets);
  const byDay = new Map<string, DailyUsage>(
    days.map((day) => [
      day,
      {
        day,
        totalTokens: 0,
        codexTokens: 0,
        antigravityTokens: 0,
        claudeTokens: 0,
        knownTotalSessions: 0,
        observedTools: new Set<AgentTool>(),
      },
    ]),
  );
  for (const bucket of buckets) {
    const day = byDay.get(bucket.day);
    if (!day) continue;
    if (bucket.knownTotalSessions > 0 || bucket.totalTokens > 0) day.observedTools.add(bucket.tool);
    day.totalTokens += bucket.totalTokens;
    day.knownTotalSessions += bucket.knownTotalSessions;
    if (bucket.tool === "codex") day.codexTokens += bucket.totalTokens;
    else if (bucket.tool === "antigravity") {
      day.antigravityTokens += bucket.totalTokens;
    } else if (bucket.tool === "claude-code") {
      day.claudeTokens += bucket.totalTokens;
    }
  }
  const modelMap = new Map<
    string,
    { tool: AgentTool; model: string | null; totalTokens: number }
  >();
  for (const bucket of buckets) {
    if (bucket.observedSessions === 0 && bucket.totalTokens === 0) continue;
    const key = `${bucket.tool}:${bucket.model ?? "unknown"}`;
    const current = modelMap.get(key) ?? {
      tool: bucket.tool,
      model: bucket.model,
      totalTokens: 0,
    };
    current.totalTokens += bucket.totalTokens;
    modelMap.set(key, current);
  }
  const daily = [...byDay.values()];
  return {
    aggregate,
    days: daily,
    activeDays: daily.filter((day) => day.totalTokens > 0).length,
    maximumDailyTokens: Math.max(...daily.map((day) => day.totalTokens), 1),
    models: [...modelMap.values()]
      .sort((a, b) => b.totalTokens - a.totalTokens)
      .slice(0, 8),
  };
}

function sumBuckets(buckets: UsageDashboardBucket[]): UsageAggregate {
  return buckets.reduce<UsageAggregate>(
    (sum, bucket) => ({
      indexedSessions: sum.indexedSessions + bucket.indexedSessions,
      observedSessions: sum.observedSessions + bucket.observedSessions,
      knownTotalSessions: sum.knownTotalSessions + bucket.knownTotalSessions,
      completeSessions: sum.completeSessions + bucket.completeSessions,
      partialSessions: sum.partialSessions + bucket.partialSessions,
      totalTokens: sum.totalTokens + bucket.totalTokens,
      inputTokens: sum.inputTokens + bucket.inputTokens,
      cacheReadInputTokens:
        sum.cacheReadInputTokens + bucket.cacheReadInputTokens,
      cacheCreationInputTokens:
        sum.cacheCreationInputTokens + bucket.cacheCreationInputTokens,
      outputTokens: sum.outputTokens + bucket.outputTokens,
      reasoningOutputTokens:
        sum.reasoningOutputTokens + bucket.reasoningOutputTokens,
    }),
    {
      indexedSessions: 0,
      observedSessions: 0,
      knownTotalSessions: 0,
      completeSessions: 0,
      partialSessions: 0,
      totalTokens: 0,
      inputTokens: 0,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
    },
  );
}

function enumerateDays(endDay: string, count: number): string[] {
  const end = new Date(`${endDay}T12:00:00`);
  return Array.from({ length: count }, (_, index) => {
    const date = new Date(end);
    date.setDate(end.getDate() - (count - index - 1));
    return localDay(date.toISOString());
  });
}

function localDay(iso: string): string {
  const date = new Date(iso);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function barHeight(value: number, maximum: number): CSSProperties {
  return {
    "--usage-bar-height": `${(value / maximum) * 100}%`,
  } as CSSProperties;
}

const compactNumberFormats = new Map<string, Intl.NumberFormat>();
const exactNumberFormats = new Map<string, Intl.NumberFormat>();
const percentNumberFormats = new Map<string, Intl.NumberFormat>();
const dayShortFormats = new Map<string, Intl.DateTimeFormat>();
const dayLongFormats = new Map<string, Intl.DateTimeFormat>();

function getCachedFormat<T>(
  cache: Map<string, T>,
  locale: string,
  create: (locale: string) => T,
): T {
  let formatter = cache.get(locale);
  if (!formatter) {
    formatter = create(locale);
    cache.set(locale, formatter);
  }
  return formatter;
}

function formatCompact(value: number): string {
  return getCachedFormat(
    compactNumberFormats,
    currentLocale(),
    (locale) =>
      new Intl.NumberFormat(locale, {
        notation: "compact",
        maximumFractionDigits: 1,
      }),
  ).format(value);
}

function formatExact(value: number): string {
  return getCachedFormat(
    exactNumberFormats,
    currentLocale(),
    (locale) => new Intl.NumberFormat(locale),
  ).format(value);
}

function formatPercent(value: number): string {
  return getCachedFormat(
    percentNumberFormats,
    currentLocale(),
    (locale) =>
      new Intl.NumberFormat(locale, {
        style: "percent",
        maximumFractionDigits: 0,
      }),
  ).format(value);
}

function formatDayShort(day: string): string {
  return getCachedFormat(
    dayShortFormats,
    currentLocale(),
    (locale) =>
      new Intl.DateTimeFormat(locale, {
        month: "numeric",
        day: "numeric",
      }),
  ).format(new Date(`${day}T12:00:00`));
}

function formatDayLong(day: string): string {
  return getCachedFormat(
    dayLongFormats,
    currentLocale(),
    (locale) =>
      new Intl.DateTimeFormat(locale, {
        month: "long",
        day: "numeric",
      }),
  ).format(new Date(`${day}T12:00:00`));
}

function toolName(tool: AgentTool): string {
  return tool === "antigravity" ? "Antigravity CLI" : tool === "codex" ? "Codex" : "Claude";
}

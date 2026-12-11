import type { TFunction } from "i18next";
import {
  Activity,
  Archive,
  BarChart3,
  BriefcaseBusiness,
  CircleAlert,
  Clock3,
  Database,
  FolderKanban,
  LayoutDashboard,
  LifeBuoy,
  Pin,
  Settings,
} from "lucide-react";
import { memo, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { projectStatus } from "../lib/project-status";
import type {
  Project,
  RuntimeStatus,
  SidebarSelection,
} from "../types";

interface SidebarProps {
  projects: Project[];
  selection: SidebarSelection;
  visible: boolean;
  runtimeStatus: RuntimeStatus | null;
  runtimeError: string | null;
  pendingRecoveryCount?: number;
  onSelect(selection: SidebarSelection): void;
}

export const Sidebar = memo(function Sidebar({
  projects,
  selection,
  visible,
  runtimeStatus,
  runtimeError,
  pendingRecoveryCount = 0,
  onSelect,
}: SidebarProps) {
  const { t } = useTranslation();
  const counts = useMemo(() => {
    let visibleCount = 0;
    let attentionCount = 0;
    let runningCount = 0;
    let pinnedCount = 0;
    let internalCount = 0;
    let hiddenCount = 0;
    const clientCounts = new Map<string, number>();

    for (const project of projects) {
      if (project.client) {
        const current = clientCounts.get(project.client) ?? 0;
        clientCounts.set(project.client, project.hidden ? current : current + 1);
      }
      if (project.hidden) {
        hiddenCount += 1;
        continue;
      }
      visibleCount += 1;
      if (projectStatus(project) === "attention") attentionCount += 1;
      if (project.liveStatus !== null) runningCount += 1;
      if (project.pinned) pinnedCount += 1;
      if (!project.client) internalCount += 1;
    }

    const clients = [...clientCounts.keys()].sort((a, b) => a.localeCompare(b));
    return {
      visibleCount,
      attentionCount,
      runningCount,
      pinnedCount,
      internalCount,
      hiddenCount,
      clients,
      clientCounts,
    };
  }, [projects]);

  const healthLabel = sourceHealthLabel(runtimeStatus, runtimeError, t);
  let shortcut = 1;

  return (
    <aside
      className="sidebar handoff-sidebar"
      aria-label={t("sidebar.ariaLabel")}
      hidden={!visible}
    >
      <nav className="sidebar-nav" aria-label={t("sidebar.navigationLabel")}>
        <p className="sidebar-section-label">{t("sidebar.handoff")}</p>
        <SidebarItem
          active={selection.kind === "all"}
          icon={<LayoutDashboard />}
          label={t("sidebar.overview")}
          count={counts.visibleCount}
          shortcut={shortcut++}
          onClick={() => onSelect({ kind: "all" })}
        />
        <SidebarItem
          active={selection.kind === "usage"}
          icon={<BarChart3 />}
          label={t("sidebar.usage")}
          onClick={() => onSelect({ kind: "usage" })}
        />
        <SidebarItem
          active={selection.kind === "attention"}
          icon={<CircleAlert />}
          label={t("sidebar.attention")}
          count={counts.attentionCount}
          shortcut={shortcut++}
          onClick={() => onSelect({ kind: "attention" })}
        />
        <SidebarItem
          active={selection.kind === "running"}
          icon={<Activity />}
          label={t("sidebar.running")}
          count={counts.runningCount}
          shortcut={shortcut++}
          onClick={() => onSelect({ kind: "running" })}
        />
        <SidebarItem
          active={selection.kind === "recovery"}
          icon={<LifeBuoy />}
          label={t("sidebar.recovery")}
          countLabel={t("crashRecovery.listLabel", { count: pendingRecoveryCount })}
          count={pendingRecoveryCount > 0 ? pendingRecoveryCount : undefined}
          onClick={() => onSelect({ kind: "recovery" })}
        />
        <SidebarItem
          active={selection.kind === "recent"}
          icon={<Clock3 />}
          label={t("sidebar.recent")}
          count={counts.visibleCount}
          shortcut={shortcut++}
          onClick={() => onSelect({ kind: "recent" })}
        />
        <SidebarItem
          active={selection.kind === "pinned"}
          icon={<Pin />}
          label={t("sidebar.pinned")}
          count={counts.pinnedCount}
          shortcut={shortcut++}
          onClick={() => onSelect({ kind: "pinned" })}
        />

        {counts.clients.length > 0 && (
          <>
            <p className="sidebar-section-label">{t("common.clients")}</p>
            {counts.clients.map((client) => (
              <SidebarItem
                key={client}
                active={
                  selection.kind === "client" && selection.value === client
                }
                icon={<BriefcaseBusiness />}
                label={client}
                count={counts.clientCounts.get(client) ?? 0}
                shortcut={shortcut++}
                onClick={() => onSelect({ kind: "client", value: client })}
              />
            ))}
          </>
        )}

        <p className="sidebar-section-label">{t("common.workspace")}</p>
        <SidebarItem
          active={selection.kind === "internal"}
          icon={<FolderKanban />}
          label={t("common.internal")}
          count={counts.internalCount}
          shortcut={shortcut++}
          onClick={() => onSelect({ kind: "internal" })}
        />
        <SidebarItem
          active={selection.kind === "hidden"}
          icon={<Archive />}
          label={t("common.hidden")}
          count={counts.hiddenCount}
          shortcut={shortcut++}
          onClick={() => onSelect({ kind: "hidden" })}
        />
        <SidebarItem
          active={selection.kind === "settings"}
          icon={<Settings />}
          label={t("sidebar.settings")}
          keyboardShortcut="Meta+,"
          title="⌘,"
          onClick={() => onSelect({ kind: "settings" })}
        />
      </nav>

      <button
        className="source-status-link"
        type="button"
        data-active={selection.kind === "sources"}
        aria-current={selection.kind === "sources" ? "page" : undefined}
        aria-label={`${t("sidebar.sources")}: ${healthLabel}`}
        aria-keyshortcuts={shortcut <= 9 ? `Meta+${shortcut}` : undefined}
        title={healthLabel}
        onClick={() => onSelect({ kind: "sources" })}
      >
        <span className="source-status-icon" aria-hidden="true">
          <Database />
          <span
            className="source-health-dot"
            data-state={sourceHealthState(runtimeStatus, runtimeError)}
          />
        </span>
        <span>
          <strong>{t("sidebar.sources")}</strong>
          <small>{healthLabel}</small>
        </span>
      </button>
    </aside>
  );
});

interface SidebarItemProps {
  active: boolean;
  icon: React.ReactNode;
  label: string;
  count?: number;
  countLabel?: string;
  shortcut?: number;
  keyboardShortcut?: string;
  title?: string;
  onClick(): void;
}

function SidebarItem({
  active,
  icon,
  label,
  count,
  countLabel,
  shortcut,
  keyboardShortcut,
  title,
  onClick,
}: SidebarItemProps) {
  const { t } = useTranslation();
  return (
    <button
      className="sidebar-item"
      data-active={active}
      type="button"
      aria-current={active ? "page" : undefined}
      aria-keyshortcuts={
        keyboardShortcut ??
        (shortcut !== undefined && shortcut <= 9
          ? `Meta+${shortcut}`
          : undefined)
      }
      title={
        title ??
        (shortcut !== undefined && shortcut <= 9
          ? `⌘${shortcut}`
          : undefined)
      }
      onClick={onClick}
    >
      <span className="sidebar-icon" aria-hidden="true">
        {icon}
      </span>
      <span>{label}</span>
      {count !== undefined && (
        <span
          className="sidebar-count"
          aria-label={countLabel ?? t("sidebar.projectCount", { count })}
        >
          {count}
        </span>
      )}
    </button>
  );
}

export function sidebarDestinations(projects: Project[]): SidebarSelection[] {
  return [
    { kind: "all" },
    { kind: "attention" },
    { kind: "running" },
    { kind: "recent" },
    { kind: "pinned" },
    ...clientNames(projects).map(
      (value): SidebarSelection => ({ kind: "client", value }),
    ),
    { kind: "internal" },
    { kind: "hidden" },
    { kind: "sources" },
  ];
}

function clientNames(projects: Project[]): string[] {
  return [
    ...new Set(
      projects
        .map((project) => project.client)
        .filter((client): client is string => Boolean(client)),
    ),
  ].sort((a, b) => a.localeCompare(b));
}

function sourceHealthState(
  status: RuntimeStatus | null,
  error: string | null,
): "ready" | "attention" | "checking" {
  if (error) return "attention";
  if (!status) return "checking";
  return status.databaseExists && status.daemon.running
    ? "ready"
    : "attention";
}

function sourceHealthLabel(
  status: RuntimeStatus | null,
  error: string | null,
  t: TFunction,
): string {
  if (error) return t("sidebar.sourceStatusError");
  if (!status) return t("sidebar.sourceStatusChecking");
  if (status.databaseExists && status.daemon.running) {
    return t("sidebar.sourceStatusReady");
  }
  if (status.databaseExists) return t("sidebar.sourceStatusDaemon");
  return t("sidebar.sourceStatusMissing");
}

import { AlertTriangle, ArrowUpRight, CircleAlert, Clock3, Filter, Rows2, Rows3, LifeBuoy, RefreshCw, RotateCcw, Search, X } from "lucide-react";
import type { TFunction } from "i18next";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { ActionNotice } from "./components/ActionNotice";
import { useInspectionHistory } from "./hooks/use-inspection-history";
import { useActionNotice } from "./hooks/use-action-notice";
import { DetailInspector } from "./components/DetailInspector";
import {
  EmptyProjects,
  Onboarding,
  RuntimeSetup,
  ScanProgress,
} from "./components/ExperienceStates";
import { BoundProjectRow, type ProjectRowActions } from "./components/ProjectRow";
import {
  DETAIL_CHUNK_RETRY_PROJECT_KEY,
  RetryableDetailBoundary,
} from "./components/RetryableDetailBoundary";
import { Sidebar, sidebarDestinations } from "./components/Sidebar";
import { Toolbar } from "./components/Toolbar";
import { createRepository } from "./data/repository";
import {
  reportRuntimeError,
  reportRuntimeMilestone,
} from "./data/runtime-diagnostics";
import { useDashboard } from "./hooks/use-dashboard";
import { useProgressiveList } from "./hooks/use-progressive-list";
import { useRuntimeStatus } from "./hooks/use-runtime-status";
import { useUsageDashboard } from "./hooks/use-usage-dashboard";
import { useAccountOverview } from "./hooks/use-account-overview";
import { useRecovery } from "./hooks/use-recovery";
import { currentLocale } from "./i18n";
import { buildRecap, buildSessionRecap } from "./lib/recap";
import {
  isProjectSortOrder,
  projectStatus,
  sortProjects,
} from "./lib/project-status";
import { matchProjectSearch } from "./lib/project-search";
import { formatTimeMedium } from "./lib/time";
import { runtimeNeedsAttention } from "./lib/runtime-health";
import {
  COMPACT_LAYOUT_MAX_WIDTH,
  readProjectSortPreference,
  readSidebarVisibility,
  readThemeMode,
  type ThemeMode,
  type ThemePreference,
  writeProjectSortPreference,
  writeSidebarVisibility,
  writeThemeMode,
} from "./lib/view-preferences";
import type {
  AgentTool,
  DashboardRepository,
  Project,
  ProjectDetail,
  RecoveryItem,
  Session,
  SidebarSelection,
} from "./types";

interface AppProps {
  repository?: DashboardRepository;
}

type ToolFilter = "all" | AgentTool;

const H4B_ROOT_FAULT_KEY = "debrief:h4b:root-render-once";
const H4B_DETAIL_FAULT_KEY = "debrief:h4b:detail-render-once";
const H4B_ROOT_RAW_SENTINEL = "H4B_ROOT_RENDER_RAW_SENTINEL";
const H4B_DETAIL_RAW_SENTINEL = "H4B_DETAIL_RENDER_RAW_SENTINEL";

const LazyUsageDashboard = lazy(() =>
  import("./components/UsageDashboard").then((module) => ({
    default: module.UsageDashboard,
  })),
);
const LazyRecoveryView = lazy(() =>
  import("./components/RecoveryView").then((module) => ({
    default: module.RecoveryView,
  })),
);
const LazyDataSourcesView = lazy(() =>
  import("./components/DataSourcesView").then((module) => ({
    default: module.DataSourcesView,
  })),
);
const LazySettingsView = lazy(() =>
  import("./components/SettingsView").then((module) => ({
    default: module.SettingsView,
  })),
);
const LazyCommandPalette = lazy(() =>
  import("./components/CommandPalette").then((module) => ({
    default: module.CommandPalette,
  })),
);

export default function App({ repository: suppliedRepository }: AppProps) {
  throwDemoRenderFaultOnce(
    "root-render-once",
    H4B_ROOT_FAULT_KEY,
    H4B_ROOT_RAW_SENTINEL,
  );
  const { t } = useTranslation();
  const forcedState = useMemo(() => demoStateFromUrl(), []);
  const forcedTheme = useMemo(() => demoThemeFromUrl(), []);
  const { repository, startupError } = useMemo(() => {
    if (suppliedRepository) {
      return { repository: suppliedRepository, startupError: null };
    }
    try {
      return { repository: createRepository(), startupError: null };
    } catch (error) {
      return {
        repository: null,
        startupError: error instanceof Error ? error.message : String(error),
      };
    }
  }, [suppliedRepository]);
  const dashboard = useDashboard(repository);
  const runtime = useRuntimeStatus(repository);
  const [selection, setSelection] = useState<SidebarSelection>({ kind: "all" });
  const usageDashboard = useUsageDashboard(
    repository,
    selection.kind === "usage",
  );
  const accountOverview = useAccountOverview(
    repository,
    selection.kind === "usage",
  );
  const recovery = useRecovery(repository);
  const [query, setQuery] = useState("");
  const [toolFilter, setToolFilter] = useState<ToolFilter>("all");
  const [sortOrder, setSortOrder] = useState(() =>
    readProjectSortPreference(window.localStorage),
  );
  const [dense, setDense] = useState(() => {
    try {
      return window.localStorage.getItem("debrief-project-density") === "compact";
    } catch {
      return false;
    }
  });
  const [sidebarVisible, setSidebarVisible] = useState(() =>
    readSidebarVisibility(window.localStorage),
  );
  const [compactLayout, setCompactLayout] = useState(
    () => window.innerWidth <= COMPACT_LAYOUT_MAX_WIDTH,
  );
  const [themeMode, setThemeMode] = useState<ThemeMode>(
    () => forcedTheme ?? readThemeMode(window.localStorage),
  );
  const [systemDark, setSystemDark] = useState<boolean>(
    () => systemPrefersDark(),
  );
  const theme: ThemePreference =
    themeMode === "system" ? (systemDark ? "dark" : "light") : themeMode;
  const [commandOpen, setCommandOpen] = useState(false);
  const [openMenuProjectId, setOpenMenuProjectId] = useState<number | null>(
    null,
  );
  const [focusedRowIndex, setFocusedRowIndex] = useState(0);
  const [showOnboarding, setShowOnboarding] = useState(
    () =>
      forcedState === "onboarding" ||
      (!suppliedRepository &&
        !isDemoMode() &&
        window.localStorage.getItem("debrief-onboarding-complete") !== "true"),
  );
  const [showScanProgress, setShowScanProgress] = useState(
    forcedState === "scanning",
  );
  const searchRef = useRef<HTMLInputElement>(null);
  const commandButtonRef = useRef<HTMLButtonElement>(null);
  const workspaceHeadingRef = useRef<HTMLHeadingElement>(null);
  const projectListRef = useRef<HTMLUListElement>(null);
  const restoreRowIndex = useRef(0);
  const firstPaintReported = useRef(false);
  const domCommitReported = useRef(false);
  const selectedProjectIdRef = useRef<number | null>(null);
  const selectionRef = useRef<SidebarSelection>(selection);
  const settingsReturnProjectIdRef = useRef<number | null>(null);
  const commandNavigationGenerationRef = useRef(0);
  selectedProjectIdRef.current = dashboard.selectedProjectId;
  selectionRef.current = selection;
  const notices = useActionNotice(
    JSON.stringify([selection, dashboard.selectedProjectId, query, toolFilter]),
    () => searchRef.current ?? commandButtonRef.current ?? workspaceHeadingRef.current,
  );
  const runAction = notices.run;

  const allProjects = dashboard.snapshot?.projects ?? [];
  const commandPaletteProjects = useMemo(
    () => sortProjects(allProjects, "activity-desc"),
    [allProjects],
  );
  const allProjectsRef = useRef(allProjects);
  const sortOrderRef = useRef(sortOrder);
  allProjectsRef.current = allProjects;
  sortOrderRef.current = sortOrder;
  const inspectionHistory = useInspectionHistory(repository, allProjects);
  const { begin: beginInspection, cancel: cancelInspection, displayed: inspectionDisplayed } = inspectionHistory;
  const confirmInspection = useCallback((id: number) => {
    if (selectedProjectIdRef.current === id) inspectionDisplayed(id);
  }, [inspectionDisplayed]);
  useEffect(() => {
    if (!dashboard.snapshot || dashboard.selectedProjectId !== null) return;
    const storedProjectId = window.sessionStorage.getItem(
      DETAIL_CHUNK_RETRY_PROJECT_KEY,
    );
    if (storedProjectId === null) return;
    window.sessionStorage.removeItem(DETAIL_CHUNK_RETRY_PROJECT_KEY);
    const projectId = Number(storedProjectId);
    if (
      !Number.isSafeInteger(projectId) ||
      !dashboard.snapshot.projects.some((project) => project.id === projectId)
    ) {
      return;
    }
    const ticket = beginInspection(projectId);
    void dashboard.selectProject(projectId).then(ticket.settle);
  }, [
    dashboard.selectProject,
    dashboard.selectedProjectId,
    dashboard.snapshot,
  ]);
  const effectiveSortOrder =
    selection.kind === "recent" ? "activity-desc" : sortOrder;
  const filteredProjectResults = useMemo(() => {
    const matched = allProjects.flatMap((project) => {
      if (!matchesSelection(project, selection)) return [];
      if (
        toolFilter !== "all" &&
        (selection.kind === "running"
          ? project.liveStatus?.tool
          : project.latestSession?.tool) !== toolFilter
      ) {
        return [];
      }
      const result = matchProjectSearch(
        project,
        query,
        currentLocale(),
        t("common.internal"),
      );
      return result ? [result] : [];
    });
    const matchesByProject = new Map(
      matched.map((result) => [result.project.id, result]),
    );
    return sortProjects(
      matched.map((result) => result.project),
      effectiveSortOrder,
    ).map((project) => matchesByProject.get(project.id)!);
  }, [
    allProjects,
    effectiveSortOrder,
    query,
    selection,
    t,
    toolFilter,
  ]);
  const filteredProjects = useMemo(
    () => filteredProjectResults.map((result) => result.project),
    [filteredProjectResults],
  );
  const filteredProjectsRef = useRef(filteredProjects);
  filteredProjectsRef.current = filteredProjects;
  const projectFiltersActive =
    query.trim().length > 0 || toolFilter !== "all";
  const projectListResetKey = `${selection.kind}:${
    selection.kind === "client" ? selection.value : ""
  }:${toolFilter}:${effectiveSortOrder}:${query}`;
  const { visibleCount, revealThrough } = useProgressiveList(
    filteredProjectResults.length,
    projectListResetKey,
  );
  const renderedProjectResults = useMemo(
    () => filteredProjectResults.slice(0, visibleCount),
    [filteredProjectResults, visibleCount],
  );
  const destinations = useMemo(
    () => sidebarDestinations(allProjects),
    [allProjects],
  );
  const counts = useMemo(() => {
    let attention = 0;
    let running = 0;
    let total = 0;
    for (const project of allProjects) {
      if (project.hidden) continue;
      total += 1;
      if (projectStatus(project) === "attention") attention += 1;
      if (project.liveStatus !== null) running += 1;
    }
    return { attention, running, total };
  }, [allProjects]);
  const priorityProject = useMemo(() => {
    if (selection.kind !== "all" || projectFiltersActive) return null;
    return commandPaletteProjects.find((project) => !project.hidden && projectStatus(project) === "attention")
      ?? commandPaletteProjects.find((project) => !project.hidden)
      ?? null;
  }, [commandPaletteProjects, projectFiltersActive, selection.kind]);
  const isSources = selection.kind === "sources";
  const isSettings = selection.kind === "settings";
  const isUsage = selection.kind === "usage";
  const isRecovery = selection.kind === "recovery";
  const detailVisible =
    !isSources &&
    !isSettings &&
    !isUsage &&
    !isRecovery &&
    dashboard.selectedProjectId !== null &&
    (dashboard.detail !== null ||
      dashboard.detailLoading ||
      dashboard.detailError !== null);
  const compactDetailVisible = compactLayout && detailVisible;
  const busySummaryId = dashboard.busy?.startsWith("summary:")
    ? Number(dashboard.busy.slice("summary:".length))
    : null;
  const effectiveSidebarVisible =
    sidebarVisible && !compactDetailVisible;

  const focusRow = useCallback((index: number) => {
    const list = projectListRef.current;
    if (!list) return;
    const rows =
      list.querySelectorAll<HTMLButtonElement>("[data-project-index]");
    if (rows.length === 0) return;
    const nextIndex = Math.max(0, Math.min(index, rows.length - 1));
    setFocusedRowIndex(nextIndex);
    rows[nextIndex]?.focus();
  }, []);

  const revealAndFocusRow = useCallback(
    (index: number) => {
      revealThrough(index);
      requestAnimationFrame(() => focusRow(index));
    },
    [focusRow, revealThrough],
  );

  const closeDetail = useCallback(async () => {
    cancelInspection();
    commandNavigationGenerationRef.current += 1;
    await dashboard.selectProject(null);
    revealThrough(restoreRowIndex.current);
    requestAnimationFrame(() => focusRow(restoreRowIndex.current));
  }, [dashboard.selectProject, focusRow, cancelInspection, revealThrough]);

  const copyRecap = useCallback(
    async (project: Project) => {
      if (!repository) return;
      await runAction("recap", `recap:${project.id}`, async (isCurrent) => {
        const detail = recapDetailIsCoherent(project, dashboard.detail)
          ? dashboard.detail
          : await repository.loadProjectDetail(project.id);
        if (!recapDetailIsCoherent(project, detail)) throw new Error("Incoherent recap detail");
        if (isCurrent()) await repository.copyRecap(buildRecap(project, detail.sessions));
      });
    },
    [dashboard.detail, repository, runAction],
  );

  const copySessionRecap = useCallback(
    async (project: Project, session: Session): Promise<boolean> => {
      if (!repository || session.projectId !== project.id) return false;
      return runAction("sessionRecap", `sessionRecap:${project.id}:${session.id}`, () =>
        repository.copyRecap(buildSessionRecap(project, session)));
    },
    [repository, runAction],
  );

  const openExternalLink = useCallback(
    (url: string) => {
      if (!repository) return;
      void runAction("externalLink", `externalLink:${url}`, () => repository.openExternalUrl(url));
    },
    [repository, runAction],
  );

  const toggleSidebar = useCallback(() => {
    if (compactDetailVisible) {
      setSidebarVisible(true);
      void closeDetail();
      return;
    }
    setSidebarVisible((visible) => !visible);
  }, [closeDetail, compactDetailVisible]);

  const refreshAll = useCallback(async () => {
    await Promise.all([
      dashboard.refresh(),
      runtime.refresh(),
      recovery.refresh(),
      isUsage ? usageDashboard.refresh() : Promise.resolve(true),
      isUsage ? accountOverview.refresh() : Promise.resolve(true),
    ]);
  }, [
    accountOverview.refresh,
    dashboard.refresh,
    isUsage,
    recovery.refresh,
    runtime.refresh,
    usageDashboard.refresh,
  ]);

  const resumeAgentInTerminal = useCallback(
    async (item: RecoveryItem): Promise<boolean> => {
      if (!repository) return false;
      return runAction("resumeAgent", `resumeAgent:${item.sessionId}`, async () => {
        if (!repository.resumeAgentInTerminal) throw new Error("Resume unavailable");
        await repository.resumeAgentInTerminal(item);
      });
    },
    [repository, runAction],
  );

  const copyRecoveryText = useCallback(
    async (text: string): Promise<boolean> => {
      if (!repository) return false;
      return runAction("recoveryCopy", `recoveryCopy:${text.length}`, () =>
        repository.copyRecap(text),
      );
    },
    [repository, runAction],
  );

  const inspectProjectFromRecovery = useCallback(
    (projectId: number) => {
      const target = allProjectsRef.current.find(
        (candidate) => candidate.id === projectId,
      );
      if (!target) return;
      const ticket = beginInspection(target.id);
      setSelection(target.hidden ? { kind: "hidden" } : { kind: "all" });
      setQuery("");
      setToolFilter("all");
      void dashboard.selectProject(target.id).then(ticket.settle);
    },
    [beginInspection, dashboard.selectProject],
  );

  const selectWorkspace = useCallback(
    (nextSelection: SidebarSelection) => {
      cancelInspection();
      setOpenMenuProjectId(null);
      const previousKind = selectionRef.current.kind;
      const nextKind = nextSelection.kind;
      const nextIsNonProject =
        nextKind === "usage" ||
        nextKind === "recovery" ||
        nextKind === "sources" ||
        nextKind === "settings";
      if (nextKind === "settings") {
        if (previousKind !== "settings") {
          settingsReturnProjectIdRef.current = selectedProjectIdRef.current;
        }
        if (selectedProjectIdRef.current !== null) {
          void dashboard.selectProject(null);
        }
      } else if (nextIsNonProject) {
        settingsReturnProjectIdRef.current = null;
        if (selectedProjectIdRef.current !== null) {
          void dashboard.selectProject(null);
        }
      } else if (
        previousKind === "settings" &&
        settingsReturnProjectIdRef.current !== null
      ) {
        const restoreId = settingsReturnProjectIdRef.current;
        settingsReturnProjectIdRef.current = null;
        void dashboard.selectProject(restoreId);
      }
      setSelection(nextSelection);
      setFocusedRowIndex(0);
    },
    [cancelInspection, dashboard.selectProject],
  );

  const handleQueryChange = useCallback((value: string) => {
    setQuery(value);
    if (
      value.trim().length > 0 &&
      (selectionRef.current.kind === "usage" ||
        selectionRef.current.kind === "sources" ||
        selectionRef.current.kind === "settings")
    ) {
      settingsReturnProjectIdRef.current = null;
      setSelection({ kind: "all" });
      setFocusedRowIndex(0);
    }
  }, []);

  const openCommand = useCallback(() => {
    cancelInspection();
    setOpenMenuProjectId(null);
    commandNavigationGenerationRef.current += 1;
    setCommandOpen(true);
  }, [cancelInspection]);

  const closeCommand = useCallback(() => {
    cancelInspection();
    commandNavigationGenerationRef.current += 1;
    setCommandOpen(false);
    requestAnimationFrame(() => commandButtonRef.current?.focus());
  }, [cancelInspection]);

  const selectCommandPage = useCallback(
    (nextSelection: SidebarSelection) => {
      const generation = commandNavigationGenerationRef.current + 1;
      commandNavigationGenerationRef.current = generation;
      selectWorkspace(nextSelection);
      setCommandOpen(false);
      requestAnimationFrame(() => {
        if (commandNavigationGenerationRef.current !== generation) return;
        if (navigationFocusNeedsFallback(commandButtonRef.current)) {
          workspaceHeadingRef.current?.focus();
        }
      });
    },
    [selectWorkspace],
  );

  const selectCommandProject = useCallback(
    (project: Project, historyIndex?: number) => {
      const ticket = beginInspection(project.id, historyIndex);
      const generation = commandNavigationGenerationRef.current + 1;
      commandNavigationGenerationRef.current = generation;
      settingsReturnProjectIdRef.current = null;
      setOpenMenuProjectId(null);
      setSelection(project.hidden ? { kind: "hidden" } : { kind: "all" });
      setQuery("");
      setToolFilter("all");
      setCommandOpen(false);
      const targetProjects = sortProjects(
        allProjectsRef.current.filter((candidate) =>
          project.hidden ? candidate.hidden : !candidate.hidden,
        ),
        sortOrderRef.current,
      );
      const targetIndex = targetProjects.findIndex(
        (candidate) => candidate.id === project.id,
      );
      if (targetIndex >= 0) {
        restoreRowIndex.current = targetIndex;
        setFocusedRowIndex(targetIndex);
      }
      requestAnimationFrame(() => {
        if (commandNavigationGenerationRef.current !== generation || !ticket.current()) { ticket.settle(); return; }
        if (navigationFocusNeedsFallback(commandButtonRef.current)) {
          commandButtonRef.current?.focus();
        }
        void dashboard.selectProject(project.id).then((loaded) => {
          ticket.settle();
          requestAnimationFrame(() => {
            if (
              commandNavigationGenerationRef.current !== generation || !ticket.current() ||
              selectedProjectIdRef.current !== project.id
            ) {
              return;
            }
            const trigger = commandButtonRef.current;
            if (!navigationFocusNeedsFallback(trigger)) return;
            const inspectorClose = loaded
              ? document.querySelector<HTMLButtonElement>(
                  ".handoff-inspector .inspector-close",
                )
              : null;
            (inspectorClose ?? trigger)?.focus();
          });
        });
      });
    },
    [dashboard.selectProject, beginInspection],
  );

  const navigateInspectionProject = useCallback(
    (project: Project, historyIndex: number) => {
      const ticket = beginInspection(project.id, historyIndex);
      const generation = commandNavigationGenerationRef.current + 1;
      commandNavigationGenerationRef.current = generation;
      setOpenMenuProjectId(null);
      setSelection((current) =>
        project.hidden && current.kind !== "hidden"
          ? { kind: "hidden" }
          : current,
      );
      const visibleIndex = filteredProjectsRef.current.findIndex(
        (candidate) => candidate.id === project.id,
      );
      if (visibleIndex >= 0) {
        restoreRowIndex.current = visibleIndex;
        setFocusedRowIndex(visibleIndex);
      }
      requestAnimationFrame(() => {
        if (
          commandNavigationGenerationRef.current !== generation ||
          !ticket.current()
        ) {
          ticket.settle();
          return;
        }
        void dashboard.selectProject(project.id).then(() => {
          ticket.settle();
        });
      });
    },
    [beginInspection, dashboard.selectProject],
  );

  const clearProjectFilters = useCallback(() => {
    setQuery("");
    setToolFilter("all");
    selectWorkspace({ kind: "all" });
    requestAnimationFrame(() => searchRef.current?.focus());
  }, [selectWorkspace]);
  const keyboardStateRef = useRef({
    commandOpen,
    isNonProjectView: isSources || isSettings || isUsage || isRecovery,
    selectedProjectId: dashboard.selectedProjectId,
    selectedProject: dashboard.detail?.project ?? null,
    detailVisible,
    projects: filteredProjects,
    focusedRowIndex,
    destinations,
  });
  keyboardStateRef.current = {
    commandOpen,
    isNonProjectView: isSources || isSettings || isUsage || isRecovery,
    selectedProjectId: dashboard.selectedProjectId,
    selectedProject: dashboard.detail?.project ?? null,
    detailVisible,
    projects: filteredProjects,
    focusedRowIndex,
    destinations,
  };

  useEffect(() => {
    writeSidebarVisibility(window.localStorage, sidebarVisible);
  }, [sidebarVisible]);

  useEffect(() => {
    writeProjectSortPreference(window.localStorage, sortOrder);
  }, [sortOrder]);

  useEffect(() => {
    const onResize = () =>
      setCompactLayout(
        window.innerWidth <= COMPACT_LAYOUT_MAX_WIDTH,
      );
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    if (!forcedTheme) {
      writeThemeMode(window.localStorage, themeMode);
    }
  }, [forcedTheme, theme, themeMode]);

  useEffect(() => {
    if (forcedTheme || typeof window.matchMedia !== "function") {
      return;
    }
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const syncTheme = () => setSystemDark(media.matches);
    media.addEventListener?.("change", syncTheme);
    return () => media.removeEventListener?.("change", syncTheme);
  }, [forcedTheme]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const key = event.key.toLocaleLowerCase();
      const shortcutState = keyboardStateRef.current;
      if (event.metaKey && event.shiftKey && key === "s") {
        event.preventDefault();
        toggleSidebar();
        return;
      }
      if (event.metaKey && key === "k") {
        event.preventDefault();
        if (shortcutState.commandOpen) closeCommand();
        else openCommand();
        return;
      }
      if (event.metaKey && key === "f") {
        event.preventDefault();
        if (shortcutState.commandOpen) setCommandOpen(false);
        requestAnimationFrame(() => searchRef.current?.focus());
        return;
      }
      if (event.metaKey && key === "r") {
        event.preventDefault();
        void refreshAll();
        return;
      }
      if (event.metaKey && event.key === ",") {
        event.preventDefault();
        if (shortcutState.commandOpen) setCommandOpen(false);
        selectWorkspace({ kind: "settings" });
        return;
      }
      if (event.metaKey && /^[1-9]$/.test(event.key)) {
        if (shortcutState.commandOpen) return;
        const destination =
          shortcutState.destinations[Number(event.key) - 1];
        if (destination) {
          event.preventDefault();
          selectWorkspace(destination);
        }
        return;
      }
      if (event.key === "Escape") {
        if (event.defaultPrevented) return;
        if (shortcutState.commandOpen) {
          event.preventDefault();
          closeCommand();
          return;
        }
        if (
          shortcutState.detailVisible &&
          shortcutState.selectedProjectId !== null
        ) {
          event.preventDefault();
          void closeDetail();
        }
        return;
      }
      if (event.metaKey && event.key === "Enter") {
        if (shortcutState.commandOpen || shortcutState.isNonProjectView) return;
        const selected = shortcutState.selectedProject;
        const focused =
          shortcutState.projects[shortcutState.focusedRowIndex];
        const project = selected ?? focused;
        if (project) {
          event.preventDefault();
          void copyRecap(project);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    closeCommand,
    closeDetail,
    copyRecap,
    openCommand,
    refreshAll,
    selectWorkspace,
    toggleSidebar,
  ]);

  useEffect(() => {
    if (focusedRowIndex < filteredProjects.length) return;
    setFocusedRowIndex(Math.max(0, filteredProjects.length - 1));
  }, [filteredProjects.length, focusedRowIndex]);

  const filteredProjectsLengthRef = useRef(filteredProjects.length);
  filteredProjectsLengthRef.current = filteredProjects.length;

  const projectRowActions = useMemo<ProjectRowActions>(
    () => ({
      onFocus: (index) => setFocusedRowIndex(index),
      onNavigate: (index, direction) => {
        if (direction === "first") focusRow(0);
        else if (direction === "last") {
          revealAndFocusRow(filteredProjectsLengthRef.current - 1);
        } else {
          revealAndFocusRow(index + (direction === "up" ? -1 : 1));
        }
      },
      onOpen: (projectId, index) => {
        restoreRowIndex.current = index;
        const ticket = beginInspection(projectId);
        void dashboard.selectProject(projectId).then(ticket.settle);
      },
      onTerminal: (project) =>
        void runAction("terminal", `terminal:${project.id}`, () =>
          repository!.openTerminal(project),
        ),
      onEditor: (project) =>
        void runAction("editor", `editor:${project.id}`, () =>
          repository!.openEditor(project),
        ),
      onVisualStudioCode: (project) =>
        void runAction(
          "visualStudioCode",
          `visualStudioCode:${project.id}`,
          () => repository!.openVisualStudioCode(project),
        ),
      onWarp: (project) =>
        void runAction("warp", `warp:${project.id}`, () =>
          repository!.openWarp(project),
        ),
      onCopyRecap: (project) => void copyRecap(project),
      onAcknowledge: (project) => {
        const summaryId = project.latestSession?.summary?.id;
        return summaryId
          ? dashboard.acknowledge(summaryId)
          : Promise.resolve(false);
      },
      onUpdate: (projectId, patch) => dashboard.updateProject(projectId, patch),
      onMenuOpenChange: (projectId, open) =>
        setOpenMenuProjectId((current) =>
          open ? projectId : current === projectId ? null : current,
        ),
    }),
    [
      beginInspection,
      copyRecap,
      dashboard.acknowledge,
      dashboard.selectProject,
      dashboard.updateProject,
      focusRow,
      repository,
      revealAndFocusRow,
      runAction,
    ],
  );

  useEffect(() => {
    if (!dashboard.snapshot || firstPaintReported.current || !repository) return;
    firstPaintReported.current = true;
    let painted = false;
    let outerFrame = 0;
    let innerFrame = 0;
    const fallback = window.setTimeout(() => {
      if (!painted) reportRuntimeMilestone("raf-unavailable");
    }, 250);
    outerFrame = requestAnimationFrame(() => {
      innerFrame = requestAnimationFrame(() => {
        painted = true;
        window.clearTimeout(fallback);
        void repository
          .reportFirstPaint()
          .then((elapsedMs) => {
            if (elapsedMs !== null) {
              console.info(
                JSON.stringify({
                  event: "debrief_first_data_paint",
                  elapsedMs,
                }),
              );
            }
          })
          .catch(reportRuntimeError);
      });
    });
    return () => {
      window.clearTimeout(fallback);
      cancelAnimationFrame(outerFrame);
      cancelAnimationFrame(innerFrame);
    };
  }, [dashboard.snapshot, repository]);

  useLayoutEffect(() => {
    if (!dashboard.snapshot || domCommitReported.current) return;
    domCommitReported.current = true;
    reportRuntimeMilestone("dom-commit");
  }, [dashboard.snapshot]);

  const error = startupError ?? dashboard.error;
  const title = selectionTitle(selection, t);

  if (showOnboarding) {
    return (
      <Onboarding
        runtimeStatus={runtime.status}
        runtimeBusy={runtime.actionBusy}
        runtimeError={runtime.serviceError}
        indexError={dashboard.error}
        onInstallDaemon={async () => {
          if (await runtime.install()) {
            void dashboard.refresh();
            void runAction("daemon", "daemon", async () => undefined);
          }
        }}
        onRetryRuntime={() => {
          void runtime.refresh();
        }}
        onStart={async () => {
          setShowOnboarding(false);
          setShowScanProgress(true);
          const loaded = await dashboard.refresh();
          setShowScanProgress(false);
          if (loaded) {
            window.localStorage.setItem("debrief-onboarding-complete", "true");
          } else {
            setShowOnboarding(true);
          }
        }}
      />
    );
  }

  if (showScanProgress) {
    return <ScanProgress />;
  }

  const refreshing = dashboard.refreshing ||
    (isUsage && (usageDashboard.refreshing || accountOverview.refreshing)) ||
    (isRecovery && (recovery.refreshing || recovery.loading));
  const noticeInShellRow =
    notices.notice !== null &&
    (notices.notice.severity === "error" || notices.notice.retried);

  return (
    <div
      className="app-shell handoff-shell"
      data-sidebar-visible={effectiveSidebarVisible}
      data-detail-visible={detailVisible}
      data-action-notice={noticeInShellRow}
    >
      <Toolbar
        recovery={isRecovery}
        query={query}
        sidebarVisible={effectiveSidebarVisible}
        theme={theme}
        searchRef={searchRef}
        commandButtonRef={commandButtonRef}
        onQueryChange={handleQueryChange}
        onToggleSidebar={toggleSidebar}
        onOpenCommand={openCommand}
        onToggleTheme={() =>
          setThemeMode(theme === "light" ? "dark" : "light")
        }
      />

      <Sidebar
        projects={allProjects}
        selection={selection}
        visible={effectiveSidebarVisible}
        runtimeStatus={runtime.status}
        runtimeError={runtime.serviceError}
        pendingRecoveryCount={recovery.counts.pending}
        onSelect={selectWorkspace}
      />

      {notices.notice && <ActionNotice notice={notices.notice} onDismiss={notices.dismiss} surfaceRef={notices.surfaceRef} />}
      <main
        className="workspace handoff-workspace"
        aria-busy={
          !dashboard.snapshot ||
          dashboard.revalidating ||
          (isUsage &&
            (usageDashboard.refreshing || accountOverview.refreshing)) ||
          (isRecovery && recovery.refreshing)
        }
      >
        <section className="handoff-content-header" data-view={selection.kind}>
          <div>
            <p className="eyebrow">
              <span className="handoff-context-label">
                {isSources
                  ? t("app.localDataPlane")
                  : isSettings
                    ? t("app.settingsPlane")
                    : isUsage
                      ? t("app.usagePlane")
                      : isRecovery
                        ? t("app.recoveryPlane")
                        : t("app.agentWorkspace")}
              </span>
              <span className="eyebrow-divider" aria-hidden="true">
                ·
              </span>
              <span className="handoff-index-status">
                {dashboard.snapshot
                  ? t("app.indexUpdated", {
                      time: formatTimeMedium(
                        dashboard.snapshot.loadedAt,
                        currentLocale(),
                      ),
                    })
                  : t("app.indexLoading")}
              </span>
            </p>
            <h1 ref={workspaceHeadingRef} tabIndex={-1}>
              {title}
            </h1>
            <p className={selection.kind === "all" || isRecovery ? "sr-only" : undefined}>{selectionDescription(selection, counts, t)}</p>
          </div>
          <div className="handoff-header-actions">
            {!isSources && !isSettings && (
              <div
                className="segmented-control"
                role="group"
                aria-label={t("app.toolFilter")}
              >
                {(
                  [
                    ["all", t("app.allTools")],
                    ["codex", t("common.codex")],
                    ["antigravity", t("common.antigravity")],
                    ["claude-code", t("common.claude")],
                  ] as const
                ).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={toolFilter === value}
                    onClick={() => setToolFilter(value)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}
            {!isSettings && (
              <button
                className="secondary-button refresh-button"
                type="button"
                disabled={refreshing}
                aria-keyshortcuts="Meta+R"
                onClick={() => void refreshAll()}
              >
                <RefreshCw className={refreshing ? "is-spinning" : ""} aria-hidden="true" />
                {refreshing ? t("app.refreshing") : t("app.refresh")}
                <kbd>⌘R</kbd>
              </button>
            )}
          </div>
        </section>

        {!isSources &&
          !isSettings &&
          !isUsage &&
          !isRecovery &&
          runtimeNeedsAttention(runtime.status, runtime.serviceError) && (
            <RuntimeSetup
              compact
              status={runtime.status}
              busy={runtime.actionBusy}
              error={runtime.serviceError}
              onInstall={async () => {
                if (await runtime.install()) {
                  void dashboard.refresh();
                  void runAction("daemon", "daemon", async () => undefined);
                }
              }}
              onRetry={() => {
                void runtime.refresh();
              }}
            />
          )}

        {isUsage ? (
          <Suspense key="usage" fallback={<LoadingList />}>
            <LazyUsageDashboard
              snapshot={usageDashboard.snapshot}
              error={usageDashboard.error}
              refreshing={usageDashboard.refreshing}
              accountSnapshot={accountOverview.snapshot}
              accountError={accountOverview.error}
              accountRefreshing={accountOverview.refreshing}
              toolFilter={toolFilter}
              onRetry={() => {
                void Promise.all([
                  usageDashboard.refresh(),
                  accountOverview.refresh(),
                ]);
              }}
              onRetryAccounts={() => {
                void accountOverview.refresh();
              }}
            />
          </Suspense>
        ) : isRecovery ? (
          <Suspense key="recovery" fallback={<LoadingList />}>
            <LazyRecoveryView
              snapshot={recovery.snapshot}
              loading={recovery.loading}
              refreshing={recovery.refreshing}
              error={recovery.error}
              windowMinutes={recovery.windowMinutes}
              triage={recovery.triage}
              toolFilter={toolFilter}
              query={query}
              onWindowChange={recovery.setWindowMinutes}
              onRetry={() => {
                void recovery.refresh();
              }}
              onResumeInTerminal={resumeAgentInTerminal}
              onCopyText={copyRecoveryText}
              onInspectProject={inspectProjectFromRecovery}
              onSetItemTriage={recovery.setItemTriage}
              onClearTriage={recovery.clearTriage}
              onClearFilters={() => {
                setQuery("");
                setToolFilter("all");
                searchRef.current?.focus();
              }}
            />
          </Suspense>
        ) : isSources ? (
          <Suspense key="sources" fallback={<LoadingList />}>
            <LazyDataSourcesView
              projects={allProjects}
              loadedAt={dashboard.snapshot?.loadedAt ?? null}
              runtimeStatus={runtime.status}
              serviceError={runtime.serviceError}
              privacyError={runtime.privacyError}
              runtimeBusy={runtime.actionBusy}
              onInstallDaemon={async () => {
                if (await runtime.install()) {
                  void dashboard.refresh();
                }
              }}
              onRetryStatus={() => {
                void runtime.refresh();
              }}
              onOpenPrivacySecurity={() => {
                void runtime.openPrivacySecurity();
              }}
            />
          </Suspense>
        ) : isSettings ? (
          <Suspense key="settings" fallback={<LoadingList />}>
            <LazySettingsView
              themeMode={themeMode}
              runtimeBusy={runtime.actionBusy}
              privacyError={runtime.privacyError}
              onThemeModeChange={setThemeMode}
              onOpenPrivacySecurity={() => {
                void runtime.openPrivacySecurity();
              }}
            />
          </Suspense>
        ) : error && !dashboard.snapshot ? (
          <div className="state-screen" role="alert">
            <AlertTriangle aria-hidden="true" />
            <h2>{t("app.loadErrorTitle")}</h2>
            <p>{error}</p>
            <button type="button" onClick={() => void dashboard.refresh()}>
              <RotateCcw aria-hidden="true" />
              {t("common.retry")}
            </button>
          </div>
        ) : !dashboard.snapshot ? (
          <LoadingList />
        ) : allProjects.length === 0 ? (
          <EmptyProjects />
        ) : (
          <>
            {selection.kind === "all" &&
              !projectFiltersActive &&
              !detailVisible &&
              recovery.counts.preRebootPending > 0 &&
              !recovery.bannerDismissed && (
                <section
                  className="recovery-reboot-banner"
                  aria-label={t("crashRecovery.bannerAriaLabel")}
                >
                  <div className="recovery-reboot-banner-copy">
                    <LifeBuoy aria-hidden="true" />
                    <div>
                      <strong>
                        {t("crashRecovery.bannerTitle", {
                          count: recovery.counts.preRebootPending,
                        })}
                      </strong>
                      <p>{t("crashRecovery.bannerDescription")}</p>
                    </div>
                  </div>
                  <div className="recovery-reboot-banner-actions">
                    <button
                      type="button"
                      className="primary-button"
                      onClick={() => selectWorkspace({ kind: "recovery" })}
                    >
                      {t("crashRecovery.bannerAction")}
                    </button>
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={t("crashRecovery.bannerDismiss")}
                      onClick={recovery.dismissBanner}
                    >
                      <X aria-hidden="true" />
                    </button>
                  </div>
                </section>
              )}

            {priorityProject && !detailVisible && (
              <section className="handoff-summary-strip" aria-label={t("app.handoffSummary")}>
                <button
                  type="button"
                  className="priority-project"
                  data-blocked={counts.attention > 0}
                  aria-label={t("app.inspectPriority", { name: priorityProject.name })}
                  onClick={() => {
                    const index = filteredProjects.findIndex((project) => project.id === priorityProject.id);
                    if (index < 0) return;
                    setFocusedRowIndex(index);
                    projectRowActions.onOpen(priorityProject.id, index);
                  }}
                >
                  {counts.attention > 0 ? <CircleAlert aria-hidden="true" /> : <Clock3 aria-hidden="true" />}
                  <span>
                    <strong>{t(counts.attention > 0 ? "app.priorityProject" : "app.latestProject", { name: priorityProject.name })}</strong>
                    <span>{counts.attention > 0
                      ? priorityProject.latestSession?.summary?.blockedReason?.trim() || t("app.unknownReason")
                      : t("app.projectLocation", { path: priorityProject.path })}</span>
                  </span>
                  <ArrowUpRight aria-hidden="true" />
                </button>
                <SummaryStat
                  label={t("app.attention")}
                  value={counts.attention}
                  tone="attention"
                  actionLabel={t("app.viewAttention", {
                    count: counts.attention,
                  })}
                  onClick={() => selectWorkspace({ kind: "attention" })}
                />
                <SummaryStat
                  label={t("app.running")}
                  value={counts.running}
                  tone="running"
                  actionLabel={t("app.viewRunning", { count: counts.running })}
                  onClick={() => selectWorkspace({ kind: "running" })}
                />
                <SummaryStat label={t("app.projects")} value={counts.total} />
              </section>
            )}

            <section className="handoff-project-section" data-density={dense ? "compact" : "normal"}>
              <header>
                <p>
                  <strong>
                    {t("app.projectCount", {
                      count: filteredProjects.length,
                    })}
                  </strong>
                  {projectFiltersActive && (
                    <span className="filtered-label">
                      <Filter aria-hidden="true" />
                      {t("app.filtered")}
                    </span>
                  )}
                </p>
                <div className="list-controls">
                  <button
                    type="button"
                    className="density-switch icon-button"
                    aria-label={t("app.compactList")}
                    aria-pressed={dense}
                    title={t(dense ? "app.normalList" : "app.compactList")}
                    onClick={() => {
                      setDense(!dense);
                      try {
                        window.localStorage.setItem("debrief-project-density", dense ? "normal" : "compact");
                      } catch {
                        return;
                      }
                    }}
                  >
                    {dense ? <Rows2 aria-hidden="true" /> : <Rows3 aria-hidden="true" />}
                  </button>
                  <label
                    className="project-sort-control"
                    title={
                      selection.kind === "recent"
                        ? t("app.recentSortFixed")
                        : undefined
                    }
                  >
                    <span>{t("app.sortLabel")}</span>
                    <select
                      value={effectiveSortOrder}
                      disabled={selection.kind === "recent"}
                      onChange={(event) => {
                        if (!isProjectSortOrder(event.target.value)) return;
                        setSortOrder(event.target.value);
                        setFocusedRowIndex(0);
                      }}
                    >
                      <option value="priority">
                        {t("app.sortPriority")}
                      </option>
                      <option value="activity-desc">
                        {t("app.sortActivityNewest")}
                      </option>
                      <option value="activity-asc">
                        {t("app.sortActivityOldest")}
                      </option>
                      <option value="usage-desc">
                        {t("app.sortUsageHighest")}
                      </option>
                      <option value="usage-asc">
                        {t("app.sortUsageLowest")}
                      </option>
                    </select>
                  </label>
                </div>
              </header>
              {filteredProjects.length > 0 && !detailVisible && (
                <div className="project-columns" aria-hidden="true">
                  <span>{t("app.statusColumn")}</span>
                  <span>{t("app.projectColumn")}</span>
                  <span>{t("app.agentColumn")}</span>
                  <span>{t("app.nextColumn")}</span>
                  <span>{t("app.activityColumn")}</span>
                </div>
              )}

              {projectFiltersActive && (
                <p
                  className="sr-only project-results-status"
                  role="status"
                  aria-live="polite"
                  aria-atomic="true"
                >
                  {t("app.filteredProjectCountStatus", {
                    count: filteredProjects.length,
                  })}
                </p>
              )}

              {filteredProjects.length === 0 ? (
                <div className="state-screen filtered-zero">
                  <span className="filtered-zero-icon" aria-hidden="true">
                    <Search />
                  </span>
                  <h2>{t("app.filteredEmptyTitle")}</h2>
                  <p>{t("app.filteredEmptyDescription")}</p>
                  <button
                    className="secondary-button"
                    type="button"
                    onClick={clearProjectFilters}
                  >
                    {t("app.clearFilters")}
                  </button>
                </div>
              ) : (
                <ul
                  className="handoff-project-list"
                  ref={projectListRef}
                  aria-label={t("app.projectList", { title })}
                >
                  {renderedProjectResults.map(({ project, match }, index) => (
                    <BoundProjectRow
                      key={project.id}
                      project={project}
                      match={match}
                      busy={dashboard.busy === `project:${project.id}`}
                      acknowledgeBusy={
                        busySummaryId === project.latestSession?.summary?.id
                      }
                      rowIndex={index}
                      setSize={filteredProjectResults.length}
                      active={index === focusedRowIndex}
                      selected={dashboard.selectedProjectId === project.id}
                      menuOpen={openMenuProjectId === project.id}
                      applications={runtime.status?.applications ?? null}
                      actions={projectRowActions}
                    />
                  ))}
                </ul>
              )}
            </section>
          </>
        )}

        {error && dashboard.snapshot && (
          <div className="error-toast" role="alert">
            <span>{error}</span>
            <button
              type="button"
              className="icon-button error-toast-dismiss"
              aria-label={t("notices.dismiss")}
              onClick={() => dashboard.dismissError()}
            >
              <X aria-hidden="true" />
            </button>
          </div>
        )}
      </main>

      {detailVisible && (
        <DetailInspector sidebarVisible={effectiveSidebarVisible}>
          <RetryableDetailBoundary
            resetKey={dashboard.selectedProjectId}
            detail={dashboard.detail}
            loading={dashboard.detailLoading}
            detailError={dashboard.detailError}
            busySummaryId={busySummaryId}
            turnLogs={dashboard.turnLogs}
            onRetry={() => dashboard.refresh()}
            onRetryDetail={() => {
              if (dashboard.selectedProjectId !== null) {
                void dashboard.selectProject(dashboard.selectedProjectId);
              }
            }}
            onProjectDisplayed={confirmInspection}
            inspectionNavigation={{
              previous: inspectionHistory.previous?.project.name ?? null,
              next: inspectionHistory.next?.project.name ?? null,
              pending: inspectionHistory.pending,
              onPrevious: () => {
                const target = inspectionHistory.previous;
                const project = target && allProjects.find(project => project.id === target.project.id);
                if (!inspectionHistory.pending && target && project) navigateInspectionProject(project, target.index);
              },
              onNext: () => {
                const target = inspectionHistory.next;
                const project = target && allProjects.find(project => project.id === target.project.id);
                if (!inspectionHistory.pending && target && project) navigateInspectionProject(project, target.index);
              },
            }}
            onClose={() => void closeDetail()}
            onCopyRecap={(project) => void copyRecap(project)}
            onCopySessionRecap={copySessionRecap}
            onCopyText={
              repository ? (text) => repository.copyRecap(text) : undefined
            }
            onOpenTerminal={(project) =>
              void runAction("terminal", `terminal:${project.id}`, () => repository!.openTerminal(project))
            }
            onAcknowledge={(summaryId) =>
              dashboard.acknowledge(summaryId)
            }
            onLoadTurnLog={(sessionId: number, options?: { force?: boolean; earlier?: boolean; first?: boolean }) =>
              void dashboard.loadTurnLog(sessionId, options)
            }
            onOpenExternalLink={openExternalLink}
          >
            <DemoDetailRenderFault />
          </RetryableDetailBoundary>
        </DetailInspector>
      )}

      {commandOpen && (
        <Suspense fallback={null}>
          <LazyCommandPalette
            projects={commandPaletteProjects}
            onClose={closeCommand}
            onPage={selectCommandPage}
            onProject={selectCommandProject}
          />
        </Suspense>
      )}


    </div>
  );
}

function recapDetailIsCoherent(
  project: Project,
  detail: ProjectDetail | null,
): detail is ProjectDetail {
  if (
    !detail ||
    detail.project.id !== project.id ||
    detail.project.path !== project.path ||
    detail.sessions.some((session) => session.projectId !== project.id)
  ) {
    return false;
  }

  const detailLatestId = detail.sessions[0]?.id ?? null;
  if ((detail.project.latestSession?.id ?? null) !== detailLatestId) {
    return false;
  }

  const overviewLatest = project.latestSession;
  if (!overviewLatest) return true;
  const matchingSession = detail.sessions.find(
    (session) => session.id === overviewLatest.id,
  );
  if (!matchingSession) return false;
  return (
    overviewLatest.summary === null ||
    matchingSession.summary?.id === overviewLatest.summary.id
  );
}

function navigationFocusNeedsFallback(
  fallback: HTMLElement | null,
): boolean {
  const active = document.activeElement;
  return (
    active === null ||
    active === document.body ||
    !(active instanceof HTMLElement) ||
    !active.isConnected ||
    active === fallback
  );
}

function SummaryStat({
  label,
  value,
  tone = "neutral",
  actionLabel,
  onClick,
}: {
  label: string;
  value: number;
  tone?: "attention" | "running" | "neutral";
  actionLabel?: string;
  onClick?(): void;
}) {
  if (onClick) {
    return (
      <button
        type="button"
        className="handoff-summary-stat handoff-summary-stat-button"
        data-tone={tone}
        aria-label={actionLabel}
        title={actionLabel}
        onClick={onClick}
      >
        <span>{label}</span>
        <strong>{value}</strong>
      </button>
    );
  }
  return (
    <div className="handoff-summary-stat" data-tone={tone}>
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  );
}

function isDemoMode(): boolean {
  return import.meta.env.VITE_DEBRIEF_DEMO === "1";
}

function DemoDetailRenderFault() {
  throwDemoRenderFaultOnce(
    "detail-render-once",
    H4B_DETAIL_FAULT_KEY,
    H4B_DETAIL_RAW_SENTINEL,
  );
  return null;
}

function throwDemoRenderFaultOnce(
  mode: "root-render-once" | "detail-render-once",
  storageKey: string,
  rawSentinel: string,
): void {
  if (!isDemoMode()) return;
  const parameters = new URLSearchParams(window.location.search);
  if (parameters.get("h4bFault") !== mode) return;
  if (window.sessionStorage.getItem(storageKey) === "consumed") return;
  if (window.sessionStorage.getItem(storageKey) !== "armed") {
    window.sessionStorage.setItem(storageKey, "armed");
    window.requestAnimationFrame(() => {
      if (window.sessionStorage.getItem(storageKey) === "armed") {
        window.sessionStorage.setItem(storageKey, "consumed");
      }
    });
  }
  throw new Error(rawSentinel);
}

function demoStateFromUrl(): string | null {
  if (!isDemoMode()) return null;
  return new URLSearchParams(window.location.search).get("state");
}

function demoThemeFromUrl(): ThemePreference | null {
  if (!isDemoMode()) return null;
  const theme = new URLSearchParams(window.location.search).get("theme");
  return theme === "light" || theme === "dark" ? theme : null;
}

function systemPrefersDark(): boolean {
  return (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches
  );
}

function matchesSelection(
  project: Project,
  selection: SidebarSelection,
): boolean {
  switch (selection.kind) {
    case "all":
    case "recent":
      return !project.hidden;
    case "usage":
    case "recovery":
      return false;
    case "attention":
      return !project.hidden && projectStatus(project) === "attention";
    case "running":
      return !project.hidden && project.liveStatus !== null;
    case "pinned":
      return project.pinned && !project.hidden;
    case "client":
      return project.client === selection.value && !project.hidden;
    case "internal":
      return !project.client && !project.hidden;
    case "hidden":
      return project.hidden;
    case "sources":
    case "settings":
      return false;
  }
}

function selectionTitle(
  selection: SidebarSelection,
  t: TFunction,
): string {
  switch (selection.kind) {
    case "all":
      return t("app.overviewTitle");
    case "usage":
      return t("app.usageTitle");
    case "recovery":
      return t("app.recoveryTitle");
    case "attention":
      return t("app.attentionTitle");
    case "running":
      return t("app.runningTitle");
    case "recent":
      return t("app.recentTitle");
    case "pinned":
      return t("app.pinnedTitle");
    case "client":
      return selection.value;
    case "internal":
      return t("app.internalTitle");
    case "hidden":
      return t("app.hiddenTitle");
    case "sources":
      return t("app.sourcesTitle");
    case "settings":
      return t("app.settingsTitle");
  }
}

function selectionDescription(
  selection: SidebarSelection,
  counts: { attention: number; running: number; total: number },
  t: TFunction,
): string {
  switch (selection.kind) {
    case "all":
      return t("app.overviewDescription", {
        running: t("app.overviewRunning", {
          count: counts.running,
        }),
        attention: t("app.overviewAttention", {
          count: counts.attention,
        }),
      });
    case "usage":
      return t("app.usageDescription");
    case "recovery":
      return t("app.recoveryDescription");
    case "attention":
      return t("app.attentionDescription");
    case "running":
      return t("app.runningDescription");
    case "recent":
      return t("app.recentDescription", { count: counts.total });
    case "pinned":
      return t("app.pinnedDescription");
    case "client":
      return t("app.clientDescription");
    case "internal":
      return t("app.internalDescription");
    case "hidden":
      return t("app.hiddenDescription");
    case "sources":
      return t("app.sourcesDescription");
    case "settings":
      return t("app.settingsDescription");
  }
}

function LoadingList() {
  const { t } = useTranslation();
  return (
    <section
      className="handoff-loading-list"
      aria-label={t("app.loadingProjects")}
      aria-busy="true"
    >
      {[0, 1, 2, 3, 4, 5].map((index) => (
        <div className="handoff-loading-row" key={index}>
          <div className="summary-skeleton">
            <span />
            <span />
            <span />
          </div>
        </div>
      ))}
    </section>
  );
}

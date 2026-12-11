import { TurnLogPageError } from "../lib/turn-log-pages";
import { invoke } from "@tauri-apps/api/core";
import Database from "@tauri-apps/plugin-sql";
import i18n from "../i18n";
import type {
  AccountOverviewSnapshot,
  DashboardRepository,
  DashboardSnapshot,
  IndexRevision,
  Project,
  ProjectDetail,
  ProjectPatch,
  RecoveryItem,
  RecoverySnapshot,
  RuntimeStatus,
  SessionTurnLogPage,
  UsageDashboardSnapshot,
} from "../types";
import {
  loadDashboardOverview,
  loadDashboardProjectDetail,
} from "./dashboard-query";
import { loadUsageDashboardSnapshot } from "./usage-dashboard-query";

export class SqliteRepository implements DashboardRepository {
  private databasePromise: Promise<Database> | null = null;
  private startupDiagnosticsClaimed = false;

  private async database(): Promise<Database> {
    let attempt = this.databasePromise;
    if (!attempt) {
      attempt = (async () => {
        const databaseUrl = await invoke<string>("get_database_url");
        const instance = await Database.load(databaseUrl);
        await reportCheckpoint("database-loaded");
        return instance;
      })();
      this.databasePromise = attempt;
    }

    try {
      return await attempt;
    } catch (error) {
      if (this.databasePromise === attempt) {
        this.databasePromise = null;
      }
      throw error;
    }
  }

  async loadIndexRevision(): Promise<IndexRevision> {
    return invoke<IndexRevision>("get_index_revision");
  }

  async loadSnapshot(): Promise<DashboardSnapshot> {
    const db = await this.database();
    const reportStartup = !this.startupDiagnosticsClaimed;
    this.startupDiagnosticsClaimed = true;
    const projects = await loadDashboardOverview(
      db,
      i18n.t("errors.summaryUnavailable"),
    );
    if (reportStartup) await reportCheckpoint("data-loaded");
    return { projects, loadedAt: new Date().toISOString() };
  }

  async loadUsageDashboard(): Promise<UsageDashboardSnapshot> {
    return loadUsageDashboardSnapshot(await this.database());
  }

  async loadAccountOverview(): Promise<AccountOverviewSnapshot> {
    return invoke<AccountOverviewSnapshot>("get_account_overview");
  }

  async loadRecoverySnapshot(windowMinutes = 120): Promise<RecoverySnapshot> {
    return invoke<RecoverySnapshot>("get_recovery_snapshot", { windowMinutes });
  }

  async loadProjectDetail(projectId: number): Promise<ProjectDetail> {
    return loadDashboardProjectDetail(await this.database(), projectId, {
      projectMissing: i18n.t("errors.projectMissing"),
      summaryUnavailable: i18n.t("errors.summaryUnavailable"),
    });
  }

  async loadSessionTurnLog(
    sessionId: number,
    limit = 20,
    cursor?: string,
  ): Promise<SessionTurnLogPage> {
    if (cursor) {
      try {
        return await invoke<SessionTurnLogPage>("get_earlier_session_turn_log", { sessionId, cursor, inputsOnly: true });
      } catch (category) {
        throw new TurnLogPageError(category === "stale_cursor" ? "stale" : category === "page_budget_exceeded" || category === "accepted_turn_too_large" ? "budget" : "read");
      }
    }
    return invoke<SessionTurnLogPage>("get_session_turn_log", {
      sessionId,
      limit,
      inputsOnly: true,
    });
  }

  async loadRuntimeStatus(): Promise<RuntimeStatus> {
    return invoke<RuntimeStatus>("get_runtime_status");
  }

  async installDaemon(): Promise<RuntimeStatus> {
    return invoke<RuntimeStatus>("install_daemon");
  }

  async openPrivacySecurity(): Promise<void> {
    await invoke("open_privacy_security");
  }

  async openExternalUrl(url: string): Promise<void> {
    try {
      await invoke("open_external_url", { url });
    } catch {
      throw new Error(i18n.t("errors.externalLinkOpenFailed"));
    }
  }

  async setAcknowledged(
    summaryId: number,
    acknowledged: boolean,
  ): Promise<void> {
    await invoke("set_summary_acknowledged", { summaryId, acknowledged });
  }

  async updateProject(
    projectId: number,
    patch: ProjectPatch,
  ): Promise<void> {
    const updatesName = patch.name !== undefined;
    const updatesClient = patch.client !== undefined;
    if (updatesName !== updatesClient) {
      throw new Error(
        "Project metadata updates require both name and client.",
      );
    }

    if (patch.pinned !== undefined) {
      await invoke("set_project_pinned", {
        projectId,
        pinned: patch.pinned,
      });
    }
    if (patch.hidden !== undefined) {
      await invoke("set_project_hidden", {
        projectId,
        hidden: patch.hidden,
      });
    }
    if (updatesName && updatesClient) {
      await invoke("set_project_metadata", {
        projectId,
        name: patch.name,
        client: patch.client,
      });
    }
  }

  async openTerminal(project: Project): Promise<void> {
    await invoke("open_in_terminal", {
      projectPath: project.path,
      tmuxTarget: project.liveStatus?.tmuxTarget ?? null,
    });
  }

  async resumeAgentInTerminal(
    item: Pick<RecoveryItem, "projectPath" | "tool" | "externalSessionId">,
  ): Promise<void> {
    await invoke("resume_agent_in_terminal", {
      projectPath: item.projectPath,
      tool: item.tool,
      externalSessionId: item.externalSessionId,
    });
  }

  async openEditor(project: Project): Promise<void> {
    try {
      await invoke("open_in_editor", { projectPath: project.path });
    } catch {
      throw new Error(i18n.t("errors.editorOpenFailed"));
    }
  }

  async openVisualStudioCode(project: Project): Promise<void> {
    try {
      await invoke("open_in_visual_studio_code", {
        projectPath: project.path,
      });
    } catch {
      throw new Error(i18n.t("errors.visualStudioCodeOpenFailed"));
    }
  }

  async openWarp(project: Project): Promise<void> {
    try {
      await invoke("open_in_warp", { projectPath: project.path });
    } catch {
      throw new Error(i18n.t("errors.warpOpenFailed"));
    }
  }

  async copyRecap(recap: string): Promise<void> {
    await invoke("copy_recap", { recap });
  }

  async reportFirstPaint(): Promise<number> {
    return invoke<number>("report_first_paint");
  }
}

async function reportCheckpoint(name: string): Promise<void> {
  await invoke("report_frontend_event", { name });
}

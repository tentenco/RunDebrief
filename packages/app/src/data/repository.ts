import type { DashboardRepository } from "../types";
import i18n from "../i18n";
import { SqliteRepository } from "./sqlite-repository";

function createLazyDemoRepository(
  load: () => Promise<DashboardRepository>,
): DashboardRepository {
  let instancePromise: Promise<DashboardRepository> | null = null;
  const resolveInstance = () => (instancePromise ??= load());

  return {
    loadIndexRevision: async () => (await resolveInstance()).loadIndexRevision(),
    loadSnapshot: async () => (await resolveInstance()).loadSnapshot(),
    loadUsageDashboard: async () =>
      (await resolveInstance()).loadUsageDashboard(),
    loadAccountOverview: async () =>
      (await resolveInstance()).loadAccountOverview(),
    loadRecoverySnapshot: async (windowMinutes) => {
      const instance = await resolveInstance();
      if (!instance.loadRecoverySnapshot) {
        return {
          bootTimeEpochSeconds: null,
          bootTimeIso: null,
          windowMinutes: windowMinutes ?? 120,
          loadedAtIso: new Date().toISOString(),
          items: [],
        };
      }
      return instance.loadRecoverySnapshot(windowMinutes);
    },
    loadProjectDetail: async (projectId) =>
      (await resolveInstance()).loadProjectDetail(projectId),
    loadSessionTurnLog: async (sessionId, limit, cursor) =>
      (await resolveInstance()).loadSessionTurnLog(sessionId, limit, cursor),
    loadRuntimeStatus: async () => (await resolveInstance()).loadRuntimeStatus(),
    installDaemon: async () => (await resolveInstance()).installDaemon(),
    openPrivacySecurity: async () =>
      (await resolveInstance()).openPrivacySecurity(),
    openExternalUrl: async (url) =>
      (await resolveInstance()).openExternalUrl(url),
    setAcknowledged: async (summaryId, acknowledged) =>
      (await resolveInstance()).setAcknowledged(summaryId, acknowledged),
    updateProject: async (projectId, patch) =>
      (await resolveInstance()).updateProject(projectId, patch),
    openTerminal: async (project) =>
      (await resolveInstance()).openTerminal(project),
    resumeAgentInTerminal: async (item) => {
      const instance = await resolveInstance();
      if (!instance.resumeAgentInTerminal) throw new Error("Resume unavailable");
      await instance.resumeAgentInTerminal(item);
    },
    openEditor: async (project) => (await resolveInstance()).openEditor(project),
    openVisualStudioCode: async (project) =>
      (await resolveInstance()).openVisualStudioCode(project),
    openWarp: async (project) => (await resolveInstance()).openWarp(project),
    copyRecap: async (recap) => (await resolveInstance()).copyRecap(recap),
    reportFirstPaint: async () => (await resolveInstance()).reportFirstPaint(),
  };
}

export function createRepository(): DashboardRepository {
  if (import.meta.env.VITE_DEBRIEF_DEMO === "1") {
    const parameters = new URLSearchParams(window.location.search);
    const state = parameters.get("state");
    const mode = state === "empty" || state === "error" ? state : "default";
    const requestedRuntime = parameters.get("runtime");
    const runtimeMode =
      requestedRuntime === "setup" || requestedRuntime === "fallback"
        ? requestedRuntime
        : "healthy";
    const requestedFixture = parameters.get("fixture");
    const fixture =
      requestedFixture === "antigravity" ||
      requestedFixture === "d012" ||
      requestedFixture === "d013" ||
      requestedFixture === "d014" ||
      requestedFixture === "d016" ||
      requestedFixture === "scale" ||
      requestedFixture === "prompt-source" ||
      requestedFixture === "prompt-provenance" ||
      requestedFixture === "earlier-turns" ||
      requestedFixture === "original-inputs" ||
      requestedFixture === "running-directory" ||
      requestedFixture === "project-location" ||
      requestedFixture === "summary-links" ||
      requestedFixture === "long-history" ||
      requestedFixture === "previous-handoff"
        ? requestedFixture
        : "default";
    const applicationsMode =
      parameters.get("applications") === "absent" ? "absent" : "present";
    const h4bFault =
      parameters.get("h4bFault") === "metadata-fail-once"
        ? "metadata-fail-once"
        : "none";
    return createLazyDemoRepository(async () => {
      const { DemoRepository } = await import("./demo-repository");
      return new DemoRepository(
        mode,
        runtimeMode,
        fixture,
        applicationsMode,
        h4bFault,
      );
    });
  }
  if (window.__TAURI_INTERNALS__) {
    return new SqliteRepository();
  }
  throw new Error(i18n.t("errors.appRequired"));
}

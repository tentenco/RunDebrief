import type {
  AccountOverviewSnapshot,
  DashboardRepository,
  DashboardSnapshot,
  Project,
  ProjectDetail,
  ProjectPatch,
  RuntimeStatus,
  SessionUsage,
  SessionTurnLogPage,
  UsageDashboardSnapshot,
} from "../types";

export const TEST_NOW = new Date("2026-07-29T12:00:00.000Z");

function testTimestamp(offsetMs = 0): string {
  return new Date(TEST_NOW.getTime() + offsetMs).toISOString();
}

export function usageFixture(
  overrides: Partial<SessionUsage> = {},
): SessionUsage {
  return {
    provider: "codex",
    model: "gpt-5.6-sol",
    inputTokens: 1_000,
    baseInputTokens: null,
    cacheReadInputTokens: 400,
    cacheCreationInputTokens: 0,
    outputTokens: 200,
    reasoningOutputTokens: 50,
    providerTotalTokens: 1_200,
    totalTokens: 1_200,
    observedAt: testTimestamp(),
    coverage: "complete",
    coveredFromOffset: 0,
    coveredToOffset: 1_024,
    ...overrides,
  };
}

export function projectFixture(overrides: Partial<Project> = {}): Project {
  return {
    id: 1,
    path: "/Users/demo/Projects/debrief",
    name: "debrief",
    client: null,
    pinned: false,
    hidden: false,
    brainLinked: false,
    lastActivityAt: testTimestamp(),
    liveStatus: null,
    summaryState: "ready",
    latestSession: {
      id: 10,
      projectId: 1,
      tool: "codex",
      startedAt: testTimestamp(-2 * 60 * 60 * 1_000),
      endedAt: testTimestamp(),
      gitBranch: "phase-3/app-shell",
      usage: null,
      summary: {
        id: 20,
        sessionId: 10,
        generatedAt: testTimestamp(5 * 60 * 1_000),
        model: "deepseek-chat",
        stateSummary: "The app shell renders real project data.",
        openItems: ["Run G3"],
        nextSteps: ["Verify native actions"],
        decisions: ["Keep SQL reads read-only"],
        keyFiles: ["packages/app/src/App.tsx"],
        blocked: false,
        blockedReason: null,
        acknowledged: false,
      },
    },
    ...overrides,
  };
}

/**
 * A project whose display name was edited away from its folder (DATA-006),
 * with a date-and-client shaped folder like the ones agents really work in.
 * Timestamps stay relative to TEST_NOW like every other fixture.
 */
export function renamedFolderProjectFixture(
  overrides: Partial<Project> = {},
): Project {
  const base = projectFixture({
    id: 7,
    path: "/Users/demo/Projects/07-17-ACME-2311-website-revamp",
    name: "ACME website revamp",
    client: "ACME",
    lastActivityAt: testTimestamp(-15 * 60 * 1_000),
  });
  return {
    ...base,
    latestSession: {
      ...base.latestSession!,
      id: 70,
      projectId: 7,
      startedAt: testTimestamp(-75 * 60 * 1_000),
      endedAt: testTimestamp(-15 * 60 * 1_000),
      gitBranch: "feature/hero-section",
      summary: {
        ...base.latestSession!.summary!,
        id: 700,
        sessionId: 70,
        generatedAt: testTimestamp(-10 * 60 * 1_000),
      },
    },
    ...overrides,
  };
}

export function turnLogFixture(
  sessionId = 10,
  overrides: Partial<SessionTurnLogPage> = {},
): SessionTurnLogPage {
  return {
    sessionId,
    turns: [
      {
        ordinal: 1,
        timestamp: testTimestamp(-2 * 60 * 60 * 1_000),
        promptSource: "user",
        userPrompt: "請完成原始對話 fixture。",
        assistantResponse: "Fixture 已完成，並保留完整回覆。",
      },
    ],
    totalTurns: 1,
    hasEarlier: false,
    skippedLines: 0,
    limit: 20,
    ...overrides,
  };
}

export class FixtureRepository implements DashboardRepository {
  projects: Project[];
  acknowledged: number[] = [];
  patches: Array<{ projectId: number; patch: ProjectPatch }> = [];
  terminalProjects: number[] = [];
  editorProjects: number[] = [];
  revision = 1;
  revisionLoads = 0;
  snapshotLoads = 0;
  detailLoads: number[] = [];
  runtimeStatusLoads = 0;
  daemonInstalls = 0;
  privacySecurityOpens = 0;
  externalUrls: string[] = [];
  turnLogLoads: number[] = [];
  turnLogs = new Map<number, SessionTurnLogPage>();
  usageDashboardLoads = 0;
  usageDashboard: UsageDashboardSnapshot = usageDashboardFixture();
  accountOverviewLoads = 0;
  accountOverview: AccountOverviewSnapshot = accountOverviewFixture();
  runtimeStatus: RuntimeStatus = {
    daemon: {
      label: "com.tenten.debrief-daemon",
      installed: true,
      running: true,
      pid: 5151,
      state: "running",
      runtimeVersion: "0.1.0",
    },
    config: {
      exists: true,
      gatewayConfigured: true,
      summaryModelConfigured: true,
    },
    applications: {
      visualStudioCode: true,
      warp: true,
      editor: {
        kind: "visual-studio-code",
        name: "Visual Studio Code",
        available: true,
      },
    },
    databaseExists: true,
  };

  constructor(projects = [projectFixture()]) {
    this.projects = projects;
  }

  async loadIndexRevision(): Promise<string> {
    this.revisionLoads += 1;
    return `fixture:${this.revision}`;
  }

  async loadSnapshot(): Promise<DashboardSnapshot> {
    this.snapshotLoads += 1;
    return {
      projects: structuredClone(this.projects),
      loadedAt: testTimestamp(6 * 60 * 1_000),
    };
  }

  async loadUsageDashboard(): Promise<UsageDashboardSnapshot> {
    this.usageDashboardLoads += 1;
    return structuredClone(this.usageDashboard);
  }

  async loadAccountOverview(): Promise<AccountOverviewSnapshot> {
    this.accountOverviewLoads += 1;
    return structuredClone(this.accountOverview);
  }

  async loadProjectDetail(projectId: number): Promise<ProjectDetail> {
    this.detailLoads.push(projectId);
    const project = this.projects.find((candidate) => candidate.id === projectId);
    if (!project) throw new Error("Missing fixture project");
    return {
      project: structuredClone(project),
      sessions: project.latestSession
        ? [structuredClone(project.latestSession)]
        : [],
    };
  }

  async loadSessionTurnLog(sessionId: number, _limit?: number, _cursor?: string): Promise<SessionTurnLogPage> {
    this.turnLogLoads.push(sessionId);
    return structuredClone(
      this.turnLogs.get(sessionId) ?? turnLogFixture(sessionId),
    );
  }

  async loadRuntimeStatus(): Promise<RuntimeStatus> {
    this.runtimeStatusLoads += 1;
    return structuredClone(this.runtimeStatus);
  }

  async installDaemon(): Promise<RuntimeStatus> {
    this.daemonInstalls += 1;
    this.runtimeStatus = {
      ...this.runtimeStatus,
      daemon: {
        ...this.runtimeStatus.daemon,
        installed: true,
        running: true,
        pid: 5151,
        state: "running",
      },
    };
    return structuredClone(this.runtimeStatus);
  }

  async openPrivacySecurity(): Promise<void> {
    this.privacySecurityOpens += 1;
  }

  async openExternalUrl(url: string): Promise<void> {
    this.externalUrls.push(url);
  }

  async setAcknowledged(summaryId: number): Promise<void> {
    this.acknowledged.push(summaryId);
    this.revision += 1;
  }

  async updateProject(
    projectId: number,
    patch: ProjectPatch,
  ): Promise<void> {
    this.patches.push({ projectId, patch });
    this.projects = this.projects.map((project) =>
      project.id === projectId ? { ...project, ...patch } : project,
    );
    this.revision += 1;
  }

  async openTerminal(project: Project): Promise<void> {
    this.terminalProjects.push(project.id);
  }

  async openEditor(project: Project): Promise<void> {
    this.editorProjects.push(project.id);
  }

  async openVisualStudioCode(project: Project): Promise<void> {
    this.editorProjects.push(project.id);
  }

  async openWarp(project: Project): Promise<void> {
    this.terminalProjects.push(project.id);
  }

  async copyRecap(recap: string): Promise<void> {
    await navigator.clipboard.writeText(recap);
  }

  async reportFirstPaint(): Promise<null> {
    return null;
  }
}

export function usageDashboardFixture(
  overrides: Partial<UsageDashboardSnapshot> = {},
): UsageDashboardSnapshot {
  return {
    supported: true,
    loadedAt: testTimestamp(),
    buckets: [
      {
        day: "2026-07-28",
        tool: "codex",
        model: "gpt-5.6-sol",
        indexedSessions: 4,
        observedSessions: 3,
        knownTotalSessions: 3,
        completeSessions: 3,
        partialSessions: 0,
        totalTokens: 1_200_000,
        inputTokens: 1_000_000,
        cacheReadInputTokens: 400_000,
        cacheCreationInputTokens: 100_000,
        outputTokens: 200_000,
        reasoningOutputTokens: 50_000,
      },
      {
        day: "2026-07-29",
        tool: "claude-code",
        model: "claude-opus-4-1",
        indexedSessions: 6,
        observedSessions: 2,
        knownTotalSessions: 2,
        completeSessions: 1,
        partialSessions: 1,
        totalTokens: 800_000,
        inputTokens: 700_000,
        cacheReadInputTokens: 350_000,
        cacheCreationInputTokens: 50_000,
        outputTokens: 100_000,
        reasoningOutputTokens: 0,
      },
    ],
    ...overrides,
  };
}

export function accountOverviewFixture(
  overrides: Partial<AccountOverviewSnapshot> = {},
): AccountOverviewSnapshot {
  return {
    loadedAtEpochSeconds: Math.floor(TEST_NOW.getTime() / 1_000),
    unattributedActivity30d: [
      {
        tool: "codex",
        activity: {
          totalTokens: 987_654,
          requestCount: 32,
          lastUsedAtEpochSeconds: Math.floor(TEST_NOW.getTime() / 1_000) - 60,
        },
      },
    ],
    localToolUsage30d: [
      {
        tool: "grok",
        source: "cc-switch",
        state: "available",
        indexedSessions: 9,
        observedSessions: 9,
        requestCount: 134,
        totalTokens: 855_571_396,
        lastActivityAtEpochSeconds: Math.floor(TEST_NOW.getTime() / 1_000) - 120,
        models: [
          { model: "grok-4.6-build", totalTokens: 855_571_396, requestCount: 134 },
        ],
      },
      {
        tool: "deepseek",
        source: "deepseek-native",
        state: "partial",
        indexedSessions: 72,
        observedSessions: 1,
        requestCount: 2,
        totalTokens: 28_209,
        lastActivityAtEpochSeconds: Math.floor(TEST_NOW.getTime() / 1_000) - 300,
        models: [
          { model: "deepseek-v4.1-flash", totalTokens: 28_209, requestCount: 2 },
        ],
      },
      {
        tool: "muse",
        source: "muse-native",
        state: "partial",
        indexedSessions: 19,
        observedSessions: 4,
        requestCount: 0,
        totalTokens: 12_785_772,
        lastActivityAtEpochSeconds: Math.floor(TEST_NOW.getTime() / 1_000) - 540,
        models: [
          { model: "muse-spark-1.3-contributor", totalTokens: 12_785_772, requestCount: 0 },
        ],
      },
      {
        tool: "gemini-antigravity",
        source: "antigravity-native",
        state: "metadata-unavailable",
        indexedSessions: 8,
        observedSessions: 0,
        requestCount: 0,
        totalTokens: null,
        lastActivityAtEpochSeconds: Math.floor(TEST_NOW.getTime() / 1_000) - 720,
        models: [],
      },
    ],
    sourceStatus: {
      nativeCodex: "available",
      nativeClaude: "available",
      ccSwitch: "available",
      ccSwitchSchemaVersion: 16,
    },
    profiles: [
      {
        id: "fixture-codex-account",
        tool: "codex",
        kind: "account",
        displayName: "Codex Fixture",
        email: "codex@example.invalid",
        organization: "Fixture Org",
        plan: "team",
        profileNames: ["Work", "Review"],
        activeNative: true,
        activeInCcSwitch: true,
        source: "native-and-cc-switch",
        activity30d: {
          totalTokens: 12_345_678,
          requestCount: 456,
          lastUsedAtEpochSeconds: Math.floor(TEST_NOW.getTime() / 1_000) - 180,
        },
      },
      {
        id: "fixture-claude-profile",
        tool: "claude-code",
        kind: "profile",
        displayName: null,
        email: null,
        organization: null,
        plan: null,
        profileNames: ["Claude Team"],
        activeNative: false,
        activeInCcSwitch: true,
        source: "cc-switch",
        activity30d: null,
      },
    ],
    ...overrides,
  };
}

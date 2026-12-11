export type AgentTool = "claude-code" | "codex" | "antigravity";
export type UsageCoverage = "complete" | "partial";

export interface SessionUsage {
  provider: AgentTool;
  model: string | null;
  inputTokens: number | null;
  baseInputTokens: number | null;
  cacheReadInputTokens: number | null;
  cacheCreationInputTokens: number | null;
  outputTokens: number | null;
  reasoningOutputTokens: number | null;
  providerTotalTokens: number | null;
  totalTokens: number | null;
  observedAt: string | null;
  coverage: UsageCoverage;
  coveredFromOffset: number;
  coveredToOffset: number;
}

export interface Summary {
  id: number;
  sessionId: number;
  generatedAt: string | null;
  model: string;
  stateSummary: string;
  openItems: string[];
  nextSteps: string[];
  decisions: string[];
  keyFiles: string[];
  blocked: boolean;
  blockedReason: string | null;
  acknowledged: boolean;
}

export interface Session {
  id: number;
  projectId: number;
  tool: AgentTool;
  startedAt: string | null;
  endedAt: string | null;
  gitBranch: string | null;
  summary: Summary | null;
  usage: SessionUsage | null;
}

export interface LiveStatus {
  pid: number | null;
  tool: AgentTool | null;
  tmuxTarget: string | null;
  detectedAt: string | null;
}

export interface Project {
  id: number;
  path: string;
  name: string;
  client: string | null;
  pinned: boolean;
  hidden: boolean;
  brainLinked: boolean;
  lastActivityAt: string | null;
  latestSession: Session | null;
  liveStatus: LiveStatus | null;
  summaryState: SummaryState;
}

export type SummaryState = "ready" | "awaiting-summary" | "degraded";

export interface DashboardSnapshot {
  projects: Project[];
  loadedAt: string;
}

export interface UsageDashboardBucket {
  day: string;
  tool: AgentTool;
  model: string | null;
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

export interface UsageDashboardSnapshot {
  buckets: UsageDashboardBucket[];
  supported: boolean;
  loadedAt: string;
}

export type AccountSourceState =
  | "available"
  | "missing"
  | "unreadable"
  | "incompatible";

export type AccountProfileKind = "account" | "profile";
export type AccountEvidenceSource =
  | "native"
  | "cc-switch"
  | "native-and-cc-switch";

export interface AccountActivity {
  totalTokens: number;
  requestCount: number;
  lastUsedAtEpochSeconds: number | null;
}

export interface LocalAccountProfile {
  id: string;
  tool: AgentTool;
  kind: AccountProfileKind;
  displayName: string | null;
  email: string | null;
  organization: string | null;
  plan: string | null;
  profileNames: string[];
  activeNative: boolean;
  activeInCcSwitch: boolean;
  source: AccountEvidenceSource;
  activity30d: AccountActivity | null;
}

export type LocalToolUsageState =
  | "available"
  | "partial"
  | "metadata-unavailable"
  | "missing"
  | "unreadable";

export type LocalToolUsageSource =
  | "cc-switch"
  | "grok-native"
  | "deepseek-native"
  | "muse-native"
  | "antigravity-native";

export type LocalUsageTool =
  | "grok"
  | "deepseek"
  | "muse"
  | "gemini-antigravity";

export interface LocalModelUsage {
  model: string | null;
  totalTokens: number;
  requestCount: number;
}

export interface LocalToolUsage {
  tool: LocalUsageTool;
  source: LocalToolUsageSource;
  state: LocalToolUsageState;
  indexedSessions: number;
  observedSessions: number;
  requestCount: number;
  totalTokens: number | null;
  lastActivityAtEpochSeconds: number | null;
  models: LocalModelUsage[];
}

export interface AccountOverviewSnapshot {
  profiles: LocalAccountProfile[];
  unattributedActivity30d: Array<{
    tool: AgentTool;
    activity: AccountActivity;
  }>;
  localToolUsage30d: LocalToolUsage[];
  sourceStatus: {
    nativeCodex: AccountSourceState;
    nativeClaude: AccountSourceState;
    ccSwitch: AccountSourceState;
    ccSwitchSchemaVersion: number | null;
  };
  loadedAtEpochSeconds: number;
}

export type IndexRevision = string;

export interface ProjectDetail {
  project: Project;
  sessions: Session[];
}

export interface SessionTurn {
  ordinal: number;
  timestamp: string | null;
  promptSource: "user" | "system" | "unconfirmed";
  userPrompt: string;
  assistantResponse: string | null;
}

export interface SessionTurnLogPage {
  inputsOnly?: boolean;
  parentSessionId?: number | null;
  sessionId: number;
  turns: SessionTurn[];
  totalTurns: number;
  hasEarlier: boolean;
  skippedLines: number;
  limit: number;
  nextCursor?: string | null;
  firstCursor?: string | null;
  sourceRevision?: string | null;
  returnedBytes?: number;
  readBytes?: number;
  continuationUnavailable?: boolean;
  hasNewer?: boolean;
}

export interface SessionTurnLogState {
  refreshing?: boolean;
  earlierLoading?: boolean;
  earlierError?: string | null;
  stale?: boolean;
  loadedPages?: SessionTurnLogPage[];
  earlierAdded?: number;
  status: "idle" | "loading" | "ready" | "error";
  page: SessionTurnLogPage | null;
  error: string | null;
}

export interface ProjectPatch {
  name?: string;
  client?: string | null;
  pinned?: boolean;
  hidden?: boolean;
}

export type RecoverySignal =
  | "pre-reboot"
  | "in-flight"
  | "restarted"
  | "recent-stopped";

export type RecoveryTriageStatus = "resumed" | "dismissed";

export type RecoveryWindowMinutes = 30 | 120 | 1440;

export interface RecoveryItem {
  sessionId: number;
  projectId: number;
  projectName: string;
  projectPath: string;
  projectClient: string | null;
  tool: AgentTool;
  externalSessionId: string | null;
  gitBranch: string | null;
  startedAt: string | null;
  endedAt: string | null;
  lastActivityEpochSeconds: number | null;
  secondsBeforeBoot: number | null;
  signal: RecoverySignal;
  inFlightReason: string | null;
  livePid: number | null;
  liveTool: AgentTool | null;
  lastUserPrompt: string | null;
  stateSummary: string | null;
  openItems: string[];
  nextSteps: string[];
  blocked: boolean;
  blockedReason: string | null;
  summaryId: number | null;
  acknowledged: boolean;
}

export interface RecoverySnapshot {
  bootTimeEpochSeconds: number | null;
  bootTimeIso: string | null;
  windowMinutes: number;
  loadedAtIso: string;
  items: RecoveryItem[];
}

export interface DashboardRepository {
  loadIndexRevision(): Promise<IndexRevision>;
  loadSnapshot(): Promise<DashboardSnapshot>;
  loadUsageDashboard(): Promise<UsageDashboardSnapshot>;
  loadAccountOverview(): Promise<AccountOverviewSnapshot>;
  loadRecoverySnapshot?(windowMinutes?: number): Promise<RecoverySnapshot>;
  loadProjectDetail(projectId: number): Promise<ProjectDetail>;
  loadSessionTurnLog(
    sessionId: number,
    limit?: number,
    cursor?: string,
  ): Promise<SessionTurnLogPage>;
  loadRuntimeStatus(): Promise<RuntimeStatus>;
  installDaemon(): Promise<RuntimeStatus>;
  openPrivacySecurity(): Promise<void>;
  openExternalUrl(url: string): Promise<void>;
  setAcknowledged(summaryId: number, acknowledged: boolean): Promise<void>;
  updateProject(projectId: number, patch: ProjectPatch): Promise<void>;
  openTerminal(project: Project): Promise<void>;
  resumeAgentInTerminal?(
    item: Pick<RecoveryItem, "projectPath" | "tool" | "externalSessionId">,
  ): Promise<void>;
  openEditor(project: Project): Promise<void>;
  openVisualStudioCode(project: Project): Promise<void>;
  openWarp(project: Project): Promise<void>;
  copyRecap(recap: string): Promise<void>;
  reportFirstPaint(): Promise<number | null>;
}

export type EditorApplicationKind =
  | "visual-studio-code"
  | "cursor"
  | "zed";

export interface ApplicationCapabilities {
  visualStudioCode: boolean;
  warp: boolean;
  editor: {
    kind: EditorApplicationKind;
    name: string;
    available: boolean;
  } | null;
}

export interface RuntimeStatus {
  daemon: {
    label: "com.tenten.debrief-daemon";
    installed: boolean;
    running: boolean;
    pid: number | null;
    state: string | null;
    runtimeVersion: string | null;
  };
  config: {
    exists: boolean;
    gatewayConfigured: boolean;
    summaryModelConfigured: boolean;
  };
  applications: ApplicationCapabilities;
  databaseExists: boolean;
}

export type ProjectStatus = "attention" | "running" | "idle" | "stale";
export type SidebarSelection =
  | { kind: "all" }
  | { kind: "usage" }
  | { kind: "recovery" }
  | { kind: "attention" }
  | { kind: "running" }
  | { kind: "recent" }
  | { kind: "pinned" }
  | { kind: "client"; value: string }
  | { kind: "internal" }
  | { kind: "hidden" }
  | { kind: "sources" }
  | { kind: "settings" };

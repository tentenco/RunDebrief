import { TurnLogPageError, turnBytes } from "../lib/turn-log-pages";
import type {
  AccountOverviewSnapshot,
  DashboardRepository,
  DashboardSnapshot,
  Project,
  ProjectDetail,
  ProjectPatch,
  RecoveryItem,
  RecoverySnapshot,
  RuntimeStatus,
  Session,
  SessionUsage,
  SessionTurnLogPage,
  Summary,
  UsageDashboardSnapshot,
} from "../types";
import i18n, { currentLocale } from "../i18n";

const H4B_METADATA_ATTEMPTS_KEY = "debrief:h4b:metadata-attempts";
const H4B_METADATA_RELEASE_EVENT = "debrief:h4b:release-metadata";
const H4B_METADATA_RELEASE_TIMEOUT_MS = 5_000;

function demoText(en: string, zhHant: string, zhHans: string): string {
  return {
    en,
    "zh-Hant": zhHant,
    "zh-CN": zhHans,
  }[currentLocale()];
}

interface DemoDatasets {
  now: number;
  hoursAgo(hours: number): string;
  projects: Project[];
  sessions: Map<number, Session[]>;
  d012Projects: Project[];
  d012Sessions: Map<number, Session[]>;
  projectLocationProjects: Project[];
  projectLocationSessions: Map<number, Session[]>;
  summaryLinksProjects: Project[];
  summaryLinksSessions: Map<number, Session[]>;
  longHistoryProjects: Project[];
  longHistorySessions: Map<number, Session[]>;
  antigravityProjects: Project[];
  antigravitySessions: Map<number, Session[]>;
  previousHandoffProjects: Project[];
  previousHandoffSessions: Map<number, Session[]>;
  d013Projects: Project[];
  d013Sessions: Map<number, Session[]>;
  runningDirectoryProjects: Project[];
  runningDirectorySessions: Map<number, Session[]>;
  d016Projects: Project[];
  d016Sessions: Map<number, Session[]>;
  scaleProjects: Project[];
  scaleSessions: Map<number, Session[]>;
}

let cachedDemoDatasets: DemoDatasets | null = null;

function demoDatasets(): DemoDatasets {
  if (!cachedDemoDatasets) {
    cachedDemoDatasets = createDemoDatasets();
  }
  return cachedDemoDatasets;
}

function createDemoDatasets(): DemoDatasets {
const now = Date.now();
const hoursAgo = (hours: number) =>
  new Date(now - hours * 60 * 60 * 1_000).toISOString();

const summary = (
  id: number,
  sessionId: number,
  stateSummary: string,
  options: Partial<Summary> = {},
): Summary => ({
  id,
  sessionId,
  generatedAt: hoursAgo(1),
  model: "deepseek-chat",
  stateSummary,
  openItems: [
    demoText(
      "Verify the current gate evidence",
      "確認目前 gate evidence",
      "确认当前 gate 证据",
    ),
    demoText(
      "Define the next implementation scope",
      "整理下一步 implementation scope",
      "整理下一步实现范围",
    ),
  ],
  nextSteps: [
    demoText(
      "Complete the remaining verification and hand off to QA",
      "完成剩餘驗證並交付 QA",
      "完成其余验证并交付 QA",
    ),
  ],
  decisions: [
    demoText(
      "Keep the SQLite query surface read-only",
      "維持 read-only SQLite query surface",
      "保持 SQLite 查询接口只读",
    ),
  ],
  keyFiles: ["packages/app/src/App.tsx", "DESIGN.md"],
  blocked: false,
  blockedReason: null,
  acknowledged: false,
  ...options,
});

const session = (
  id: number,
  projectId: number,
  tool: "claude-code" | "codex",
  branch: string,
  endedAt: string,
  latestSummary: Summary | null,
  usage: SessionUsage | null = null,
): Session => ({
  id,
  projectId,
  tool,
  startedAt: hoursAgo(5),
  endedAt,
  gitBranch: branch,
  summary: latestSummary,
  usage,
});

const sessions = new Map<number, Session[]>([
  [
    1,
    [
      session(
        11,
        1,
        "codex",
        "phase-3/app-shell",
        hoursAgo(0.4),
        summary(
          101,
          11,
          demoText(
            "The App shell and data-reading contract are connected; card states and native actions are being completed.",
            "App shell 與資料讀取契約已接好，正在完成 card states 與 native actions。",
            "App shell 与数据读取协议已经接通，正在完善卡片状态与原生操作。",
          ),
        ),
      ),
    ],
  ],
  [
    2,
    [
      session(
        21,
        2,
        "claude-code",
        "feat/router",
        hoursAgo(2),
        summary(
          102,
          21,
          demoText(
            "The Watcher-to-router event bridge is complete; the classifier fallback is not connected yet.",
            "Watcher 到 router 的事件橋接完成，classifier fallback 尚未接上。",
            "Watcher 到 router 的事件桥接已完成，classifier fallback 尚未接入。",
          ),
          {
            blocked: true,
            blockedReason: demoText(
              "Waiting for API contract confirmation",
              "等待 API contract 確認",
              "等待确认 API 协议",
            ),
            openItems: [
              demoText(
                "Confirm the classifier response schema",
                "確認 classifier response schema",
                "确认 classifier 响应结构",
              ),
              demoText(
                "Complete the fallback integration",
                "補上 fallback integration",
                "补全 fallback 集成",
              ),
              demoText(
                "Rerun the event-order tests",
                "重跑事件順序測試",
                "重新运行事件顺序测试",
              ),
            ],
          },
        ),
      ),
    ],
  ],
  [
    3,
    [
      session(
        31,
        3,
        "codex",
        "main",
        hoursAgo(8),
        summary(
          103,
          31,
          demoText(
            "The proposal portal template integration and static preview are complete.",
            "Proposal portal 已完成模板整合與靜態預覽。",
            "Proposal portal 已完成模板集成与静态预览。",
          ),
        ),
      ),
    ],
  ],
  [
    4,
    [
      session(
        41,
        4,
        "claude-code",
        "chore/index",
        hoursAgo(96),
        summary(
          104,
          41,
          demoText(
            "The research catalog is synchronized and waiting for the next manual review batch.",
            "Research catalog 已同步，等待下一批人工審核。",
            "Research catalog 已同步，正在等待下一批人工审核。",
          ),
        ),
      ),
    ],
  ],
  [
    5,
    [session(51, 5, "codex", "feat/scanner", hoursAgo(0.2), null)],
  ],
  [
    6,
    [
      session(
        61,
        6,
        "claude-code",
        "fix/summary",
        hoursAgo(3),
        summary(106, 61, demoText(
          "The Gateway could not produce a structured summary, so the rules-based result was preserved.",
          "Gateway 無法產生結構化摘要，已保留規則式結果。",
          "Gateway 无法生成结构化摘要，已保留基于规则的结果。",
        ), {
          model: "rules-fallback",
          openItems: [
            demoText(
              "Check Gateway availability, then refresh",
              "檢查 gateway availability 後重新整理",
              "检查 Gateway 可用性后刷新",
            ),
          ],
        }),
      ),
    ],
  ],
]);

let projects: Project[] = [
  {
    id: 1,
    path: "/Users/demo/Projects/debrief",
    name: "debrief",
    client: null,
    pinned: true,
    hidden: false,
    brainLinked: false,
    lastActivityAt: hoursAgo(0.4),
    latestSession: sessions.get(1)?.[0] ?? null,
    liveStatus: {
      pid: 42881,
      tool: "codex",
      tmuxTarget: "debrief:0.0",
      detectedAt: hoursAgo(0.01),
    },
    summaryState: "ready",
  },
  {
    id: 2,
    path: "/Users/demo/Projects/api-console",
    name: "api-console",
    client: "Demo Labs",
    pinned: false,
    hidden: false,
    brainLinked: true,
    lastActivityAt: hoursAgo(2),
    latestSession: sessions.get(2)?.[0] ?? null,
    liveStatus: null,
    summaryState: "ready",
  },
  {
    id: 3,
    path: "/Users/demo/Projects/proposal-portal",
    name: "proposal-portal",
    client: "Sample Co",
    pinned: true,
    hidden: false,
    brainLinked: false,
    lastActivityAt: hoursAgo(8),
    latestSession: sessions.get(3)?.[0] ?? null,
    liveStatus: null,
    summaryState: "ready",
  },
  {
    id: 4,
    path: "/Users/demo/Projects/research-catalog",
    name: "research-catalog",
    client: "Example Co",
    pinned: false,
    hidden: false,
    brainLinked: false,
    lastActivityAt: hoursAgo(96),
    latestSession: sessions.get(4)?.[0] ?? null,
    liveStatus: null,
    summaryState: "ready",
  },
  {
    id: 5,
    path: "/Users/demo/Projects/session-index",
    name: "session-index",
    client: null,
    pinned: false,
    hidden: false,
    brainLinked: false,
    lastActivityAt: hoursAgo(0.2),
    latestSession: sessions.get(5)?.[0] ?? null,
    liveStatus: null,
    summaryState: "awaiting-summary",
  },
  {
    id: 6,
    path: "/Users/demo/Projects/summary-worker",
    name: "summary-worker",
    client: null,
    pinned: false,
    hidden: true,
    brainLinked: false,
    lastActivityAt: hoursAgo(3),
    latestSession: sessions.get(6)?.[0] ?? null,
    liveStatus: null,
    summaryState: "degraded",
  },
];

const d012Summary = summary(
  1201,
  1201,
  [
    "Git phase-4/runtime-fix; dirty; last commit test: fixture",
    "developer: Preserve internal transport scaffolding.",
    "<environment_context>",
    "  <cwd>/Users/demo/Projects/d012-summary-fixture</cwd>",
    "</environment_context>",
    "user: Continue the D-012 work.",
    "assistant: ## Verified D-012 outcome",
    "",
    "- Historical fallback now selects the latest Agent outcome.",
    "- Original turn evidence remains unchanged.",
    "- Safe Markdown preserves lists and fenced code.",
    "",
    "The long preview intentionally keeps the full Markdown document in the accessibility tree while the visual inspector starts compact. Expanding the summary enables its code-copy action without changing the source summary or raw conversation.",
    "",
    "```ts",
    "const presentation = {",
    '  source: "rules-fallback",',
    "  sanitized: true,",
    "};",
    "```",
    "",
    "<oai-mem-citation>",
    "<citation_entries>",
    "MEMORY.md:1-2|note=[fixture transport]",
    "</citation_entries>",
    "</oai-mem-citation>",
  ].join("\n"),
  {
    model: "rules-fallback",
    openItems: [
      "Verify `Copy code` preserves indentation.",
      "Confirm the compact preview at 320 and 408 pixels.",
    ],
    nextSteps: ["Run the focused **D-012** accessibility gate."],
    decisions: [
      "Keep the original turn as canonical evidence.",
      "Disable code actions only while a long summary is visually collapsed.",
    ],
    keyFiles: [
      "packages/app/src/lib/summary-presentation.ts",
      "packages/app/src/components/MarkdownContent.tsx",
    ],
  },
);

const d012Session = session(
  1201,
  1201,
  "codex",
  "phase-4/runtime-fix",
  hoursAgo(0.1),
  d012Summary,
);

const d012Sessions = new Map<number, Session[]>([[1201, [d012Session]]]);

const d012Projects: Project[] = [
  {
    id: 1201,
    path: "/Users/demo/Projects/d012-summary-fixture",
    name: "d012-summary-fixture",
    client: "QA fixture",
    pinned: true,
    hidden: false,
    brainLinked: false,
    lastActivityAt: hoursAgo(0.1),
    latestSession: d012Session,
    liveStatus: null,
    summaryState: "degraded",
  },
];

const projectLocationProjects: Project[] = [{ ...d012Projects[0]!, id: 1910, name: "project-location-fixture", latestSession: null, liveStatus: null, summaryState: "awaiting-summary", path: "/Users/demo/客戶 專案/研究與開發/Long folder with spaces/$(echo inert);[draft] 'quotes' & more/保留完整資料夾位置/" }];
const projectLocationSessions = new Map<number, Session[]>([[1910, []]]);

const summaryLinksLatest: Session = { ...d012Session, id: 1511, projectId: 1510, summary: summary(2511, 1511, "Current handoff includes a [visible reference](https://example.com/current?source=summary#evidence).") };
const summaryLinksOlder: Session = { ...d012Session, id: 1510, projectId: 1510, summary: summary(2510, 1510, "Historical evidence remains exact. ".repeat(24) + "\n\n[Expanded reference](https://example.com/history)\n\n![Blocked image](https://example.com/no-image.png)") };
const summaryLinksProjects: Project[] = [{ ...d012Projects[0]!, id: 1510, name: "summary-links-fixture", path: "/Users/demo/Projects/summary-links-fixture", latestSession: summaryLinksLatest }];
const summaryLinksSessions = new Map<number, Session[]>([[1510, [summaryLinksLatest, summaryLinksOlder]]]);

const longHistoryEntries: Session[] = Array.from({ length: 105 }, (_, index) => ({
  ...d012Session, id: 16000 - index, projectId: 1600, tool: index % 2 ? "claude-code" : "codex", startedAt: new Date(2026, 8, 5 - index - (index >= 40 ? 1 : 0), 10).toISOString(), endedAt: new Date(2026, 8, 5 - index - (index >= 40 ? 1 : 0), 12).toISOString(), gitBranch: `history/checkpoint-${index + 1}`,
  summary: summary(26000 - index, 16000 - index, `Checkpoint ${index + 1}: retained the exact session handoff.`, { nextSteps: [`Continue checkpoint ${index + 1}.`] }),
}));
const longHistoryProjects: Project[] = [{ ...d012Projects[0]!, id: 1600, name: "long-history-fixture", path: "/Users/demo/Projects/long-history-fixture", latestSession: longHistoryEntries[0]!, summaryState: "ready" }];
const antigravitySession: Session = { ...d012Session, id: 17000, projectId: 1700, tool: "antigravity", usage: null, gitBranch: null,
  summary: summary(27000, 17000, "已修正登入流程並完成驗證。") };
const antigravityProjects: Project[] = [{ ...d012Projects[0]!, id: 1700, name: "antigravity-cli-fixture", path: "/Users/demo/Projects/antigravity-cli-fixture", latestSession: antigravitySession,
  liveStatus: { pid: 170, tool: "antigravity", tmuxTarget: null, detectedAt: hoursAgo(0) } }];
const antigravitySessions = new Map<number, Session[]>([[1700, [antigravitySession, { ...d012Session, id: 16999, projectId: 1700 }]]]);

const longHistorySessions = new Map<number, Session[]>([[1600, longHistoryEntries]]);

const previousHandoffOlder: Session = {
  ...d012Session, id: 1310, projectId: 1310, tool: "claude-code", gitBranch: "handoff/previous-checkpoint", startedAt: hoursAgo(9), endedAt: hoursAgo(8),
  summary: summary(2310, 1310, "The previous checkpoint restored conversation refresh and preserved the original evidence.", {
    generatedAt: hoursAgo(7.9),
    nextSteps: ["Review the retained conversation before continuing the new work."],
    openItems: ["Previous verification notes are available in the original conversation."],
    decisions: ["Keep older handoff context explicitly dated."], keyFiles: ["src/conversation.ts"],
    blocked: true, blockedReason: "Previous session was waiting for fixture feedback.",
  }),
};
const previousHandoffLatest: Session = { ...d012Session, id: 1311, projectId: 1310, gitBranch: "handoff/new-work", endedAt: hoursAgo(0.1), summary: null };
const previousHandoffProjects: Project[] = [{ ...d012Projects[0]!, id: 1310, name: "pending-handoff-fixture", path: "/Users/demo/Projects/pending-handoff-fixture", latestSession: previousHandoffLatest, summaryState: "awaiting-summary" }];
const previousHandoffSessions = new Map<number, Session[]>([[1310, [previousHandoffLatest, previousHandoffOlder]]]);

const usage = (
  provider: "claude-code" | "codex",
  model: string | null,
  values: Partial<SessionUsage> = {},
): SessionUsage => ({
  provider,
  model,
  inputTokens: 10_000,
  baseInputTokens: 1_000,
  cacheReadInputTokens: 7_500,
  cacheCreationInputTokens: 1_500,
  outputTokens: 2_000,
  reasoningOutputTokens: null,
  providerTotalTokens: null,
  totalTokens: 12_000,
  observedAt: hoursAgo(0.1),
  coverage: "complete",
  coveredFromOffset: 0,
  coveredToOffset: 120_000,
  ...values,
});

const d013Session = (
  id: number,
  projectId: number,
  tool: "claude-code" | "codex",
  projectName: string,
  latestUsage: SessionUsage | null,
): Session =>
  session(
    id,
    projectId,
    tool,
    "phase-4/session-usage",
    hoursAgo(projectId - 1_300),
    summary(
      id + 10_000,
      id,
      demoText(
        `${projectName} preserves provider-native model and session usage evidence.`,
        `${projectName} 保留 provider-native model 與 session usage evidence。`,
        `${projectName} 保留 provider-native 模型与会话用量证据。`,
      ),
      {
        nextSteps: [
          demoText(
            "Verify Token usage and coverage presentation.",
            "驗證 Token 用量與 coverage 呈現。",
            "验证 Token 用量与 coverage 显示。",
          ),
        ],
      },
    ),
    latestUsage,
  );

const d013Sessions = new Map<number, Session[]>([
  [
    1_301,
    [
      d013Session(
        13_011,
        1_301,
        "claude-code",
        "Claude complete",
        usage("claude-code", "claude-opus-5-20260731", {
          inputTokens: 12_500,
          baseInputTokens: 1_200,
          cacheReadInputTokens: 9_500,
          cacheCreationInputTokens: 1_800,
          outputTokens: 2_820,
          totalTokens: 15_320,
        }),
      ),
    ],
  ],
  [
    1_302,
    [
      d013Session(
        13_021,
        1_302,
        "codex",
        "Codex live",
        usage("codex", "gpt-5.6-sol", {
          inputTokens: 120_000,
          baseInputTokens: null,
          cacheReadInputTokens: 40_000,
          cacheCreationInputTokens: 0,
          outputTokens: 8_000,
          reasoningOutputTokens: 2_000,
          providerTotalTokens: 128_000,
          totalTokens: 128_000,
        }),
      ),
    ],
  ],
  [
    1_303,
    [
      d013Session(
        13_031,
        1_303,
        "claude-code",
        "Partial index",
        usage("claude-code", "claude-sonnet-4-5", {
          inputTokens: 3_200,
          baseInputTokens: 200,
          cacheReadInputTokens: 2_500,
          cacheCreationInputTokens: 500,
          outputTokens: 1_000,
          totalTokens: 4_200,
          coverage: "partial",
          coveredFromOffset: 48_000,
        }),
      ),
    ],
  ],
  [
    1_304,
    [
      d013Session(
        13_041,
        1_304,
        "codex",
        "Usage missing",
        null,
      ),
    ],
  ],
  [
    1_305,
    [
      d013Session(
        13_051,
        1_305,
        "claude-code",
        "Explicit zero",
        usage("claude-code", "claude-haiku-4-5", {
          inputTokens: 0,
          baseInputTokens: 0,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          coveredToOffset: 0,
        }),
      ),
    ],
  ],
  [
    1_306,
    [
      d013Session(
        13_061,
        1_306,
        "codex",
        "Large long model",
        usage(
          "codex",
          "gpt-5.6-sol-2026-07-31-high-reasoning-preview-ultra-long-provider-native-identifier",
          {
            inputTokens: 15_000_000,
            baseInputTokens: null,
            cacheReadInputTokens: 10_000_000,
            cacheCreationInputTokens: 0,
            outputTokens: 789_321,
            reasoningOutputTokens: 456_789,
            providerTotalTokens: 15_789_321,
            totalTokens: 15_789_321,
          },
        ),
      ),
    ],
  ],
]);

const d013Projects: Project[] = [
  {
    id: 1_301,
    path: "/Users/demo/Projects/claude-complete",
    name: "claude-complete",
    client: "Usage QA",
    pinned: true,
    hidden: false,
    brainLinked: false,
    lastActivityAt: hoursAgo(1),
    latestSession: d013Sessions.get(1_301)?.[0] ?? null,
    liveStatus: null,
    summaryState: "ready",
  },
  {
    id: 1_302,
    path: "/Users/demo/Projects/codex-live",
    name: "codex-live",
    client: "Usage QA",
    pinned: true,
    hidden: false,
    brainLinked: false,
    lastActivityAt: hoursAgo(0.1),
    latestSession: d013Sessions.get(1_302)?.[0] ?? null,
    liveStatus: {
      pid: 42_881,
      tool: "codex",
      tmuxTarget: "usage-qa:0.0",
      detectedAt: hoursAgo(0.01),
    },
    summaryState: "ready",
  },
  {
    id: 1_303,
    path: "/Users/demo/Projects/partial-index",
    name: "partial-index",
    client: "Usage QA",
    pinned: false,
    hidden: false,
    brainLinked: false,
    lastActivityAt: hoursAgo(2),
    latestSession: d013Sessions.get(1_303)?.[0] ?? null,
    liveStatus: null,
    summaryState: "ready",
  },
  {
    id: 1_304,
    path: "/Users/demo/Projects/usage-missing",
    name: "usage-missing",
    client: "Usage QA",
    pinned: false,
    hidden: false,
    brainLinked: false,
    lastActivityAt: hoursAgo(3),
    latestSession: d013Sessions.get(1_304)?.[0] ?? null,
    liveStatus: null,
    summaryState: "ready",
  },
  {
    id: 1_305,
    path: "/Users/demo/Projects/explicit-zero",
    name: "explicit-zero",
    client: "Usage QA",
    pinned: false,
    hidden: false,
    brainLinked: false,
    lastActivityAt: hoursAgo(4),
    latestSession: d013Sessions.get(1_305)?.[0] ?? null,
    liveStatus: null,
    summaryState: "ready",
  },
  {
    id: 1_306,
    path: "/Users/demo/Projects/large-long-model",
    name: "large-long-model",
    client: "Usage QA",
    pinned: false,
    hidden: false,
    brainLinked: false,
    lastActivityAt: hoursAgo(5),
    latestSession: d013Sessions.get(1_306)?.[0] ?? null,
    liveStatus: null,
    summaryState: "ready",
  },
];

const runningDirectoryProjects: Project[] = [
  { id: 2_001, name: "Launch notes", folder: "10-07-Library-Launch", liveTool: "claude-code" as const, blocked: true, hidden: false },
  { id: 2_002, name: "API console", folder: "10-07-API-Console", liveTool: "codex" as const, blocked: false, hidden: false },
  { id: 2_003, name: "History only", folder: "10-07-Library-Launch-archive", liveTool: null, blocked: false, hidden: false },
  { id: 2_004, name: "Hidden live", folder: "10-07-Library-Launch-hidden", liveTool: "claude-code" as const, blocked: false, hidden: true },
  { id: 2_005, name: "History blocker", folder: "10-07-Review-Archive", liveTool: null, blocked: true, hidden: false },
].map<Project>(({ id, name, folder, liveTool, blocked, hidden }) => ({
  id,
  name,
  path: `/Users/demo/Projects/${folder}`,
  client: "Directory QA",
  pinned: false,
  hidden,
  brainLinked: false,
  lastActivityAt: hoursAgo(0.2),
  latestSession: session(
    id * 10,
    id,
    "codex",
    "fixture/directory-search",
    hoursAgo(0.2),
    summary(id * 100, id * 10, "Fictional launch notes retain their previous context.", {
      blocked,
      blockedReason: blocked ? "Waiting for fictional review." : null,
    }),
    usage("codex", "fixture-historical-codex", { totalTokens: 9_999 }),
  ),
  liveStatus: liveTool
    ? { pid: id, tool: liveTool, tmuxTarget: null, detectedAt: hoursAgo(0) }
    : null,
  summaryState: "ready",
}));
const runningDirectorySessions = new Map<number, Session[]>(
  runningDirectoryProjects.map((project) => [project.id, [project.latestSession!]]),
);

const d016Projects: Project[] = [
  ...d013Projects,
  ...d013Projects.map((project, index) => {
    const id = 1_401 + index;
    const latestSession = project.latestSession
      ? {
          ...project.latestSession,
          id: project.latestSession.id + 1_000,
          projectId: id,
          summary: project.latestSession.summary
            ? {
                ...project.latestSession.summary,
                id: project.latestSession.summary.id + 1_000,
                sessionId: project.latestSession.id + 1_000,
              }
            : null,
        }
      : null;
    return {
      ...project,
      id,
      path: `${project.path}-archive`,
      name: `${project.name}-archive`,
      latestSession,
      liveStatus: null,
    };
  }),
];

const d016Sessions = new Map<number, Session[]>(
  d016Projects.map((project) => [
    project.id,
    project.latestSession ? [project.latestSession] : [],
  ]),
);

const scaleProjects: Project[] = Array.from({ length: 194 }, (_, index) => {
  const source = d013Projects[index % d013Projects.length]!;
  const id = 20_000 + index;
  const latestSession = source.latestSession
    ? {
        ...source.latestSession,
        id: 30_000 + index,
        projectId: id,
        summary: source.latestSession.summary
          ? {
              ...source.latestSession.summary,
              id: 40_000 + index,
              sessionId: 30_000 + index,
            }
          : null,
      }
    : null;
  return {
    ...source,
    id,
    path: `/Users/demo/Projects/scale-project-${index + 1}`,
    name: `scale-project-${String(index + 1).padStart(3, "0")}`,
    client: index % 4 === 0 ? "Scale QA" : null,
    pinned: index % 17 === 0,
    hidden: false,
    latestSession,
    liveStatus: index % 29 === 0 ? source.liveStatus : null,
  };
});

const scaleSessions = new Map<number, Session[]>(
  scaleProjects.map((project) => [
    project.id,
    project.latestSession ? [project.latestSession] : [],
  ]),
);

return {
  now,
  hoursAgo,
  projects,
  sessions,
  d012Projects,
  d012Sessions,
  projectLocationProjects,
  projectLocationSessions,
  summaryLinksProjects,
  summaryLinksSessions,
  longHistoryProjects,
  longHistorySessions,
  antigravityProjects,
  antigravitySessions,
  previousHandoffProjects,
  previousHandoffSessions,
  d013Projects,
  d013Sessions,
  runningDirectoryProjects,
  runningDirectorySessions,
  d016Projects,
  d016Sessions,
  scaleProjects,
  scaleSessions,
};
}

export class DemoRepository implements DashboardRepository {
  private readonly bootEpoch = Math.floor(Date.now() / 1_000) - 1_140;
  private runtimeStatus: RuntimeStatus;
  private revision = 1;
  private transcriptRevisions = new Map<number, number>();

  constructor(
    private readonly mode: "default" | "empty" | "error" = "default",
    runtimeMode: "healthy" | "setup" | "fallback" = "healthy",
    private readonly fixture:
      | "default"
      | "d012"
      | "d013"
      | "d014"
      | "d016"
      | "scale"
      | "prompt-source"
      | "prompt-provenance"
      | "earlier-turns"
      | "original-inputs"
      | "previous-handoff"
      | "antigravity"
      | "long-history"
      | "summary-links"
      | "running-directory"
      | "project-location" = "default",
    private readonly applicationsMode: "present" | "absent" = "present",
    private readonly h4bFault: "none" | "metadata-fail-once" = "none",
  ) {
    this.runtimeStatus = runtimeStatusFixture(runtimeMode, applicationsMode);
  }

  async loadIndexRevision(): Promise<string> {
    return `demo:${this.revision}`;
  }

  async loadSnapshot(): Promise<DashboardSnapshot> {
    if (this.mode === "error") {
      throw new Error(i18n.t("errors.demoIndexError"));
    }
    return {
      projects:
        this.mode === "empty"
          ? []
          : structuredClone(this.activeProjects()),
      loadedAt: new Date().toISOString(),
    };
  }

  async loadUsageDashboard(): Promise<UsageDashboardSnapshot> {
    if (this.mode === "error") {
      throw new Error(i18n.t("errors.demoIndexError"));
    }
    return {
      buckets: demoUsageBuckets(),
      supported: true,
      loadedAt: new Date().toISOString(),
    };
  }

  async loadAccountOverview(): Promise<AccountOverviewSnapshot> {
    if (this.mode === "error") {
      throw new Error(i18n.t("errors.demoIndexError"));
    }
    return demoAccountOverview();
  }

  async loadRecoverySnapshot(windowMinutes = 120): Promise<RecoverySnapshot> {
    if (this.mode === "error") {
      throw new Error(i18n.t("errors.demoIndexError"));
    }
    const nowEpoch = Math.floor(Date.now() / 1_000);
    const bootEpoch = this.bootEpoch;
    const bootIso = new Date(bootEpoch * 1_000).toISOString();
    const loadedAtIso = new Date(nowEpoch * 1_000).toISOString();
    if (this.mode === "empty") {
      return {
        bootTimeEpochSeconds: bootEpoch,
        bootTimeIso: bootIso,
        windowMinutes,
        loadedAtIso,
        items: [],
      };
    }

    const projects = this.activeProjects().filter((project) => !project.hidden);
    const p1 = projects[0];
    const p2 = projects[1] ?? p1;
    const p3 = projects[2] ?? p1;
    const p4 = projects[3] ?? p2;

    const items: RecoveryItem[] = [];
    if (p1) {
      items.push({
        sessionId: p1.latestSession?.id ?? 9001,
        projectId: p1.id,
        projectName: p1.name,
        projectPath: p1.path,
        projectClient: p1.client,
        tool: "claude-code",
        externalSessionId: "00000001-0000-4000-8000-000000000001",
        gitBranch: p1.latestSession?.gitBranch ?? "feat/localized-blog",
        startedAt: new Date((bootEpoch - 3_600) * 1_000).toISOString(),
        endedAt: new Date((bootEpoch - 109) * 1_000).toISOString(),
        lastActivityEpochSeconds: bootEpoch - 109,
        secondsBeforeBoot: 109,
        signal: "pre-reboot",
        inFlightReason: "queued-task-interrupted",
        livePid: null,
        liveTool: null,
        lastUserPrompt: demoText(
          "Translate the remaining 6 blog articles into zh-TW and ja, verify hreflang canonicals, and run build + link check.",
          "把剩餘 6 篇 Blog 文章翻成繁中與日文，核對 hreflang 與 canonical，並跑完 production build 與斷鏈檢查。",
          "把剩余 6 篇 Blog 文章翻成繁中与日文，核对 hreflang 与 canonical，并跑完 production build 与断链检查。",
        ),
        stateSummary: demoText(
          "4 of 6 localized posts written; stopped mid-write during parallel translation batch before reboot.",
          "已完成 6 篇中的 4 篇語系文章；在平行翻譯批次寫入中途遇重開機中斷。",
          "已完成 6 篇中的 4 篇语系文章；在平行翻译批次写入中途遇重启中断。",
        ),
        openItems: [
          demoText(
            "Finish remaining 2 localized posts and regenerate sitemap",
            "補完最後 2 篇語系文章並重建 sitemap",
            "补完最后 2 篇语系文章并重建 sitemap",
          ),
        ],
        nextSteps: [
          demoText(
            "Run git status to confirm written files, then finish the remaining 2 translations and pnpm build.",
            "先跑 git status 確認已寫入檔案，再補齊剩餘 2 篇並執行 pnpm build。",
            "先跑 git status 确认已写入文件，再补齐剩余 2 篇并执行 pnpm build。",
          ),
        ],
        blocked: false,
        blockedReason: null,
        summaryId: p1.latestSession?.summary?.id ?? null,
        acknowledged: false,
      });
    }
    if (p2) {
      items.push({
        sessionId: (p2.latestSession?.id ?? 9002) + 10000,
        projectId: p2.id,
        projectName: p2.name,
        projectPath: p2.path,
        projectClient: p2.client,
        tool: "antigravity",
        externalSessionId: "00000002-0000-4000-8000-000000000002",
        gitBranch: p2.latestSession?.gitBranch ?? "feature/art-direction-focus",
        startedAt: new Date((bootEpoch - 2_400) * 1_000).toISOString(),
        endedAt: new Date((bootEpoch - 137) * 1_000).toISOString(),
        lastActivityEpochSeconds: bootEpoch - 137,
        secondsBeforeBoot: 137,
        signal: "pre-reboot",
        inFlightReason: "tool-call-interrupted",
        livePid: null,
        liveTool: null,
        lastUserPrompt: demoText(
          "Run visual QA capture pass across /zh-TW, /en, and /ar (RTL) in Ego Lite Browser and fix any hero overflow.",
          "用 Ego Lite Browser 針對 /zh-TW、/en 與 /ar (RTL) 跑視覺 QA 截圖驗收，修正任何 Hero 溢位。",
          "用 Ego Lite Browser 针对 /zh-TW、/en 与 /ar (RTL) 跑视觉 QA 截图验收，修正任何 Hero 溢出。",
        ),
        stateSummary: demoText(
          "Production build (1455/1455 pages) and unit tests passed; interrupted while capturing RTL mobile viewport.",
          "Production build（1455/1455 頁）與單元測試已通過；在擷取 RTL 手機版畫面時中斷。",
          "Production build（1455/1455 页）与单元测试已通过；在截取 RTL 手机版画面时中断。",
        ),
        openItems: [
          demoText(
            "Verify /ar RTL mobile screenshot and commit visual QA report",
            "補驗 /ar RTL 手機版截圖並收尾 QA 報告",
            "补验 /ar RTL 手机版截图并收尾 QA 报告",
          ),
        ],
        nextSteps: [
          demoText(
            "Resume conversation and complete the /ar RTL capture check.",
            "接續對話並補跑 /ar RTL 截圖檢查。",
            "接续对话并补跑 /ar RTL 截图检查。",
          ),
        ],
        blocked: false,
        blockedReason: null,
        summaryId: null,
        acknowledged: false,
      });
    }
    if (p3) {
      items.push({
        sessionId: (p3.latestSession?.id ?? 9003) + 20000,
        projectId: p3.id,
        projectName: p3.name,
        projectPath: p3.path,
        projectClient: p3.client,
        tool: "codex",
        externalSessionId: "00000003-0000-4000-8000-000000000003",
        gitBranch: p3.latestSession?.gitBranch ?? "fix/webhook-retry",
        startedAt: new Date((bootEpoch - 5_400) * 1_000).toISOString(),
        endedAt: new Date((bootEpoch - 420) * 1_000).toISOString(),
        lastActivityEpochSeconds: bootEpoch - 420,
        secondsBeforeBoot: 420,
        signal: "pre-reboot",
        inFlightReason: "awaiting-agent-continuation",
        livePid: null,
        liveTool: null,
        lastUserPrompt: demoText(
          "Harden Stripe webhook idempotency keys and add integration tests covering duplicate delivery retries.",
          "強化 Stripe webhook 冪等鍵防重送保護，並補上重複投遞重試的整合測試。",
          "强化 Stripe webhook 幂等键防重送保护，并补上重复投递重试的集成测试。",
        ),
        stateSummary: demoText(
          "Idempotency middleware written; test suite finished just before shutdown without final verification summary.",
          "冪等 middleware 已寫完；測試剛跑完但尚未產生最終驗證摘要即關機。",
          "幂等 middleware 已写完；测试刚跑完但尚未生成最终验证摘要即关机。",
        ),
        openItems: [],
        nextSteps: [
          demoText(
            "Re-run vitest webhook suite and verify git diff before committing.",
            "重跑 vitest webhook 測試並核對 git diff。",
            "重跑 vitest webhook 测试并核对 git diff。",
          ),
        ],
        blocked: false,
        blockedReason: null,
        summaryId: null,
        acknowledged: false,
      });
    }
    if (p4) {
      items.push({
        sessionId: (p4.latestSession?.id ?? 9004) + 30000,
        projectId: p4.id,
        projectName: p4.name,
        projectPath: p4.path,
        projectClient: p4.client,
        tool: "claude-code",
        externalSessionId: "00000004-0000-4000-8000-000000000004",
        gitBranch: p4.latestSession?.gitBranch ?? "main",
        startedAt: new Date((bootEpoch - 1_800) * 1_000).toISOString(),
        endedAt: new Date((bootEpoch - 30) * 1_000).toISOString(),
        lastActivityEpochSeconds: bootEpoch - 30,
        secondsBeforeBoot: 30,
        signal: "restarted",
        inFlightReason: null,
        livePid: 76594,
        liveTool: "claude-code",
        lastUserPrompt: demoText(
          "Compare all 6 art-direction proposals and archive attachments to Idea Archive.",
          "比較六個美術方向提案並將附件歸檔進 Idea Archive。",
          "比较六个美术方向提案并将附件归档进 Idea Archive。",
        ),
        stateSummary: demoText(
          "Session already resumed and active in a live terminal (PID 76594).",
          "此專案已重新啟動並正在執行中（PID 76594）。",
          "此项目已重新启动并正在运行中（PID 76594）。",
        ),
        openItems: [],
        nextSteps: [],
        blocked: false,
        blockedReason: null,
        summaryId: null,
        acknowledged: false,
      });
    }

    return {
      bootTimeEpochSeconds: bootEpoch,
      bootTimeIso: bootIso,
      windowMinutes,
      loadedAtIso,
      items,
    };
  }

  async loadProjectDetail(projectId: number): Promise<ProjectDetail> {
    const project = this.activeProjects().find(
      (candidate) => candidate.id === projectId,
    );
    if (!project) throw new Error(i18n.t("errors.projectMissing"));
    return {
      project: structuredClone(project),
      sessions: structuredClone(this.activeSessions().get(projectId) ?? []),
    };
  }

  async loadSessionTurnLog(
    sessionId: number,
    limit = 20,
    cursor?: string,
  ): Promise<SessionTurnLogPage> {
    const currentSession = [...this.activeSessions().values()]
      .flat()
      .find((candidate) => candidate.id === sessionId);
    if (!currentSession) throw new Error(i18n.t("errors.turnLogMissing"));
    if (this.fixture === "antigravity") {
      const revision = `demo-agy-${sessionId}`;
      const before = cursor ? Number(cursor.split(":")[1]) : 23;
      if (cursor && (!cursor.startsWith(`${revision}:`) || !Number.isInteger(before) || before <= 0 || before >= 23)) throw new TurnLogPageError("stale");
      const start = Math.max(0, before - Math.min(Math.max(1, limit), 20));
      const turns: SessionTurnLogPage["turns"] = Array.from({ length: before - start }, (_, index) => ({
        ordinal: start + index + 1, timestamp: demoDatasets().hoursAgo(1), promptSource: "user",
        userPrompt: `  原始 Antigravity 輸入第 ${start + index + 1} 筆\n\n請修正登入問題。\n`,
        assistantResponse: "已修正登入流程。\n\n```ts\nreturn true;\n```",
      }));
      return { sessionId, turns, totalTurns: 23, hasEarlier: start > 0, skippedLines: 0, limit: 20, nextCursor: start > 0 ? `${revision}:${start}` : null, sourceRevision: revision, returnedBytes: turns.reduce((sum, turn) => sum + turnBytes(turn), 0) };
    }
    if (this.fixture === "earlier-turns" || this.fixture === "original-inputs") {
      const inputsOnly = this.fixture === "original-inputs";
      if (!cursor) this.transcriptRevisions.set(sessionId, (this.transcriptRevisions.get(sessionId) ?? 0) + 1);
      const sourceRevision = `demo-turns-${sessionId}-${this.transcriptRevisions.get(sessionId)}`;
      const [cursorRevision, boundary] = cursor?.split(":") ?? [sourceRevision, "87"];
      const before = Number(boundary);
      if (cursorRevision !== sourceRevision || !Number.isInteger(before) || before <= 0 || before > 87) throw new TurnLogPageError("stale");
      const start = Math.max(0, before - Math.min(Math.max(1, limit), 20));
      const turns: SessionTurnLogPage["turns"] = Array.from({ length: before - start }, (_, index) => {
        const ordinal = start + index + 1;
        const system = !inputsOnly && ordinal % 13 === 0;
        return { ordinal, timestamp: inputsOnly ? new Date(Date.UTC(2026, 10, 9, 0, ordinal)).toISOString() : null, promptSource: system ? "system" : ordinal % 3 === 0 ? "user" : "unconfirmed",
          userPrompt: system ? `<environment_context>Fixture context ${ordinal}</environment_context>` : `Original turn ${ordinal} · 對話證據 🌏\n\nKeep this exact request and its original position. ${"可讀取較早對話，保留內容與順序。".repeat(3)}`,
          assistantResponse: inputsOnly ? null : `Original answer ${ordinal} remains paired with its request.` };
      });
      return { inputsOnly, sessionId, turns, totalTurns: 87, hasEarlier: start > 0, skippedLines: 0, limit: 20, nextCursor: start > 0 ? `${sourceRevision}:${start}` : null, firstCursor: inputsOnly && start > 0 ? `${sourceRevision}:1` : null, sourceRevision, returnedBytes: turns.reduce((sum, turn) => sum + turnBytes(turn), 0) };
    }
    if (cursor) throw new TurnLogPageError("stale");
    if (this.fixture === "prompt-provenance") {
      return {
        sessionId,
        turns: [
          { ordinal: 1, timestamp: currentSession.startedAt, promptSource: "system", userPrompt: "# AGENTS.md instructions for /demo/project\n\n<INSTRUCTIONS>Preserve source evidence.</INSTRUCTIONS>", assistantResponse: null },
          { ordinal: 2, timestamp: null, promptSource: "unconfirmed", userPrompt: "Why does the conversation stop refreshing?\nPlease keep the current answer visible.", assistantResponse: "The previous answer stays visible while the conversation reloads." },
          { ordinal: 3, timestamp: null, promptSource: "user", userPrompt: "Keep the confirmed request easy to find.", assistantResponse: "Confirmed requests appear first." },
          { ordinal: 4, timestamp: null, promptSource: "unconfirmed", userPrompt: "Explain this quoted example: `<environment_context>demo</environment_context>`", assistantResponse: null },
          { ordinal: 5, timestamp: null, promptSource: "system", userPrompt: "<environment_context>\n<cwd>/demo/project</cwd>\n</environment_context>", assistantResponse: null },
        ],
        totalTurns: 5, hasEarlier: false, skippedLines: 0,
        limit: Math.max(1, Math.min(limit, 20)),
      };
    }
    if (this.fixture === "prompt-source") {
      return {
        sessionId,
        turns: [
          {
            ordinal: 1,
            timestamp: currentSession.startedAt,
            promptSource: "system",
            userPrompt: [
              "<environment_context>",
              "  <cwd>/Users/demo/Projects/d012-summary-fixture</cwd>",
              "  <shell>zsh</shell>",
              "</environment_context>",
            ].join("\n"),
            assistantResponse: null,
          },
          {
            ordinal: 2,
            timestamp: currentSession.endedAt,
            promptSource: "user",
            userPrompt:
              "Validate [the release notes](https://example.invalid/docs) and preserve the original evidence.",
            assistantResponse: "The user-requested validation is complete.",
          },
        ],
        totalTurns: 2,
        hasEarlier: false,
        skippedLines: 0,
        limit: Math.max(1, Math.min(limit, 20)),
      };
    }
    if (this.fixture === "d014") {
      return {
        sessionId,
        turns: [
          {
            ordinal: 23,
            timestamp: currentSession.startedAt,
            promptSource: "user",
            userPrompt:
              "Keep this exact user prompt.\n\nPreserve its spacing and punctuation.",
            assistantResponse:
              "This exact Agent response remains local.\n\nNo earlier turn is implied.",
          },
          {
            ordinal: 24,
            timestamp: currentSession.endedAt,
            promptSource: "user",
            userPrompt:
              "Verify the scoped copy controls without selecting rendered text.",
            assistantResponse:
              "Verified: prompt, response, and loaded-log copy states remain independent.",
          },
        ],
        totalTurns: 24,
        hasEarlier: true,
        skippedLines: 0,
        limit: Math.max(1, Math.min(limit, 20)),
      };
    }
    if (this.fixture === "d012") {
      return {
        sessionId,
        turns: [
          {
            ordinal: 1,
            timestamp: currentSession.startedAt,
            promptSource: "user",
            userPrompt: [
              "Validate the original evidence renderer.",
              "",
              '<script data-fixture="true">window.bad = true</script>',
              "![remote fixture](https://tracker.invalid/fixture.png)",
              "[External fixture link](https://example.invalid/docs)",
            ].join("\n"),
            assistantResponse: [
              "## Agent response",
              "",
              "The raw response remains authoritative.",
              "",
              "```json",
              "{",
              '  "status": "verified",',
              '  "source": "original-turn"',
              "}",
              "```",
              "",
              "```bash",
              "pnpm --filter @debrief/app test",
              "```",
            ].join("\n"),
          },
        ],
        totalTurns: 1,
        hasEarlier: false,
        skippedLines: 0,
        limit: Math.max(1, Math.min(limit, 20)),
      };
    }
    return {
      sessionId,
      turns: [
        {
          ordinal: 1,
          timestamp: currentSession.startedAt,
          promptSource: "user" as const,
          userPrompt: demoText(
            "Confirm the current progress, preserve existing data, and complete the next verifiable step.",
            "請確認目前進度，保留既有資料，並完成下一個可驗證的步驟。",
            "请确认当前进度，保留现有数据，并完成下一个可验证的步骤。",
          ),
          assistantResponse: demoText(
            "I reviewed the current state and completed the safe in-scope update. The next step is to run the corresponding gate.",
            "已讀取目前狀態並完成安全範圍內的更新；下一步是執行對應 gate。",
            "已读取当前状态并完成安全范围内的更新；下一步是运行对应 gate。",
          ),
        },
        {
          ordinal: 2,
          timestamp: currentSession.endedAt,
          promptSource: "user" as const,
          userPrompt: [
            "# Release checklist",
            "",
            "- Preserve context",
            "- Run the gate",
            "",
            "| Check | State |",
            "| --- | --- |",
            "| Build | Passed |",
            "",
            "```ts",
            "const ready = true;",
            "```",
          ].join("\n"),
          assistantResponse: demoText(
            "## Result\n\nThe implementation is complete. Verification and delivery remain.",
            "## Result\n\n目前 implementation 已完成，剩餘工作是驗證與交付。",
            "## 结果\n\n当前实现已完成，剩余工作是验证与交付。",
          ),
        },
      ].slice(-Math.max(1, Math.min(limit, 20))),
      totalTurns: 2,
      hasEarlier: false,
      skippedLines: 0,
      limit: Math.max(1, Math.min(limit, 20)),
    };
  }

  async loadRuntimeStatus(): Promise<RuntimeStatus> {
    return structuredClone(this.runtimeStatus);
  }

  async installDaemon(): Promise<RuntimeStatus> {
    this.runtimeStatus = runtimeStatusFixture(
      "healthy",
      this.applicationsMode,
    );
    return structuredClone(this.runtimeStatus);
  }

  async openPrivacySecurity(): Promise<void> {}

  async openExternalUrl(): Promise<void> {}

  async setAcknowledged(
    summaryId: number,
    acknowledged: boolean,
  ): Promise<void> {
    const datasets = demoDatasets();
    datasets.projects = datasets.projects.map((project) => {
      if (project.latestSession?.summary?.id !== summaryId) return project;
      return {
        ...project,
        latestSession: {
          ...project.latestSession,
          summary: { ...project.latestSession.summary, acknowledged },
        },
      };
    });
    this.revision += 1;
  }

  async updateProject(
    projectId: number,
    patch: ProjectPatch,
  ): Promise<void> {
    if (
      this.h4bFault === "metadata-fail-once" &&
      (patch.name !== undefined || patch.client !== undefined)
    ) {
      const attempt = incrementH4BMetadataAttempts();
      if (attempt === 1) {
        await waitForH4BMetadataRelease();
        throw new Error(i18n.t("errors.projectMetadataSaveFailed"));
      }
    }
    const datasets = demoDatasets();
    datasets.projects = datasets.projects.map((project) =>
      project.id === projectId ? { ...project, ...patch } : project,
    );
    this.revision += 1;
  }

  async openTerminal(): Promise<void> {}
  async resumeAgentInTerminal(): Promise<void> {}
  async openEditor(): Promise<void> {}
  async openVisualStudioCode(): Promise<void> {}
  async openWarp(): Promise<void> {}
  async copyRecap(recap: string): Promise<void> {
    await navigator.clipboard.writeText(recap);
  }
  async reportFirstPaint(): Promise<null> {
    return null;
  }

  private activeProjects(): Project[] {
    const datasets = demoDatasets();
    if (this.fixture === "antigravity") return datasets.antigravityProjects;
    if (this.fixture === "running-directory") return datasets.runningDirectoryProjects;
    if (this.fixture === "project-location") return datasets.projectLocationProjects;
    if (this.fixture === "summary-links") return datasets.summaryLinksProjects;
    if (this.fixture === "long-history") return datasets.longHistoryProjects;
    if (this.fixture === "previous-handoff") return datasets.previousHandoffProjects;
    if (this.fixture === "d012" || this.fixture === "prompt-source" || this.fixture === "prompt-provenance" || this.fixture === "earlier-turns" || this.fixture === "original-inputs") {
      return datasets.d012Projects;
    }
    if (this.fixture === "d013") return datasets.d013Projects;
    if (this.fixture === "d016") return datasets.d016Projects;
    if (this.fixture === "scale") return datasets.scaleProjects;
    return datasets.projects;
  }

  private activeSessions(): Map<number, Session[]> {
    const datasets = demoDatasets();
    if (this.fixture === "antigravity") return datasets.antigravitySessions;
    if (this.fixture === "running-directory") return datasets.runningDirectorySessions;
    if (this.fixture === "project-location") return datasets.projectLocationSessions;
    if (this.fixture === "summary-links") return datasets.summaryLinksSessions;
    if (this.fixture === "long-history") return datasets.longHistorySessions;
    if (this.fixture === "previous-handoff") return datasets.previousHandoffSessions;
    if (this.fixture === "d012" || this.fixture === "prompt-source" || this.fixture === "prompt-provenance" || this.fixture === "earlier-turns" || this.fixture === "original-inputs") {
      return datasets.d012Sessions;
    }
    if (this.fixture === "d013") return datasets.d013Sessions;
    if (this.fixture === "d016") return datasets.d016Sessions;
    if (this.fixture === "scale") return datasets.scaleSessions;
    return datasets.sessions;
  }
}

function demoUsageBuckets(): UsageDashboardSnapshot["buckets"] {
  const { now } = demoDatasets();
  const models = {
    codex: "gpt-5.6-sol",
    "claude-code": "claude-opus-4-1",
  } as const;
  return Array.from({ length: 30 }, (_, index) => {
    const day = new Date(now - (29 - index) * 24 * 60 * 60 * 1_000)
      .toISOString()
      .slice(0, 10);
    return (["codex", "claude-code"] as const).map((tool, toolIndex) => {
      const active = (index + toolIndex) % (toolIndex + 3) !== 0;
      const knownSessions = active ? ((index + toolIndex) % 5) + 1 : 0;
      const base = knownSessions * (tool === "codex" ? 780_000 : 420_000);
      return {
        day,
        tool,
        model: models[tool],
        indexedSessions: knownSessions + (index % 3),
        observedSessions: knownSessions,
        knownTotalSessions: knownSessions,
        completeSessions: knownSessions,
        partialSessions: 0,
        totalTokens: base,
        inputTokens: Math.round(base * 0.94),
        cacheReadInputTokens: Math.round(base * 0.71),
        cacheCreationInputTokens: Math.round(base * 0.04),
        outputTokens: Math.round(base * 0.06),
        reasoningOutputTokens: Math.round(base * 0.01),
      };
    });
  }).flat();
}

function demoAccountOverview(): AccountOverviewSnapshot {
  const loadedAtEpochSeconds = Math.floor(Date.now() / 1_000);
  return {
    loadedAtEpochSeconds,
    unattributedActivity30d: [
      {
        tool: "codex",
        activity: {
          totalTokens: 64_000_000,
          requestCount: 312,
          lastUsedAtEpochSeconds: loadedAtEpochSeconds - 240,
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
        lastActivityAtEpochSeconds: loadedAtEpochSeconds - 160,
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
        lastActivityAtEpochSeconds: loadedAtEpochSeconds - 300,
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
        lastActivityAtEpochSeconds: loadedAtEpochSeconds - 540,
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
        lastActivityAtEpochSeconds: loadedAtEpochSeconds - 720,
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
        id: "demo-codex-primary",
        tool: "codex",
        kind: "account",
        displayName: "Alex Chen",
        email: "alex@example.invalid",
        organization: "Example Studio",
        plan: "team",
        profileNames: ["Codex Work", "Codex Review"],
        activeNative: true,
        activeInCcSwitch: true,
        source: "native-and-cc-switch",
        activity30d: {
          totalTokens: 1_840_000_000,
          requestCount: 8_420,
          lastUsedAtEpochSeconds: loadedAtEpochSeconds - 180,
        },
      },
      {
        id: "demo-codex-secondary",
        tool: "codex",
        kind: "account",
        displayName: "Research",
        email: "research@example.invalid",
        organization: null,
        plan: "pro",
        profileNames: ["Codex Research"],
        activeNative: false,
        activeInCcSwitch: false,
        source: "cc-switch",
        activity30d: {
          totalTokens: 286_000_000,
          requestCount: 1_126,
          lastUsedAtEpochSeconds: loadedAtEpochSeconds - 86_400,
        },
      },
      {
        id: "demo-claude-native",
        tool: "claude-code",
        kind: "account",
        displayName: "Alex Chen",
        email: "claude@example.invalid",
        organization: "Example Studio",
        plan: "pro",
        profileNames: [],
        activeNative: true,
        activeInCcSwitch: false,
        source: "native",
        activity30d: null,
      },
      {
        id: "demo-claude-profile",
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
        activity30d: {
          totalTokens: 724_000_000,
          requestCount: 3_418,
          lastUsedAtEpochSeconds: loadedAtEpochSeconds - 620,
        },
      },
    ],
  };
}

function incrementH4BMetadataAttempts(): number {
  const stored = Number.parseInt(
    window.sessionStorage.getItem(H4B_METADATA_ATTEMPTS_KEY) ?? "0",
    10,
  );
  const next = (Number.isFinite(stored) ? stored : 0) + 1;
  window.sessionStorage.setItem(H4B_METADATA_ATTEMPTS_KEY, String(next));
  return next;
}

function waitForH4BMetadataRelease(): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const release = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timeout);
      window.removeEventListener(H4B_METADATA_RELEASE_EVENT, release);
      resolve();
    };
    const timeout = window.setTimeout(
      release,
      H4B_METADATA_RELEASE_TIMEOUT_MS,
    );
    window.addEventListener(H4B_METADATA_RELEASE_EVENT, release, {
      once: true,
    });
  });
}

function runtimeStatusFixture(
  mode: "healthy" | "setup" | "fallback",
  applicationsMode: "present" | "absent",
): RuntimeStatus {
  const needsSetup = mode === "setup";
  const fallback = mode === "fallback";
  return {
    daemon: {
      label: "com.tenten.debrief-daemon",
      installed: !needsSetup,
      running: !needsSetup,
      pid: needsSetup ? null : 5151,
      state: needsSetup ? null : "running",
      runtimeVersion: needsSetup ? null : "0.1.0",
    },
    config: {
      exists: !needsSetup && !fallback,
      gatewayConfigured: !needsSetup && !fallback,
      summaryModelConfigured: !needsSetup && !fallback,
    },
    applications: {
      visualStudioCode: applicationsMode === "present",
      warp: applicationsMode === "present",
      editor:
        applicationsMode === "present"
          ? {
              kind: "visual-studio-code",
              name: "Visual Studio Code",
              available: true,
            }
          : null,
    },
    databaseExists: true,
  };
}

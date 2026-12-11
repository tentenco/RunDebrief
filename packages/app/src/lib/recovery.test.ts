import { describe, expect, it } from "vitest";
import {
  buildBatchRecoveryMarkdown,
  buildContinuationPrompt,
  buildResumeCommand,
  countPendingRecoveryItems,
  dismissRebootBanner,
  formatBeforeBootDuration,
  isRebootBannerDismissed,
  readRecoveryTriage,
  shellQuote,
  writeRecoveryTriage,
} from "./recovery";
import type { RecoveryItem, RecoverySnapshot } from "../types";

function makeItem(overrides: Partial<RecoveryItem> = {}): RecoveryItem {
  return {
    sessionId: 101,
    projectId: 1,
    projectName: "Alpha Website",
    projectPath: "/Users/demo/work/alpha's-site",
    projectClient: "Alpha",
    tool: "claude-code",
    externalSessionId: "00000001-0000-4000-8000-000000000001",
    gitBranch: "feat/localized-blog",
    startedAt: "2026-12-11T03:00:00Z",
    endedAt: "2026-12-11T04:25:27Z",
    lastActivityEpochSeconds: 1796963127,
    secondsBeforeBoot: 110,
    signal: "pre-reboot",
    inFlightReason: "queued-task-interrupted",
    livePid: null,
    liveTool: null,
    lastUserPrompt: "Translate remaining 6 posts into zh-TW",
    stateSummary: "4 of 6 translated before reboot",
    openItems: ["Translate remaining 2 posts"],
    nextSteps: ["Run pnpm build and verify links"],
    blocked: false,
    blockedReason: null,
    summaryId: 50,
    acknowledged: false,
    ...overrides,
  };
}

describe("recovery helpers", () => {
  it("quotes project paths safely and builds exact resume commands for all 3 tools", () => {
    expect(shellQuote("/tmp/my 'project'")).toBe("'/tmp/my '\\''project'\\'''");

    expect(buildResumeCommand(makeItem())).toBe(
      "cd '/Users/demo/work/alpha'\\''s-site' && claude --resume 00000001-0000-4000-8000-000000000001",
    );
    expect(
      buildResumeCommand(
        makeItem({
          projectPath: "/tmp/codex-app",
          tool: "codex",
          externalSessionId: "00000003-0000-4000-8000-000000000003",
        }),
      ),
    ).toBe(
      "cd '/tmp/codex-app' && codex resume 00000003-0000-4000-8000-000000000003",
    );
    expect(
      buildResumeCommand(
        makeItem({
          projectPath: "/tmp/agy-app",
          tool: "antigravity",
          externalSessionId: "00000002-0000-4000-8000-000000000002",
        }),
      ),
    ).toBe(
      "cd '/tmp/agy-app' && agy --conversation 00000002-0000-4000-8000-000000000002",
    );
  });

  it("falls back safely when external session ID is absent or contains invalid characters", () => {
    expect(
      buildResumeCommand(
        makeItem({
          projectPath: "/tmp/app",
          tool: "claude-code",
          externalSessionId: "bad; rm -rf /",
        }),
      ),
    ).toBe("cd '/tmp/app' && claude --continue");
    expect(
      buildResumeCommand(
        makeItem({
          projectPath: "/tmp/app",
          tool: "codex",
          externalSessionId: "--latest",
        }),
      ),
    ).toBe("cd '/tmp/app' && codex resume --last");
    expect(
      buildResumeCommand(
        makeItem({
          projectPath: "/tmp/app",
          tool: "antigravity",
          externalSessionId: null,
        }),
      ),
    ).toBe("cd '/tmp/app' && agy --continue");
  });

  it("formats pre-reboot durations across locales", () => {
    expect(formatBeforeBootDuration(42, "zh-Hant")).toBe("重開機前 42 秒");
    expect(formatBeforeBootDuration(109, "zh-Hant")).toBe("重開機前 1 分 49 秒");
    expect(formatBeforeBootDuration(109, "en")).toBe("1m 49s before reboot");
    expect(formatBeforeBootDuration(7200, "zh-CN")).toBe("重启前 2 小时");
    expect(formatBeforeBootDuration(null, "en")).toBeNull();
  });

  it("generates crash-aware continuation prompts and batch recovery markdown", () => {
    const item = makeItem();
    const zhPrompt = buildContinuationPrompt(item, "zh-Hant");
    expect(zhPrompt).toContain("Claude Code");
    expect(zhPrompt).toContain("Translate remaining 6 posts into zh-TW");
    expect(zhPrompt).toContain("4 of 6 translated before reboot");
    expect(zhPrompt).toContain("git status");

    const enPrompt = buildContinuationPrompt(item, "en");
    expect(enPrompt).toContain("Last prompt before interruption");
    expect(enPrompt).toContain("feat/localized-blog");

    const batch = buildBatchRecoveryMarkdown(
      [item],
      "2026-12-11T04:27:17Z",
      "zh-Hant",
    );
    expect(batch).toContain("共 1 項");
    expect(batch).toContain("claude --resume 00000001-0000-4000-8000-000000000001");
  });

  it("scopes triage and banner dismissal per boot epoch and counts pending items", () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
      clear: () => store.clear(),
      key: (index: number) => [...store.keys()][index] ?? null,
      get length() {
        return store.size;
      },
    } as Storage;
    const boot1 = 1796963237;
    const boot2 = 1796999999;

    writeRecoveryTriage(storage, boot1, { "101": "resumed" });
    expect(readRecoveryTriage(storage, boot1)).toEqual({
      "101": "resumed",
    });
    // Next reboot cleanly resets triage
    expect(readRecoveryTriage(storage, boot2)).toEqual({});

    expect(isRebootBannerDismissed(storage, boot1)).toBe(false);
    dismissRebootBanner(storage, boot1);
    expect(isRebootBannerDismissed(storage, boot1)).toBe(true);
    expect(isRebootBannerDismissed(storage, boot2)).toBe(false);

    const snapshot: RecoverySnapshot = {
      bootTimeEpochSeconds: boot1,
      bootTimeIso: "2026-12-11T04:27:17Z",
      windowMinutes: 120,
      loadedAtIso: "2026-12-11T05:00:00Z",
      items: [
        makeItem({ sessionId: 101, signal: "pre-reboot" }),
        makeItem({ sessionId: 102, signal: "in-flight" }),
        makeItem({ sessionId: 103, signal: "restarted", livePid: 1234 }),
        makeItem({ sessionId: 104, signal: "recent-stopped" }),
      ],
    };

    expect(countPendingRecoveryItems(snapshot, {})).toEqual({
      pending: 2,
      preRebootPending: 1,
      restarted: 1,
      resolved: 0,
    });
    expect(countPendingRecoveryItems(snapshot, { "101": "resumed" })).toEqual({
      pending: 1,
      preRebootPending: 0,
      restarted: 1,
      resolved: 1,
    });
  });
});

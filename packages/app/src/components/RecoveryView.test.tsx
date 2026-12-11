// @vitest-environment jsdom
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";
import i18n from "../i18n";
import type { RecoveryItem, RecoverySnapshot } from "../types";
import { RecoveryView } from "./RecoveryView";

function makeSnapshot(): RecoverySnapshot {
  const items: RecoveryItem[] = [
    {
      sessionId: 201,
      projectId: 11,
      projectName: "Alpha Localized Blog",
      projectPath: "/Users/demo/alpha-blog",
      projectClient: "Alpha",
      tool: "claude-code",
      externalSessionId: "00000001-0000-4000-8000-000000000001",
      gitBranch: "feat/i18n",
      startedAt: "2026-12-11T03:00:00Z",
      endedAt: "2026-12-11T04:25:27Z",
      lastActivityEpochSeconds: 1796963127,
      secondsBeforeBoot: 110,
      signal: "pre-reboot",
      inFlightReason: "queued-task-interrupted",
      livePid: null,
      liveTool: null,
      lastUserPrompt: "Translate remaining 6 posts",
      stateSummary: "4 of 6 translated before reboot",
      openItems: ["Finish 2 remaining locales"],
      nextSteps: ["Run pnpm build"],
      blocked: false,
      blockedReason: null,
      summaryId: 1,
      acknowledged: false,
    },
    {
      sessionId: 202,
      projectId: 12,
      projectName: "Beta Visual QA",
      projectPath: "/Users/demo/beta-qa",
      projectClient: null,
      tool: "antigravity",
      externalSessionId: "00000002-0000-4000-8000-000000000002",
      gitBranch: "feature/rtl",
      startedAt: "2026-12-11T04:00:00Z",
      endedAt: "2026-12-11T04:25:00Z",
      lastActivityEpochSeconds: 1796963100,
      secondsBeforeBoot: 137,
      signal: "pre-reboot",
      inFlightReason: "tool-call-interrupted",
      livePid: null,
      liveTool: null,
      lastUserPrompt: "Verify /ar RTL mobile viewport",
      stateSummary: "Stopped during RTL visual capture",
      openItems: [],
      nextSteps: [],
      blocked: false,
      blockedReason: null,
      summaryId: null,
      acknowledged: false,
    },
    {
      sessionId: 203,
      projectId: 13,
      projectName: "Gamma Proposals",
      projectPath: "/Users/demo/gamma-proposals",
      projectClient: null,
      tool: "codex",
      externalSessionId: "00000003-0000-4000-8000-000000000003",
      gitBranch: "main",
      startedAt: "2026-12-11T03:30:00Z",
      endedAt: "2026-12-11T04:26:47Z",
      lastActivityEpochSeconds: 1796963207,
      secondsBeforeBoot: 30,
      signal: "restarted",
      inFlightReason: null,
      livePid: 76594,
      liveTool: "codex",
      lastUserPrompt: "Archive 6 art-direction proposals",
      stateSummary: "Already running again",
      openItems: [],
      nextSteps: [],
      blocked: false,
      blockedReason: null,
      summaryId: null,
      acknowledged: false,
    },
  ];
  return {
    bootTimeEpochSeconds: 1796963237,
    bootTimeIso: "2026-12-11T04:27:17Z",
    windowMinutes: 120,
    loadedAtIso: "2026-12-11T05:00:00Z",
    items,
  };
}

function recoveryProps(): ComponentProps<typeof RecoveryView> {
  return {
    snapshot: makeSnapshot(),
    loading: false,
    refreshing: false,
    error: null,
    windowMinutes: 120,
    triage: {},
    toolFilter: "all",
    query: "",
    onWindowChange: vi.fn(),
    onRetry: vi.fn(),
    onResumeInTerminal: vi.fn().mockResolvedValue(false),
    onCopyText: vi.fn().mockResolvedValue(true),
    onInspectProject: vi.fn(),
    onSetItemTriage: vi.fn(),
    onClearTriage: vi.fn(),
    onClearFilters: vi.fn(),
  };
}

describe("RecoveryView", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
  });

  it("distinguishes an empty search from completion and retries stale data without exposing errors", () => {
    const props = recoveryProps();
    const { rerender } = render(
      <RecoveryView {...props} query="no match here" />,
    );
    expect(screen.queryByRole("progressbar")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Clear Filters" }));
    expect(props.onClearFilters).toHaveBeenCalledOnce();
    rerender(
      <RecoveryView
        {...props}
        query="RTL beta"
        error="PRIVATE_FAILURE"
        windowMinutes={30}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("2h before boot");
    expect(screen.queryByText(/PRIVATE_FAILURE/)).toBeNull();
    expect(
      screen.getByRole("heading", { name: "Beta Visual QA" }),
    ).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole("alert")).getByRole("button"));
    expect(props.onRetry).toHaveBeenCalledOnce();
  });

  it("shows matching blockers and later steps and finds hits outside the pending tab", () => {
    const props = recoveryProps();
    const item = props.snapshot!.items[0]!;
    item.blockedReason = "Approval needed";
    item.nextSteps = ["Review", "Validate", "Deploy preview"];
    const { rerender } = render(
      <RecoveryView {...props} query="approval preview" />,
    );
    expect(screen.getByText(/Approval needed/)).toBeInTheDocument();
    expect(screen.getByText("Deploy preview")).toBeInTheDocument();
    rerender(<RecoveryView {...props} query="Gamma" />);
    fireEvent.click(screen.getByRole("button", { name: /All.*1/ }));
    expect(
      screen.getByRole("heading", { name: "Gamma Proposals" }),
    ).toBeInTheDocument();
  });

  it("selects with arrows, leaves a failed launch pending, restores one mark, and asks before clearing all", async () => {
    const props = recoveryProps();
    const { rerender } = render(<RecoveryView {...props} />);
    const queue = screen.getByRole("list", {
      name: /interrupted agent sessions/,
    });
    fireEvent.keyDown(
      within(queue).getByRole("button", { name: /Alpha Localized Blog/ }),
      { key: "ArrowDown" },
    );
    expect(
      screen.getByRole("heading", { name: "Beta Visual QA" }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Resume in Terminal" }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Resume in Terminal" }),
      ).toBeEnabled(),
    );
    expect(props.onSetItemTriage).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole("button", { name: "Dismiss Beta Visual QA" }),
    );
    expect(props.onSetItemTriage).toHaveBeenCalledWith(202, "dismissed");
    rerender(<RecoveryView {...props} triage={{ 202: "dismissed" }} />);
    fireEvent.click(screen.getByRole("button", { name: "Undo mark" }));
    expect(props.onSetItemTriage).toHaveBeenCalledWith(202, null);
    fireEvent.click(screen.getByRole("button", { name: "Reset checkmarks" }));
    expect(props.onClearTriage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Clear all marks" }));
    expect(props.onClearTriage).toHaveBeenCalledOnce();
  });

  it("renders pending interrupted cards, resumes in terminal, copies continuation prompt, and switches tabs", async () => {
    const onResumeInTerminal = vi.fn().mockResolvedValue(true);
    const onCopyText = vi.fn().mockResolvedValue(true);
    const onInspectProject = vi.fn();
    const onSetItemTriage = vi.fn();
    const onWindowChange = vi.fn();

    render(
      <RecoveryView
        snapshot={makeSnapshot()}
        loading={false}
        refreshing={false}
        error={null}
        windowMinutes={120}
        triage={{}}
        toolFilter="all"
        query=""
        onWindowChange={onWindowChange}
        onRetry={vi.fn()}
        onResumeInTerminal={onResumeInTerminal}
        onCopyText={onCopyText}
        onInspectProject={onInspectProject}
        onSetItemTriage={onSetItemTriage}
        onClearTriage={vi.fn()}
        onClearFilters={vi.fn()}
      />,
    );

    // Pending tab shows 2 pre-reboot items (not the restarted one)
    expect(
      screen.getByRole("heading", { name: "Alpha Localized Blog" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Beta Visual QA")).toBeInTheDocument();
    expect(screen.queryByText("Gamma Proposals")).not.toBeInTheDocument();
    expect(
      screen.getByText(
        "cd '/Users/demo/alpha-blog' && claude --resume 00000001-0000-4000-8000-000000000001",
      ),
    ).toBeInTheDocument();

    // Clicking Resume in Terminal triggers launch and marks item resumed
    const resumeButtons = screen.getAllByRole("button", {
      name: "Resume in Terminal",
    });
    fireEvent.click(resumeButtons[0]!);
    await waitFor(() => {
      expect(onResumeInTerminal).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 201 }),
      );
      expect(onSetItemTriage).toHaveBeenCalledWith(201, "resumed");
    });

    // Clicking Copy Continuation Prompt copies structured prompt text
    fireEvent.click(
      within(
        screen.getByRole("list", { name: /interrupted agent sessions/ }),
      ).getByRole("button", { name: /Beta Visual QA/ }),
    );
    const copyPromptButtons = screen.getAllByRole("button", {
      name: "Copy Continuation Prompt",
    });
    fireEvent.click(copyPromptButtons[0]!);
    await waitFor(() => {
      expect(onCopyText).toHaveBeenCalledWith(
        expect.stringContaining("Verify /ar RTL mobile viewport"),
      );
    });

    // Clicking Copy Batch Plan copies checklist for pending agents
    fireEvent.click(
      screen.getByRole("button", { name: "Copy Batch Plan (2)" }),
    );
    await waitFor(() => {
      expect(onCopyText).toHaveBeenCalledWith(
        expect.stringContaining("Alpha Localized Blog"),
      );
    });

    // Switching to Restarted tab shows already-live agent with PID
    fireEvent.click(screen.getByRole("tab", { name: "Restarted (1)" }));
    expect(
      screen.getByRole("heading", { name: "Gamma Proposals" }),
    ).toBeInTheDocument();
    expect(screen.getByText(/PID 76594/)).toBeInTheDocument();

    // Switching lookback window invokes callback
    fireEvent.click(screen.getByRole("button", { name: "24h before boot" }));
    expect(onWindowChange).toHaveBeenCalledWith(1440);
  });
});

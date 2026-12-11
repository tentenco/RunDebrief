// @vitest-environment jsdom

import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const detailPanelFailure = vi.hoisted(() => ({
  projectIds: new Set<number>(),
  attempts: new Map<number, number>(),
  rawSentinel: "RAW_DETAIL_RENDER_FAILURE_SENTINEL",
}));

vi.mock("./components/RetryableDetailBoundary", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./components/RetryableDetailBoundary")>();
  const ActualBoundary = actual.RetryableDetailBoundary;

  function FaultInjectingDetailBoundary(
    props: ComponentProps<typeof ActualBoundary>,
  ) {
    const projectId = props.detail?.project.id;
    return (
      <ActualBoundary {...props}>
        {props.children}
        {projectId !== undefined && (
          <FaultInjectingDetailChild projectId={projectId} />
        )}
      </ActualBoundary>
    );
  }

  function FaultInjectingDetailChild({ projectId }: { projectId: number }) {
    if (detailPanelFailure.projectIds.has(projectId)) {
      detailPanelFailure.attempts.set(
        projectId,
        (detailPanelFailure.attempts.get(projectId) ?? 0) + 1,
      );
      throw new Error(detailPanelFailure.rawSentinel);
    }
    return null;
  }

  return { ...actual, RetryableDetailBoundary: FaultInjectingDetailBoundary };
});

import App from "./App";
import { formatDate } from "./lib/time";
import {
  FixtureRepository,
  TEST_NOW,
  projectFixture,
  renamedFolderProjectFixture,
  turnLogFixture,
  usageFixture,
} from "./test/fixtures";
import type {
  Project,
  ProjectDetail,
  SessionTurnLogPage,
  Summary,
} from "./types";

describe("App", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: TEST_NOW, toFake: ["Date"] });
    vi.mocked(navigator.clipboard.writeText)
      .mockReset()
      .mockResolvedValue(undefined);
    detailPanelFailure.projectIds.clear();
    detailPanelFailure.attempts.clear();
    window.localStorage.clear();
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 1_280,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("opens a visible unacknowledged blocker from the overview and remembers only density", async () => {
    const blocked = projectWithSummary(11, "api-console", {
      blocked: true, blockedReason: "Waiting on sign-off", acknowledged: false,
    });
    const hidden = { ...projectWithSummary(12, "hidden-task", { blocked: true }), hidden: true };
    const repository = new FixtureRepository([hidden, blocked]);
    render(<App repository={repository} />);
    const next = await screen.findByRole("button", { name: "開啟專案詳情（api-console）" });
    expect(next).toHaveTextContent("Waiting on sign-off");
    const density = screen.getByRole("button", { name: "精簡清單" });
    fireEvent.click(density);
    expect(density).toHaveAttribute("aria-pressed", "true");
    expect(window.localStorage.getItem("debrief-project-density")).toBe("compact");
    fireEvent.click(next);
    await waitFor(() => expect(repository.detailLoads).toContain(11));
    expect(repository.detailLoads).not.toContain(12);
  });

  it("renders the project workspace and opens the session detail panel", async () => {
    const repository = new FixtureRepository();
    render(<App repository={repository} />);

    expect(await screen.findByText("debrief")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /debrief, 閒置/ }));
    expect(
      await screen.findByRole("dialog", {
        name: "debrief session 詳情",
      }, { timeout: 3_000 }),
    ).toBeInTheDocument();
    expect(screen.getAllByText(/phase-3\/app-shell/)).toHaveLength(3);
    expect(
      await screen.findByText("請完成原始對話 fixture。"),
    ).toBeInTheDocument();
  });

  it("contains detail render failures and resets Retry only after refresh succeeds", async () => {
    const repository = new FixtureRepository();
    const loadSnapshot = repository.loadSnapshot.bind(repository);
    detailPanelFailure.projectIds.add(1);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    render(<App repository={repository} />);

    const projectRow = await screen.findByRole("button", {
      name: /debrief, 閒置/,
    });
    fireEvent.click(projectRow);

    expect(
      await screen.findByRole("heading", {
        name: "無法顯示 Session 詳情",
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByText("請再試著載入詳情，或關閉面板後繼續。"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("complementary", {
        name: "Session 詳情與調整控制",
      }),
    ).toBeInTheDocument();
    expect(projectRow).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(
      detailPanelFailure.rawSentinel,
    );
    const attemptsBeforeRetry = detailPanelFailure.attempts.get(1) ?? 0;
    expect(attemptsBeforeRetry).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole("button", { name: "再試一次" }));
    await waitFor(() =>
      expect(detailPanelFailure.attempts.get(1)).toBeGreaterThan(
        attemptsBeforeRetry,
      ),
    );
    expect(
      screen.getByRole("heading", { name: "無法顯示 Session 詳情" }),
    ).toBeInTheDocument();

    detailPanelFailure.projectIds.delete(1);
    repository.loadSnapshot = async () => {
      throw new Error("detail retry unavailable");
    };
    fireEvent.click(screen.getByRole("button", { name: "再試一次" }));
    expect(
      await screen.findByText("無法更新專案總覽。既有資料已保留，請再試一次。"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "無法顯示 Session 詳情" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("dialog", { name: "debrief session 詳情" }),
    ).not.toBeInTheDocument();

    repository.loadSnapshot = loadSnapshot;
    fireEvent.click(screen.getByRole("button", { name: "再試一次" }));
    expect(
      await screen.findByRole("dialog", {
        name: "debrief session 詳情",
      }),
    ).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(
      detailPanelFailure.rawSentinel,
    );
  });

  it("closes a failed detail and restores logical project-row focus", async () => {
    const repository = new FixtureRepository();
    detailPanelFailure.projectIds.add(1);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    render(<App repository={repository} />);

    const projectRow = await screen.findByRole("button", {
      name: /debrief, 閒置/,
    });
    fireEvent.click(projectRow);
    await screen.findByRole("heading", {
      name: "無法顯示 Session 詳情",
    });

    expect(
      screen.getByRole("button", { name: "再試一次" }),
    ).toHaveFocus();
    fireEvent.click(
      screen.getByRole("button", { name: "關閉詳情" }),
    );

    await waitFor(() =>
      expect(
        screen.queryByRole("heading", {
          name: "無法顯示 Session 詳情",
        }),
      ).not.toBeInTheDocument(),
    );
    await waitFor(() => expect(projectRow).toHaveFocus());
  });

  it("resets a failed detail when the selected project identity changes", async () => {
    const repository = new FixtureRepository([
      projectFixture(),
      projectFixture({
        id: 2,
        name: "hermes",
        path: "/Users/demo/Projects/hermes",
      }),
    ]);
    detailPanelFailure.projectIds.add(1);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    render(<App repository={repository} />);

    fireEvent.click(
      await screen.findByRole("button", { name: /debrief, 閒置/ }),
    );
    await screen.findByRole("heading", {
      name: "無法顯示 Session 詳情",
    });

    fireEvent.click(
      screen.getByRole("button", { name: /hermes, 閒置/ }),
    );

    expect(
      await screen.findByRole("dialog", {
        name: "hermes session 詳情",
      }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("heading", {
        name: "無法顯示 Session 詳情",
      }),
    ).not.toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(
      detailPanelFailure.rawSentinel,
    );
  });

  it("filters by search and routes native actions through the repository", async () => {
    const repository = new FixtureRepository([
      projectFixture(),
      projectFixture({
        id: 2,
        name: "hermes",
        path: "/Users/demo/Projects/hermes",
      }),
    ]);
    render(<App repository={repository} />);
    await screen.findByText("hermes");

    fireEvent.change(
      screen.getByRole("searchbox", {
        name: "搜尋專案、分支與摘要",
      }),
      {
      target: { value: "debrief" },
      },
    );
    expect(screen.queryByText("hermes")).not.toBeInTheDocument();

    fireEvent.click(screen.getByLabelText("debrief 更多動作"));
    fireEvent.click(screen.getByRole("button", { name: /Terminal/ }));
    await waitFor(() => expect(repository.terminalProjects).toEqual([1]));
  });

  it("reveals a globally selected project even when previous list filters hide it", async () => {
    const repository = new FixtureRepository([projectFixture(), renamedFolderProjectFixture()]);
    render(<App repository={repository} />);
    await screen.findByText("ACME website revamp");
    const search = screen.getByRole("searchbox", { name: "搜尋專案、分支與摘要" });
    fireEvent.change(search, { target: { value: "cannot-match-this-project" } });
    fireEvent.click(within(screen.getByRole("group", { name: "Agent 工具篩選" })).getByRole("button", { name: "Claude" }));
    expect(projectCardOrder()).toEqual([]);
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const globalSearch = await screen.findByRole("combobox", { name: "搜尋頁面或專案" });
    fireEvent.change(globalSearch, { target: { value: "ACME" } });
    fireEvent.click(await screen.findByRole("option", { name: /ACME website revamp/ }));
    await waitFor(() => expect(projectCardOrder()).toContain(7));
    expect(search).toHaveValue("");
    expect(within(screen.getByRole("group", { name: "Agent 工具篩選" })).getByRole("button", { name: "全部" })).toHaveAttribute("aria-pressed", "true");
  });

  it("finds a renamed project by folder tokens in any order and explains the folder", async () => {
    const repository = new FixtureRepository([
      projectFixture(),
      renamedFolderProjectFixture(),
    ]);
    render(<App repository={repository} />);
    await screen.findByText("ACME website revamp");
    const initialSnapshotLoads = repository.snapshotLoads;
    const search = screen.getByRole("searchbox", {
      name: "搜尋專案、分支與摘要",
    });

    fireEvent.change(search, { target: { value: "acme 07-17" } });

    expect(projectCardOrder()).toEqual([7]);
    const provenance = document.querySelector(".handoff-row-search-match");
    expect(provenance?.firstElementChild).toHaveTextContent("資料夾");
    expect(provenance).toHaveTextContent(
      "資料夾·07-17-ACME-2311-website-revamp",
    );
    expect(
      Array.from(provenance?.querySelectorAll("mark") ?? []).map(
        (mark) => mark.textContent,
      ),
    ).toEqual(["07-17", "ACME"]);
    expect(
      screen.getByRole("button", { name: /ACME website revamp/ }),
    ).toHaveAttribute("aria-describedby", provenance?.id);
    expect(document.querySelector(".project-results-status")).toHaveTextContent(
      "目前篩選顯示 1 個專案",
    );

    fireEvent.change(search, { target: { value: "acme zzz" } });

    expect(projectCardOrder()).toEqual([]);
    expect(document.querySelector(".project-results-status")).toHaveTextContent(
      "目前篩選顯示 0 個專案",
    );
    // The zero state explains the AND semantics and the searched fields.
    expect(document.querySelector(".filtered-zero p")).toHaveTextContent(
      "每個字詞都必須出現在同一個專案的名稱、資料夾、路徑、分支或最新摘要。清除搜尋或切換 Agent 工具篩選即可看到其他專案。",
    );
    expect(repository.snapshotLoads).toBe(initialSnapshotLoads);
    expect(repository.detailLoads).toEqual([]);
  });

  it("SEARCH010 finds blocked live Agents by directory and counts only visible live evidence", async () => {
    const base = renamedFolderProjectFixture();
    const live = {
      pid: 77,
      tool: "claude-code" as const,
      tmuxTarget: null,
      detectedAt: TEST_NOW.toISOString(),
    };
    const blocked = {
      ...base,
      liveStatus: live,
      latestSession: {
        ...base.latestSession!,
        summary: {
          ...base.latestSession!.summary!,
          blocked: true,
          blockedReason: "Waiting for fixture review",
        },
      },
    };
    const repository = new FixtureRepository([
      blocked,
      projectFixture({ id: 2, name: "Hidden live", hidden: true, liveStatus: live }),
      projectFixture({ id: 3, name: "History only" }),
      projectFixture({ id: 4, name: "Other live", liveStatus: { ...live, tool: "codex" } }),
      projectFixture({ id: 5, name: "History blocker", latestSession: blocked.latestSession }),
    ]);
    render(<App repository={repository} />);
    await screen.findByText("ACME website revamp");

    const running = screen.getByRole("button", { name: /^執行中/ });
    expect(running).toHaveTextContent("2");
    fireEvent.click(running);
    expect(projectCardOrder()).toEqual([7, 4]);
    expect(screen.getByTestId("project-card-7")).toHaveAttribute("data-status", "attention");

    const search = screen.getByRole("searchbox", { name: "搜尋專案、分支與摘要" });
    for (const query of ["07-17-ACME-2311-website-revamp", base.path, `${base.path}/`]) {
      fireEvent.change(search, { target: { value: query } });
      expect(projectCardOrder()).toEqual([7]);
      expect(search).toHaveValue(query);
    }
    fireEvent.change(search, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: /^待處理/ }));
    expect(projectCardOrder()).toEqual([5, 7]);
    expect(repository.patches).toEqual([]);
    expect(repository.acknowledged).toEqual([]);
  });

  it("SEARCH010 uses the live tool in Running and retains historical tool filters elsewhere", async () => {
    const project = renamedFolderProjectFixture({
      liveStatus: {
        pid: 77,
        tool: "claude-code",
        tmuxTarget: null,
        detectedAt: TEST_NOW.toISOString(),
      },
    });
    const unknownTool = projectFixture({
      id: 8,
      name: "Unknown live tool",
      liveStatus: { pid: 78, tool: null, tmuxTarget: null, detectedAt: TEST_NOW.toISOString() },
    });
    render(<App repository={new FixtureRepository([project, unknownTool])} />);
    await screen.findByText("ACME website revamp");
    fireEvent.click(screen.getByRole("button", { name: /^執行中/ }));
    expect(projectCardOrder()).toEqual([8, 7]);
    fireEvent.click(screen.getByRole("button", { name: /^Claude$/ }));
    expect(projectCardOrder()).toEqual([7]);
    fireEvent.click(screen.getByRole("button", { name: /^Codex$/ }));
    expect(projectCardOrder()).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: /^接手總覽/ }));
    expect(projectCardOrder()).toEqual([8, 7]);
    fireEvent.click(screen.getByRole("button", { name: /^Claude$/ }));
    expect(projectCardOrder()).toEqual([]);
  });

  it.each([
    {
      field: "state summary control",
      query: "  stateonly mixedcase  ",
      summary: { stateSummary: "StateOnly MixedCase" },
      label: "目前進度",
      snippet: "StateOnly MixedCase",
    },
    {
      field: "decision",
      query: "  decisiononly mixedcase  ",
      summary: { decisions: ["DecisionOnly MixedCase"] },
      label: "決策",
      snippet: "DecisionOnly MixedCase",
    },
    {
      field: "key file substring",
      query: "  needlesearch/widget  ",
      summary: { keyFiles: ["packages/NeedleSearch/Widget.ts"] },
      label: "關鍵檔案",
      snippet: "packages/NeedleSearch/Widget.ts",
    },
    {
      field: "blocker reason",
      query: "  needlecontract approval  ",
      summary: {
        blocked: true,
        blockedReason: "Waiting for NeedleContract Approval",
      },
      label: "阻塞原因",
      snippet: "Waiting for NeedleContract Approval",
    },
  ])(
    "searches the latest summary $field without loading more data",
    async ({ query, summary, label, snippet }) => {
      const target = projectWithSummary(41, "search-target", summary);
      const decoy = projectWithSummary(42, "search-decoy");
      const repository = new FixtureRepository([target, decoy]);
      render(<App repository={repository} />);
      await screen.findByText("search-target");
      const initialOrder = projectCardOrder();
      const initialSnapshotLoads = repository.snapshotLoads;
      const search = screen.getByRole("searchbox", {
        name: "搜尋專案、分支與摘要",
      });

      fireEvent.change(search, { target: { value: query } });

      expect(projectCardOrder()).toEqual([target.id]);
      const provenance = document.querySelector(
        ".handoff-row-search-match",
      );
      expect(provenance?.firstElementChild).toHaveTextContent(label);
      expect(provenance).toHaveTextContent(`${label}·${snippet}`);
      expect(
        provenance?.querySelector("mark")?.textContent?.toLocaleLowerCase(),
      ).toBe(query.trim().toLocaleLowerCase());
      expect(
        within(screen.getByTestId(`project-card-${target.id}`)).getByRole("button", { name: /search-target/ }),
      ).toHaveAttribute("aria-describedby", provenance?.id);
      expect(repository.snapshotLoads).toBe(initialSnapshotLoads);
      expect(repository.detailLoads).toEqual([]);
      expect(repository.turnLogLoads).toEqual([]);

      fireEvent.click(screen.getByRole("button", { name: "清除搜尋" }));

      expect(projectCardOrder()).toEqual(initialOrder);
      const restored = screen
        .getByTestId(`project-card-${target.id}`)
        .querySelector(".handoff-row-meta");
      expect(restored).toHaveTextContent("內部專案·phase-3/app-shell");
      expect(restored?.querySelector("mark")).toBeNull();
      expect(
        within(screen.getByTestId(`project-card-${target.id}`)).getByRole("button", { name: /search-target/ }),
      ).not.toHaveAttribute("aria-describedby");
      expect(repository.snapshotLoads).toBe(initialSnapshotLoads);
      expect(repository.detailLoads).toEqual([]);
      expect(repository.turnLogLoads).toEqual([]);
    },
  );

  it.each(["null", "undefined"])(
    "does not synthesize a %s search match from empty or missing summaries",
    async (query) => {
      const empty = projectWithSummary(51, "empty-summary", {
        stateSummary: "",
      });
      const missingSummaryBase = projectWithSummary(52, "missing-summary");
      const missingSummary = {
        ...missingSummaryBase,
        latestSession: {
          ...missingSummaryBase.latestSession!,
          summary: null,
        },
      };
      const missingSession = projectFixture({
        id: 53,
        name: "missing-session",
        path: "/Users/demo/Projects/missing-session",
        latestSession: null,
        summaryState: "awaiting-summary",
      });
      const repository = new FixtureRepository([
        empty,
        missingSummary,
        missingSession,
      ]);
      render(<App repository={repository} />);
      await screen.findByText("empty-summary");
      const initialSnapshotLoads = repository.snapshotLoads;

      fireEvent.change(
        screen.getByRole("searchbox", {
          name: "搜尋專案、分支與摘要",
        }),
        { target: { value: query } },
      );

      expect(projectCardOrder()).toEqual([]);
      expect(repository.snapshotLoads).toBe(initialSnapshotLoads);
      expect(repository.detailLoads).toEqual([]);
      expect(repository.turnLogLoads).toEqual([]);
    },
  );

  it("keeps whitespace search row markup exact and excludes unsafe degraded state", async () => {
    const degraded = projectWithSummary(56, "safe-degraded", {
      model: "rules-fallback",
      stateSummary: [
        "developer: RawTransportNeedle and internal routing",
        "assistant: SafeOutcomeNeedle for the operator.",
        "<oai-mem-citation>",
        "<citation_entries>PRIVATE.md:1</citation_entries>",
        "</oai-mem-citation>",
      ].join("\n"),
    });
    degraded.summaryState = "degraded";
    const repository = new FixtureRepository([degraded]);
    render(<App repository={repository} />);
    await screen.findByText("safe-degraded");
    const row = screen.getByTestId(`project-card-${degraded.id}`);
    const mainBefore = row.querySelector(".handoff-row-main")?.innerHTML;
    const initialSnapshotLoads = repository.snapshotLoads;
    const search = screen.getByRole("searchbox", {
      name: "搜尋專案、分支與摘要",
    });

    fireEvent.change(search, { target: { value: "   " } });
    expect(row.querySelector(".handoff-row-main")?.innerHTML).toBe(mainBefore);
    expect(row.querySelector(".handoff-row-search-match")).toBeNull();

    fireEvent.change(search, { target: { value: "RawTransportNeedle" } });
    expect(projectCardOrder()).toEqual([]);

    fireEvent.change(search, { target: { value: "SafeOutcomeNeedle" } });
    expect(projectCardOrder()).toEqual([degraded.id]);
    const provenance = document.querySelector(".handoff-row-search-match");
    expect(provenance).toHaveTextContent(
      "目前進度·SafeOutcomeNeedle for the operator.",
    );
    expect(provenance).not.toHaveTextContent(/RawTransportNeedle|PRIVATE\.md/);
    expect(repository.snapshotLoads).toBe(initialSnapshotLoads);
    expect(repository.detailLoads).toEqual([]);
    expect(repository.turnLogLoads).toEqual([]);
  });

  it("does not search a term that exists only in an older detail session", async () => {
    const project = projectWithSummary(61, "latest-only-boundary");
    const latest = project.latestSession!;
    const older = {
      ...latest,
      id: 609,
      summary: {
        ...latest.summary!,
        id: 6090,
        sessionId: 609,
        decisions: ["OlderDetailNeedle"],
      },
    };
    const repository = new FixtureRepository([project]);
    const loadProjectDetail = repository.loadProjectDetail.bind(repository);
    repository.loadProjectDetail = async (projectId) => ({
      ...(await loadProjectDetail(projectId)),
      sessions: [latest, older],
    });
    render(<App repository={repository} />);
    await screen.findByText("latest-only-boundary");
    const initialSnapshotLoads = repository.snapshotLoads;

    fireEvent.change(
      screen.getByRole("searchbox", {
        name: "搜尋專案、分支與摘要",
      }),
      { target: { value: "olderdetailneedle" } },
    );

    expect(projectCardOrder()).toEqual([]);
    expect(repository.snapshotLoads).toBe(initialSnapshotLoads);
    expect(repository.detailLoads).toEqual([]);
    expect(repository.turnLogLoads).toEqual([]);
  });

  it("keeps dashboard controls available and routes log links after opening detail", async () => {
    const repository = new FixtureRepository();
    repository.turnLogs.set(
      10,
      turnLogFixture(10, {
        turns: [
          {
            ordinal: 1,
            timestamp: null,
            promptSource: "user",
            userPrompt: "Verify [the release notes](https://example.com/releases).",
            assistantResponse: "Reviewed [the release notes](https://example.com/releases).",
          },
        ],
      }),
    );
    render(<App repository={repository} />);

    fireEvent.click(
      await screen.findByRole("button", { name: /debrief, 閒置/ }),
    );
    await screen.findByRole("dialog", { name: "debrief session 詳情" });

    expect(screen.getByRole("combobox", { name: "排序" })).toBeInTheDocument();
    expect(
      screen.getByRole("group", { name: "Agent 工具篩選" }),
    ).toBeInTheDocument();
    expect(await screen.findByText("Verify [the release notes](https://example.com/releases).")).toBeVisible();
    fireEvent.click(screen.getByText("查看 Agent 回覆"));
    fireEvent.click(
      await screen.findByRole("link", { name: "the release notes" }),
    );
    expect(repository.externalUrls).toEqual([
      "https://example.com/releases",
    ]);
  });

  it("sorts filtered projects, persists the choice, and keeps Recent honest", async () => {
    const projects = [
      sortableProject(1, "Alpha missing", null, null),
      sortableProject(
        2,
        "Bravo partial",
        1_200,
        "2026-07-29T10:00:00.000Z",
        "partial",
      ),
      sortableProject(
        3,
        "Charlie high",
        9_000,
        "2026-07-29T11:00:00.000Z",
      ),
      sortableProject(4, "Delta zero", 0, "not-a-date"),
    ];
    const repository = new FixtureRepository(projects);
    const first = render(<App repository={repository} />);
    const sort = await screen.findByRole("combobox", { name: "排序" });

    fireEvent.change(sort, { target: { value: "usage-desc" } });
    expect(projectCardOrder()).toEqual([3, 2, 4, 1]);
    expect(window.localStorage.getItem("debrief-project-sort")).toBe(
      "usage-desc",
    );

    fireEvent.change(
      screen.getByRole("searchbox", {
        name: "搜尋專案、分支與摘要",
      }),
      { target: { value: "partial" } },
    );
    expect(projectCardOrder()).toEqual([2]);
    fireEvent.change(
      screen.getByRole("searchbox", {
        name: "搜尋專案、分支與摘要",
      }),
      { target: { value: "" } },
    );
    expect(projectCardOrder()).toEqual([3, 2, 4, 1]);

    first.unmount();
    render(<App repository={repository} />);
    const restoredSort = await screen.findByRole("combobox", {
      name: "排序",
    });
    expect(restoredSort).toHaveValue("usage-desc");
    expect(projectCardOrder()).toEqual([3, 2, 4, 1]);

    fireEvent.click(screen.getByRole("button", { name: /^最近/ }));
    expect(restoredSort).toBeDisabled();
    expect(restoredSort).toHaveValue("activity-desc");
    expect(projectCardOrder()).toEqual([3, 2, 1, 4]);
    expect(
      screen.getByText("依最後活動排序的 4 個未隱藏專案。"),
    ).toBeInTheDocument();
    expect(window.localStorage.getItem("debrief-project-sort")).toBe(
      "usage-desc",
    );

    fireEvent.click(screen.getByRole("button", { name: /^接手總覽/ }));
    expect(restoredSort).not.toBeDisabled();
    expect(restoredSort).toHaveValue("usage-desc");
    expect(projectCardOrder()).toEqual([3, 2, 4, 1]);
  });

  it("implements search, refresh, card navigation, preview, and escape shortcuts", async () => {
    const repository = new FixtureRepository([
      projectFixture(),
      projectFixture({
        id: 2,
        name: "hermes",
        path: "/Users/demo/Projects/hermes",
      }),
    ]);
    render(<App repository={repository} />);
    const firstCard = await screen.findByRole("button", {
      name: /debrief, 閒置/,
    });

    fireEvent.keyDown(window, { key: "f", metaKey: true });
    await waitFor(() =>
      expect(
        screen.getByRole("searchbox", {
          name: "搜尋專案、分支與摘要",
        }),
      ).toHaveFocus(),
    );

    fireEvent.keyDown(window, { key: "r", metaKey: true });
    await waitFor(() => expect(repository.snapshotLoads).toBeGreaterThan(1));

    fireEvent.focus(firstCard);
    fireEvent.keyDown(firstCard, { key: "ArrowDown" });
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /hermes, 閒置/ }),
      ).toHaveFocus(),
    );

    fireEvent.click(document.activeElement!);
    expect(
      await screen.findByRole("dialog", { name: "hermes session 詳情" }),
    ).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "hermes session 詳情" }),
      ).not.toBeInTheDocument(),
    );
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /hermes, 閒置/ }),
      ).toHaveFocus(),
    );
  });

  it("copies the same newest summarized handoff from a row and the Inspector when latest is pending", async () => {
    const base = projectFixture();
    const latestPending = {
      ...base.latestSession!,
      id: 11,
      endedAt: "2026-07-30T12:00:00.000Z",
      summary: null,
    };
    const newestReady = {
      ...base.latestSession!,
      id: 10,
      summary: {
        ...base.latestSession!.summary!,
        stateSummary: "COPY_THE_COMPLETE_HANDOFF",
      },
    };
    const project = projectFixture({
      latestSession: latestPending,
      summaryState: "awaiting-summary",
    });
    const repository = new FixtureRepository([project]);
    repository.loadProjectDetail = vi.fn(async () => ({
      project: structuredClone(project),
      sessions: structuredClone([latestPending, newestReady]),
    }));
    render(<App repository={repository} />);

    const row = await screen.findByRole("button", { name: /debrief,/ });
    fireEvent.keyDown(row, { key: "Enter", metaKey: true });
    await waitFor(() =>
      expect(navigator.clipboard.writeText).toHaveBeenCalledTimes(1),
    );
    const rowRecap = vi.mocked(navigator.clipboard.writeText).mock.calls[0]?.[0];
    expect(rowRecap).toContain("COPY_THE_COMPLETE_HANDOFF");
    expect(rowRecap).not.toContain(
      "The local index is available; the final summary is still pending.",
    );

    fireEvent.click(row);
    await screen.findByRole("dialog", { name: "debrief session 詳情" });
    expect(repository.loadProjectDetail).toHaveBeenCalledTimes(2);
    fireEvent.click(
      screen.getByRole("button", { name: /複製交接摘要/ }),
    );
    await waitFor(() =>
      expect(navigator.clipboard.writeText).toHaveBeenCalledTimes(2),
    );

    expect(vi.mocked(navigator.clipboard.writeText).mock.calls[1]?.[0]).toBe(
      rowRecap,
    );
    // Row copy and Inspector open each load once; Inspector copy reuses detail.
    expect(repository.loadProjectDetail).toHaveBeenCalledTimes(2);
  });

  it("retries a rejected summary reference through safe persistent external-open guidance", async () => {
    const project = projectFixture();
    project.latestSession!.summary!.stateSummary = "[Summary reference](https://example.com/summary?source=handoff#evidence)";
    const repository = new FixtureRepository([project]);
    repository.openExternalUrl = vi.fn().mockRejectedValueOnce(new Error("PRIVATE_PATH SQL_PROVIDER TOKEN_SENTINEL")).mockResolvedValue(undefined);
    const { container } = render(<App repository={repository} />);
    fireEvent.click(await screen.findByRole("button", { name: /debrief,/ }));
    await screen.findAllByRole("link", { name: /Summary reference/ });
    fireEvent.click(container.querySelector(".inspector-summary a")!);
    expect(await screen.findByText("無法開啟連結。請確認瀏覽器可用後再試一次。")).toBeVisible();
    expect(document.body).not.toHaveTextContent(/PRIVATE_PATH|SQL_PROVIDER|TOKEN_SENTINEL/);
    fireEvent.click(screen.getByRole("button", { name: "再試一次" }));
    await waitFor(() => expect(repository.openExternalUrl).toHaveBeenCalledTimes(2));
    expect(repository.openExternalUrl).toHaveBeenNthCalledWith(1, "https://example.com/summary?source=handoff#evidence");
    expect(repository.openExternalUrl).toHaveBeenNthCalledWith(2, "https://example.com/summary?source=handoff#evidence");
    await waitFor(() => expect(screen.queryByText("無法開啟連結。請確認瀏覽器可用後再試一次。")).not.toBeInTheDocument());
  });

  it("returns through successfully inspected projects without creating forward duplicates", async () => {
    const projects = ["Alpha", "Beta", "Gamma", "Delta"].map((name, index) => projectFixture({ id: index + 1, name, latestSession: null }));
    const repository = new FixtureRepository(projects);
    const { container } = render(<App repository={repository} />);
    const open = async (name: string) => {
      fireEvent.click(await screen.findByRole("button", { name: new RegExp(name + ",") }));
      await waitFor(() => expect(container.querySelector("#detail-title")).toHaveTextContent(name));
    };
    await open("Alpha"); await open("Beta"); await open("Gamma");
    fireEvent.click(screen.getByRole("button", { name: /上一個檢視的專案/ }));
    await waitFor(() => expect(container.querySelector("#detail-title")).toHaveTextContent("Beta"));
    fireEvent.click(screen.getByRole("button", { name: /上一個檢視的專案/ }));
    await waitFor(() => expect(container.querySelector("#detail-title")).toHaveTextContent("Alpha"));
    fireEvent.click(screen.getByRole("button", { name: /下一個檢視的專案/ }));
    await waitFor(() => expect(container.querySelector("#detail-title")).toHaveTextContent("Beta"));
    await open("Delta");
    expect(screen.getByRole("button", { name: /下一個檢視的專案/ })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: /上一個檢視的專案/ }));
    await waitFor(() => expect(container.querySelector("#detail-title")).toHaveTextContent("Beta"));
  });

  it("settles failed history navigation and records only the later successful retry display", async () => {
    const projects = ["Alpha", "Beta", "Gamma"].map((name, index) => projectFixture({ id: index + 1, name, latestSession: null }));
    const repository = new FixtureRepository(projects);
    const baseLoad = repository.loadProjectDetail.bind(repository);
    let failBack = false;
    repository.loadProjectDetail = vi.fn(async id => {
      if (id === 2 && failBack) { failBack = false; throw new Error("HISTORY_READ_FAILURE"); }
      return baseLoad(id);
    });
    const { container } = render(<App repository={repository} />);
    for (const project of projects) {
      fireEvent.click(await screen.findByRole("button", { name: new RegExp(project.name + ",") }));
      await waitFor(() => expect(container.querySelector("#detail-title")).toHaveTextContent(project.name));
    }
    failBack = true;
    fireEvent.click(screen.getByRole("button", { name: /上一個檢視的專案/ }));
    await screen.findByText("無法讀取專案詳情。請重新選取專案或再試一次。");
    fireEvent.click(screen.getByRole("button", { name: /重新讀取/ }));
    await waitFor(() => expect(container.querySelector("#detail-title")).toHaveTextContent("Beta"));
    expect(screen.getByRole("button", { name: /下一個檢視的專案：Gamma/ })).toBeEnabled();
    expect(screen.getByRole("button", { name: /上一個檢視的專案：Alpha/ })).toBeEnabled();
  });

  it("omits superseded and render-failed visits and resets visits with a new repository", async () => {
    const projects = ["Alpha", "Beta", "Gamma", "Delta"].map((name, index) => projectFixture({ id: index + 1, name, latestSession: null }));
    const repository = new FixtureRepository(projects);
    const baseLoad = repository.loadProjectDetail.bind(repository);
    let resolveBeta!: (detail: ProjectDetail) => void;
    const beta = new Promise<ProjectDetail>(resolve => { resolveBeta = resolve; });
    repository.loadProjectDetail = vi.fn(id => id === 2 ? beta : baseLoad(id));
    const { container, rerender } = render(<App repository={repository} />);
    fireEvent.click(await screen.findByRole("button", { name: /Alpha,/ }));
    await waitFor(() => expect(container.querySelector("#detail-title")).toHaveTextContent("Alpha"));
    fireEvent.click(screen.getByRole("button", { name: /Beta,/ }));
    fireEvent.click(screen.getByRole("button", { name: /Gamma,/ }));
    await waitFor(() => expect(container.querySelector("#detail-title")).toHaveTextContent("Gamma"));
    await act(async () => resolveBeta(await baseLoad(2)));
    expect(container.querySelector("#detail-title")).toHaveTextContent("Gamma");
    expect(screen.getByRole("button", { name: /上一個檢視的專案：Alpha/ })).toBeEnabled();
    detailPanelFailure.projectIds.add(4);
    fireEvent.click(screen.getByRole("button", { name: /Delta,/ }));
    await waitFor(() => expect(detailPanelFailure.attempts.get(4)).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole("button", { name: /Gamma,/ }));
    await waitFor(() => expect(container.querySelector("#detail-title")).toHaveTextContent("Gamma"));
    expect(screen.getByRole("button", { name: /上一個檢視的專案：Alpha/ })).toBeEnabled();
    rerender(<App repository={new FixtureRepository(projects)} />);
    fireEvent.click(await screen.findByRole("button", { name: /Gamma,/ }));
    await waitFor(() => expect(container.querySelector("#detail-title")).toHaveTextContent("Gamma"));
    expect(screen.getByRole("button", { name: /上一個檢視的專案/ })).toBeDisabled();
  });

  it("does not reopen an obsolete history selection after closing before its scheduled navigation", async () => {
    const projects = ["Alpha", "Beta"].map((name, index) => projectFixture({ id: index + 1, name, latestSession: null }));
    const repository = new FixtureRepository(projects);
    const load = vi.spyOn(repository, "loadProjectDetail");
    const { container } = render(<App repository={repository} />);
    for (const project of projects) {
      fireEvent.click(await screen.findByRole("button", { name: new RegExp(project.name + ",") }));
      await waitFor(() => expect(container.querySelector("#detail-title")).toHaveTextContent(project.name));
    }
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: /上一個檢視的專案/ }));
      fireEvent.click(screen.getByRole("button", { name: "關閉詳情" }));
    });
    await act(async () => { await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))); });
    expect(container.querySelector("#detail-title")).toBeNull();
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("does not copy stale content when the required project detail fails", async () => {
    const repository = new FixtureRepository();
    repository.loadProjectDetail = vi.fn(async () => {
      throw new Error("detail unavailable for recap");
    });
    render(<App repository={repository} />);

    const row = await screen.findByRole("button", { name: /debrief,/ });
    fireEvent.keyDown(row, { key: "Enter", metaKey: true });

    expect(
      await screen.findByText("無法複製交接摘要。請再試一次。"),
    ).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent("detail unavailable for recap");
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled();
  });

  it("reports a clipboard failure without claiming recap success", async () => {
    const repository = new FixtureRepository();
    vi.mocked(navigator.clipboard.writeText).mockRejectedValueOnce(
      new Error("clipboard unavailable for recap"),
    );
    render(<App repository={repository} />);

    const row = await screen.findByRole("button", { name: /debrief,/ });
    fireEvent.keyDown(row, { key: "Enter", metaKey: true });

    expect(
      await screen.findByText("無法複製交接摘要。請再試一次。"),
    ).toBeInTheDocument();
    expect(screen.queryByText("debrief recap 已複製")).not.toBeInTheDocument();
    expect(navigator.clipboard.writeText).toHaveBeenCalledOnce();
  });

  it("copies the exact older timeline session without another read or native action", async () => {
    const base = projectFixture();
    const newerReady = {
      ...base.latestSession!,
      summary: {
        ...base.latestSession!.summary!,
        stateSummary: "NEWER_PROJECT_HANDOFF_MUST_STAY_OUT",
      },
    };
    const olderReady = {
      ...base.latestSession!,
      id: 9,
      endedAt: "2026-07-28T12:00:00.000Z",
      summary: {
        ...base.latestSession!.summary!,
        id: 19,
        sessionId: 9,
        stateSummary: "EXACT_OLDER_TIMELINE_HANDOFF",
      },
    };
    const project = projectFixture({ latestSession: newerReady });
    const repository = new FixtureRepository([project]);
    repository.loadProjectDetail = vi.fn(async () => ({
      project: structuredClone(project),
      sessions: structuredClone([newerReady, olderReady]),
    }));
    render(<App repository={repository} />);

    fireEvent.click(await screen.findByRole("button", { name: /debrief,/ }));
    await screen.findByRole("dialog", { name: "debrief session 詳情" });
    const readsBeforeCopy = {
      detail: vi.mocked(repository.loadProjectDetail).mock.calls.length,
      turns: repository.turnLogLoads.length,
    };
    fireEvent.click(screen.getByRole("button", { name: `${formatDate(olderReady.endedAt)} 1 個 session` }));
    const exactActions = screen.getAllByRole("button", {
      name: /複製此 session 的交接摘要：/,
    });
    fireEvent.click(exactActions[1]!);

    await waitFor(() =>
      expect(navigator.clipboard.writeText).toHaveBeenCalledTimes(1),
    );
    const recap = vi.mocked(navigator.clipboard.writeText).mock.calls[0]?.[0];
    expect(recap).toContain("EXACT_OLDER_TIMELINE_HANDOFF");
    expect(recap).not.toContain("NEWER_PROJECT_HANDOFF_MUST_STAY_OUT");
    expect(vi.mocked(repository.loadProjectDetail)).toHaveBeenCalledTimes(
      readsBeforeCopy.detail,
    );
    expect(repository.turnLogLoads).toHaveLength(readsBeforeCopy.turns);
    expect(repository.terminalProjects).toHaveLength(0);
    expect(repository.editorProjects).toHaveLength(0);
    expect(
      await screen.findByText("此 session 的交接摘要已複製"),
    ).toBeInTheDocument();
  });

  it("logs an exact-session clipboard failure while showing only safe localized guidance", async () => {
    const rawFailure = "RAW_SESSION_RECAP_CLIPBOARD_SENTINEL";
    const repository = new FixtureRepository();
    repository.copyRecap = vi.fn(async () => {
      throw new Error(rawFailure);
    });
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    render(<App repository={repository} />);

    fireEvent.click(await screen.findByRole("button", { name: /debrief,/ }));
    await screen.findByRole("dialog", { name: "debrief session 詳情" });
    fireEvent.click(
      screen.getByRole("button", {
        name: /複製此 session 的交接摘要：/,
      }),
    );

    expect(
      await screen.findByText("無法複製此 session 的交接摘要。請再試一次。"),
    ).toBeInTheDocument();
    expect(screen.queryByText(rawFailure)).not.toBeInTheDocument();
    expect(consoleError).toHaveBeenCalledWith(rawFailure);
    expect(
      screen.getByRole("button", {
        name: /重新複製此 session 的交接摘要：/,
      }),
    ).toHaveTextContent("複製失敗，再試一次");
  });

  it.each([
    ["openTerminal", /Terminal/, "無法開啟 Terminal"],
    ["openEditor", /Cursor/, "無法開啟編輯器"],
    ["openVisualStudioCode", /Visual Studio Code/, "無法開啟 Visual Studio Code"],
    ["openWarp", /Warp/, "無法開啟 Warp"],
  ] as const)("keeps %s failures private and retries the same project", async (method, label, safeCopy) => {
    const repository = new FixtureRepository();
    const raw = "/private/path SELECT secret PROVIDER_RAW https://secret.invalid REQUEST_RAW";
    repository.runtimeStatus.applications.editor = { kind: "cursor", name: "Cursor", available: true };
    const action = vi.spyOn(repository, method).mockRejectedValueOnce(new Error(raw)).mockResolvedValue(undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    render(<App repository={repository} />);
    await screen.findByText("debrief");
    fireEvent.click(screen.getByLabelText("debrief 更多動作"));
    fireEvent.click(screen.getByRole("button", { name: label }));
    expect(await screen.findByRole("alert")).toHaveTextContent(safeCopy);
    expect(document.body).not.toHaveTextContent(raw);
    fireEvent.click(screen.getByRole("button", { name: "再試一次" }));
    await waitFor(() => expect(action).toHaveBeenCalledTimes(2));
    expect(action.mock.calls.map(([project]) => project.id)).toEqual([1, 1]);
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
  });

  it("does not copy or show a late recap after navigation invalidates the request", async () => {
    const repository = new FixtureRepository();
    const originalLoad = repository.loadProjectDetail.bind(repository);
    let release!: (detail: ProjectDetail) => void;
    repository.loadProjectDetail = vi.fn(() => new Promise<ProjectDetail>((resolve) => { release = resolve; }));
    render(<App repository={repository} />);
    const row = await screen.findByRole("button", { name: /debrief,/ });
    fireEvent.keyDown(row, { key: "Enter", metaKey: true });
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "different project" } });
    await act(async () => release((await originalLoad(1))!));
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled();
    expect(screen.queryByText("交接摘要已複製")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("toggles and restores the persistent sidebar without losing search access", async () => {
    const repository = new FixtureRepository();
    const first = render(<App repository={repository} />);
    await screen.findByText("debrief");
    const sidebar = screen.getByRole("complementary", {
      name: "專案導覽",
    });

    expect(
      screen.getAllByRole("button", { name: "隱藏側邊欄" }),
    ).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "隱藏側邊欄" }));
    expect(sidebar).toHaveAttribute("hidden");
    expect(window.localStorage.getItem("debrief-sidebar-visible")).toBe(
      "false",
    );
    expect(
      screen.getByRole("button", { name: "顯示側邊欄" }),
    ).toBeInTheDocument();

    first.unmount();
    render(<App repository={repository} />);
    await screen.findByText("debrief");
    expect(
      screen.getByRole("button", { name: "顯示側邊欄" }),
    ).toBeInTheDocument();

    fireEvent.keyDown(window, {
      key: "s",
      metaKey: true,
      shiftKey: true,
    });
    expect(
      screen.getAllByRole("button", { name: "隱藏側邊欄" }),
    ).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "隱藏側邊欄" }));
    fireEvent.keyDown(window, { key: "f", metaKey: true });
    await waitFor(() =>
      expect(
        screen.getByRole("searchbox", {
          name: "搜尋專案、分支與摘要",
        }),
      ).toHaveFocus(),
    );
    expect(window.localStorage.getItem("debrief-sidebar-visible")).toBe(
      "false",
    );
  });

  it("auto-collapses the sidebar for compact detail and restores it from the toolbar", async () => {
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 980,
    });
    const repository = new FixtureRepository();
    render(<App repository={repository} />);
    await screen.findByText("debrief");
    const sidebar = screen.getByRole("complementary", {
      name: "專案導覽",
    });
    expect(sidebar).not.toHaveAttribute("hidden");

    fireEvent.click(
      screen.getByRole("button", { name: /debrief, 閒置/ }),
    );
    expect(
      await screen.findByRole("dialog", {
        name: "debrief session 詳情",
      }),
    ).toBeInTheDocument();
    expect(sidebar).toHaveAttribute("hidden");

    fireEvent.click(
      screen.getByRole("button", { name: "顯示側邊欄" }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", {
          name: "debrief session 詳情",
        }),
      ).not.toBeInTheDocument(),
    );
    expect(sidebar).not.toHaveAttribute("hidden");
  });

  it("opens the command palette and navigates to honest source evidence", async () => {
    const repository = new FixtureRepository();
    render(<App repository={repository} />);
    await screen.findByText("debrief");

    const commandButton = screen.getByRole("button", {
      name: "開啟快速前往",
    });
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    expect(
      await screen.findByRole("dialog", { name: "快速前往" }),
    ).toBeInTheDocument();
    const commandSearch = screen.getByRole("combobox", {
      name: "搜尋頁面或專案",
    });
    expect(commandSearch).toHaveFocus();
    const lastOption = screen.getAllByRole("option").at(-1)!;
    fireEvent.keyDown(commandSearch, {
      key: "Tab",
      shiftKey: true,
    });
    expect(lastOption).toHaveFocus();
    fireEvent.keyDown(lastOption, { key: "Tab" });
    expect(commandSearch).toHaveFocus();

    fireEvent.keyDown(commandSearch, { key: "Escape" });
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "快速前往" }),
      ).not.toBeInTheDocument(),
    );
    await waitFor(() => expect(commandButton).toHaveFocus());

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const reopenedSearch = await screen.findByRole("combobox", {
      name: "搜尋頁面或專案",
    });
    fireEvent.change(reopenedSearch, { target: { value: "資料來源" } });
    fireEvent.keyDown(reopenedSearch, { key: "Enter" });

    const sourcesHeading = await screen.findByRole("heading", {
      name: "資料來源",
      level: 1,
    });
    expect(sourcesHeading).toBeInTheDocument();
    await waitFor(() => expect(sourcesHeading).toHaveFocus());
    expect(
      await screen.findByText("工作台無獨立健康訊號 · 選用"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/不可用時改用原始 JSONL/),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "開啟設定" }));
    await waitFor(() =>
      expect(repository.privacySecurityOpens).toBe(1),
    );
  });

  it("moves command page clicks to the destination heading and returns close paths to the trigger", async () => {
    const repository = new FixtureRepository();
    render(<App repository={repository} />);
    await screen.findByText("debrief");

    const commandButton = screen.getByRole("button", {
      name: "開啟快速前往",
    });
    fireEvent.click(commandButton);
    const search = await screen.findByRole("combobox", {
      name: "搜尋頁面或專案",
    });
    fireEvent.change(search, { target: { value: "最近" } });
    fireEvent.click(screen.getByRole("option", { name: /最近/ }));

    const recentHeading = await screen.findByRole("heading", {
      name: "最近專案",
      level: 1,
    });
    await waitFor(() => expect(recentHeading).toHaveFocus());

    fireEvent.click(commandButton);
    const backdrop = document.querySelector(".command-backdrop");
    expect(backdrop).not.toBeNull();
    fireEvent.mouseDown(backdrop!);
    await waitFor(() => expect(commandButton).toHaveFocus());

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    await screen.findByRole("dialog", { name: "快速前往" });
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    await waitFor(() => expect(commandButton).toHaveFocus());
  });

  it("sequences command project Enter and click once before Inspector focus wins", async () => {
    const repository = new FixtureRepository([
      projectFixture(),
      projectFixture({
        id: 2,
        name: "hermes",
        path: "/Users/demo/Projects/hermes",
        latestSession: {
          ...projectFixture().latestSession!,
          id: 11,
          projectId: 2,
        },
      }),
    ]);
    render(<App repository={repository} />);
    await screen.findByText("hermes");
    const commandButton = screen.getByRole("button", {
      name: "開啟快速前往",
    });

    fireEvent.click(commandButton);
    const firstSearch = await screen.findByRole("combobox", {
      name: "搜尋頁面或專案",
    });
    fireEvent.change(firstSearch, { target: { value: "debrief" } });
    fireEvent.keyDown(firstSearch, { key: "Enter" });
    const firstClose = await screen.findByRole("button", {
      name: "關閉詳情",
    });
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "關閉詳情" }),
      ).toHaveFocus(),
    );
    expect(repository.detailLoads).toEqual([1]);

    fireEvent.click(firstClose);
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "debrief session 詳情" }),
      ).not.toBeInTheDocument(),
    );
    fireEvent.click(commandButton);
    const secondSearch = await screen.findByRole("combobox", {
      name: "搜尋頁面或專案",
    });
    fireEvent.change(secondSearch, { target: { value: "hermes" } });
    fireEvent.click(screen.getByRole("option", { name: /hermes/ }));
    await screen.findByRole("button", {
      name: "關閉詳情",
    });
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "關閉詳情" }),
      ).toHaveFocus(),
    );
    expect(repository.detailLoads).toEqual([1, 2]);
  });

  it("keeps the command trigger as the stable project-selection failure fallback", async () => {
    const repository = new FixtureRepository();
    let rejectSelection!: (reason: Error) => void;
    repository.loadProjectDetail = (projectId) => {
      repository.detailLoads.push(projectId);
      return new Promise<ProjectDetail>((_resolve, reject) => {
        rejectSelection = reject;
      });
    };
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    render(<App repository={repository} />);
    await screen.findByText("debrief");
    const commandButton = screen.getByRole("button", {
      name: "開啟快速前往",
    });

    fireEvent.click(commandButton);
    const search = await screen.findByRole("combobox", {
      name: "搜尋頁面或專案",
    });
    fireEvent.change(search, { target: { value: "debrief" } });
    fireEvent.keyDown(search, { key: "Enter" });

    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "快速前往" }),
      ).not.toBeInTheDocument(),
    );
    await waitFor(() => expect(commandButton).toHaveFocus());
    expect(repository.detailLoads).toEqual([1]);

    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.body).toHaveFocus();
    await act(async () => {
      rejectSelection(new Error("RAW_COMMAND_PROJECT_FAILURE"));
      await Promise.resolve();
    });
    await waitFor(() => expect(commandButton).toHaveFocus());
    expect(
      screen.queryByRole("dialog", { name: "debrief session 詳情" }),
    ).not.toBeInTheDocument();
  });

  it("does not steal a newer connected focus target when a slow project load completes", async () => {
    const project = projectFixture();
    const repository = new FixtureRepository([project]);
    let resolveSelection!: (detail: ProjectDetail) => void;
    repository.loadProjectDetail = (projectId) => {
      repository.detailLoads.push(projectId);
      return new Promise<ProjectDetail>((resolve) => {
        resolveSelection = resolve;
      });
    };
    render(<App repository={repository} />);
    await screen.findByText("debrief");

    fireEvent.click(
      screen.getByRole("button", { name: "開啟快速前往" }),
    );
    const commandSearch = await screen.findByRole("combobox", {
      name: "搜尋頁面或專案",
    });
    fireEvent.change(commandSearch, { target: { value: "debrief" } });
    fireEvent.keyDown(commandSearch, { key: "Enter" });
    await waitFor(() => expect(repository.detailLoads).toEqual([1]));
    await screen.findByRole("dialog", { name: "載入詳情" });
    await waitFor(() =>
      expect(
        document.querySelector(".handoff-inspector:not([aria-busy='true'])"),
      ).not.toBeNull(),
    );

    const globalSearch = screen.getByRole("searchbox", {
      name: "搜尋專案、分支與摘要",
    });
    globalSearch.focus();
    expect(globalSearch).toHaveFocus();
    await act(async () => {
      resolveSelection({
        project: structuredClone(project),
        sessions: [structuredClone(project.latestSession!)],
      });
      await Promise.resolve();
    });

    expect(
      await screen.findByRole("dialog", { name: "debrief session 詳情" }),
    ).toBeInTheDocument();
    await waitFor(() => expect(globalSearch).toHaveFocus());
    expect(repository.detailLoads).toEqual([1]);
  });

  it("ignores a late command project completion after a newer selection wins", async () => {
    const first = projectFixture();
    const second = projectFixture({
      id: 2,
      name: "hermes",
      path: "/Users/demo/Projects/hermes",
      latestSession: {
        ...projectFixture().latestSession!,
        id: 11,
        projectId: 2,
      },
    });
    const repository = new FixtureRepository([first, second]);
    const resolvers = new Map<number, (detail: ProjectDetail) => void>();
    repository.loadProjectDetail = (projectId) => {
      repository.detailLoads.push(projectId);
      return new Promise<ProjectDetail>((resolve) => {
        resolvers.set(projectId, resolve);
      });
    };
    render(<App repository={repository} />);
    await screen.findByText("hermes");
    const commandButton = screen.getByRole("button", {
      name: "開啟快速前往",
    });

    fireEvent.click(commandButton);
    let search = await screen.findByRole("combobox", {
      name: "搜尋頁面或專案",
    });
    fireEvent.change(search, { target: { value: "debrief" } });
    fireEvent.keyDown(search, { key: "Enter" });
    await waitFor(() => expect(commandButton).toHaveFocus());
    expect(repository.detailLoads).toEqual([1]);

    fireEvent.click(commandButton);
    search = await screen.findByRole("combobox", {
      name: "搜尋頁面或專案",
    });
    fireEvent.change(search, { target: { value: "hermes" } });
    fireEvent.click(screen.getByRole("option", { name: /hermes/ }));
    await waitFor(() => expect(repository.detailLoads).toEqual([1, 2]));

    await act(async () => {
      resolvers.get(2)!({
        project: structuredClone(second),
        sessions: [structuredClone(second.latestSession!)],
      });
      await Promise.resolve();
    });
    const hermesDialog = await screen.findByRole("dialog", {
      name: "hermes session 詳情",
    });
    await waitFor(() =>
      expect(
        hermesDialog.querySelector(".inspector-close"),
      ).toHaveFocus(),
    );

    await act(async () => {
      resolvers.get(1)!({
        project: structuredClone(first),
        sessions: [structuredClone(first.latestSession!)],
      });
      await Promise.resolve();
    });
    expect(repository.detailLoads).toEqual([1, 2]);
    expect(
      screen.queryByRole("dialog", { name: "debrief session 詳情" }),
    ).not.toBeInTheDocument();
    expect(hermesDialog).toBeInTheDocument();
    expect(hermesDialog.querySelector(".inspector-close")).toHaveFocus();
  });

  it("announces only filtered counts while search retains focus", async () => {
    const repository = new FixtureRepository([
      projectFixture(),
      projectFixture({
        id: 2,
        name: "hermes",
        path: "/Users/demo/Projects/hermes",
        latestSession: {
          ...projectFixture().latestSession!,
          id: 11,
          projectId: 2,
        },
      }),
    ]);
    render(<App repository={repository} />);
    await screen.findByText("hermes");
    const search = screen.getByRole("searchbox", {
      name: "搜尋專案、分支與摘要",
    });

    search.focus();
    fireEvent.change(search, { target: { value: "   " } });
    expect(screen.queryByRole("status")).not.toBeInTheDocument();

    fireEvent.change(search, { target: { value: "debrief" } });
    expect(search).toHaveFocus();
    let statuses = screen.getAllByRole("status");
    expect(statuses).toHaveLength(1);
    expect(statuses[0]).toHaveTextContent("目前篩選顯示 1 個專案");

    const rawQuery = "RAW_QUERY_/Users/demo/Projects/hermes_phase-3/app-shell";
    fireEvent.change(search, { target: { value: rawQuery } });
    expect(search).toHaveFocus();
    statuses = screen.getAllByRole("status");
    expect(statuses).toHaveLength(1);
    expect(statuses[0]).toHaveTextContent("目前篩選顯示 0 個專案");
    expect(statuses[0]).not.toHaveTextContent(rawQuery);
    expect(statuses[0]).not.toHaveTextContent(/hermes|phase-3|Users\/demo/);

    fireEvent.click(screen.getByRole("button", { name: "清除搜尋" }));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Codex" }));
    statuses = screen.getAllByRole("status");
    expect(statuses).toHaveLength(1);
    expect(statuses[0]).toHaveTextContent("目前篩選顯示 2 個專案");
    search.focus();
    fireEvent.change(search, { target: { value: "debrief" } });
    expect(search).toHaveFocus();
    statuses = screen.getAllByRole("status");
    expect(statuses).toHaveLength(1);
    expect(statuses[0]).toHaveTextContent("目前篩選顯示 1 個專案");
  });

  it("clears a filtered-zero state back to global search focus", async () => {
    const repository = new FixtureRepository();
    render(<App repository={repository} />);
    await screen.findByText("debrief");
    const search = screen.getByRole("searchbox", {
      name: "搜尋專案、分支與摘要",
    });

    fireEvent.change(search, { target: { value: "no-project-can-match" } });
    fireEvent.click(screen.getByRole("button", { name: "Codex" }));
    fireEvent.click(screen.getByRole("button", { name: "清除篩選" }));

    await waitFor(() => expect(search).toHaveFocus());
    expect(search).toHaveValue("");
    expect(screen.getByRole("button", { name: "全部" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(
      screen.getByRole("heading", { name: "接手總覽", level: 1 }),
    ).toBeInTheDocument();
    expect(screen.getByText("debrief")).toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("opens Usage from the sidebar and keeps Reload aligned to the active dashboard", async () => {
    const repository = new FixtureRepository();
    render(<App repository={repository} />);
    await screen.findByText("debrief");

    fireEvent.click(screen.getByRole("button", { name: "用量統計" }));
    expect(
      await screen.findByRole("heading", {
        name: "用量總覽",
        level: 1,
      }),
    ).toBeInTheDocument();
    await waitFor(() => expect(repository.usageDashboardLoads).toBe(1));
    await waitFor(() => expect(repository.accountOverviewLoads).toBe(1));
    expect(
      await screen.findByLabelText("觀測 Token: 2,000,000 tokens"),
    ).toBeInTheDocument();
    expect(screen.getByText("Codex Fixture")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /^重新讀取/ }));
    await waitFor(() => expect(repository.usageDashboardLoads).toBe(2));
    await waitFor(() => expect(repository.accountOverviewLoads).toBe(2));
  });

  it("opens Settings with Cmd+, switches locale, and restores search, selection, and detail", async () => {
    const repository = new FixtureRepository();
    render(<App repository={repository} />);
    await screen.findByText("debrief");

    fireEvent.click(
      screen.getByRole("button", { name: /debrief, 閒置/ }),
    );
    expect(
      await screen.findByRole("dialog", {
        name: "debrief session 詳情",
      }),
    ).toBeInTheDocument();

    const search = screen.getByRole("searchbox", {
      name: "搜尋專案、分支與摘要",
    });
    fireEvent.change(search, { target: { value: "debrief" } });
    fireEvent.keyDown(window, { key: ",", metaKey: true });

    const settingsHeading = await screen.findByRole("heading", {
      name: "設定",
      level: 1,
    });
    expect(settingsHeading).toBeInTheDocument();
    expect(
      screen.queryByRole("dialog", {
        name: "debrief session 詳情",
      }),
    ).not.toBeInTheDocument();
    await waitFor(() =>
      expect(
        screen.getByRole("radio", { name: "繁體中文" }),
      ).toHaveFocus(),
    );
    fireEvent.click(
      screen.getByRole("radio", { name: "English" }),
    );

    expect(
      await screen.findByRole("heading", { name: "Settings", level: 1 }),
    ).toBeInTheDocument();
    expect(document.documentElement.lang).toBe("en");
    expect(window.localStorage.getItem("debrief-locale")).toBe("en");
    expect(
      screen.getByRole("searchbox", {
        name: "Search projects, branches, and summaries",
      }),
    ).toHaveValue("debrief");
    expect(
      screen.getByRole("radio", { name: "English" }),
    ).toBeChecked();

    fireEvent.click(
      screen.getByRole("button", { name: /^Handoff Overview/ }),
    );
    expect(
      await screen.findByRole("dialog", {
        name: "debrief session details",
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("searchbox", {
        name: "Search projects, branches, and summaries",
      }),
    ).toHaveValue("debrief");
    expect(
      document.querySelector(".handoff-row-search-match"),
    ).toHaveTextContent("Project name·debrief");

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", {
          name: "debrief session details",
        }),
      ).not.toBeInTheDocument(),
    );

    fireEvent.keyDown(window, { key: ",", metaKey: true });
    fireEvent.click(
      screen.getByRole("button", {
        name: "Open macOS Privacy & Security",
      }),
    );
    await waitFor(() => expect(repository.privacySecurityOpens).toBe(1));
  });

  it("keeps service recovery actionable without leaking service errors into Privacy", async () => {
    const repository = new FixtureRepository();
    const loadRuntimeStatus = repository.loadRuntimeStatus.bind(repository);
    let serviceAvailable = true;
    repository.loadRuntimeStatus = async () => {
      if (!serviceAvailable) throw new Error("service unavailable");
      return loadRuntimeStatus();
    };
    render(<App repository={repository} />);
    await screen.findByText("debrief");
    await waitFor(() => expect(repository.runtimeStatusLoads).toBeGreaterThan(0));

    serviceAvailable = false;
    fireEvent.click(
      screen.getByRole("button", { name: /重新讀取/ }),
    );
    expect(
      await screen.findByRole("button", { name: "重新檢查狀態" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "無法讀取背景服務狀態。已保留上次狀態，請重試。",
    );

    fireEvent.click(
      screen.getByRole("button", { name: /^資料來源:/ }),
    );
    expect(
      await screen.findByRole("button", { name: "重新檢查狀態" }),
    ).toBeInTheDocument();

    fireEvent.keyDown(window, { key: ",", metaKey: true });
    expect(
      await screen.findByRole("heading", { name: "設定", level: 1 }),
    ).toBeInTheDocument();
    expect(screen.queryByText("無法讀取背景服務狀態。已保留上次狀態，請重試。")).not.toBeInTheDocument();

    repository.openPrivacySecurity = async () => {
      throw new Error("privacy unavailable");
    };
    fireEvent.click(
      screen.getByRole("button", {
        name: "開啟 macOS「隱私權與安全性」",
      }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "無法開啟 macOS 隱私權設定。請重試或手動開啟系統設定。",
    );

    fireEvent.click(
      screen.getByRole("button", { name: /^資料來源:/ }),
    );
    expect(screen.getByText("無法開啟 macOS 隱私權設定。請重試或手動開啟系統設定。")).toBeInTheDocument();
    expect(
      await screen.findByRole("button", { name: "重新檢查狀態" }),
    ).toBeInTheDocument();
    serviceAvailable = true;
    fireEvent.click(
      screen.getByRole("button", { name: "重新檢查狀態" }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "重新檢查狀態" }),
      ).not.toBeInTheDocument(),
    );

    fireEvent.click(screen.getByRole("button", { name: /^接手總覽/ }));
    expect(
      screen.queryByRole("button", { name: "重新檢查狀態" }),
    ).not.toBeInTheDocument();
  });

  it("persists the explicit light and dark theme preference", async () => {
    const repository = new FixtureRepository();
    const first = render(<App repository={repository} />);
    await screen.findByText("debrief");

    expect(document.documentElement.dataset.theme).toBe("light");
    fireEvent.click(
      screen.getByRole("button", { name: "切換深色模式" }),
    );
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(window.localStorage.getItem("debrief-theme")).toBe("dark");

    first.unmount();
    render(<App repository={repository} />);
    await screen.findByText("debrief");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(
      screen.getByRole("button", { name: "切換淺色模式" }),
    ).toBeInTheDocument();
  });

  it("times out the initial index query and recovers on retry", async () => {
    vi.useRealTimers();
    vi.useFakeTimers({ now: TEST_NOW });
    const repository = new FixtureRepository();
    let blocked = true;
    const originalLoad = repository.loadSnapshot.bind(repository);
    repository.loadSnapshot = () =>
      blocked ? new Promise(() => undefined) : originalLoad();

    render(<App repository={repository} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });

    expect(screen.getByRole("alert")).toHaveTextContent(/5 秒內沒有回應/);
    blocked = false;
    fireEvent.click(screen.getByRole("button", { name: "再試一次" }));
    await act(async () => {
      await Promise.resolve();
    });
    vi.useRealTimers();
    expect(await screen.findByText("debrief")).toBeInTheDocument();
  });

  it("keeps the last snapshot visible when a later refresh fails", async () => {
    const repository = new FixtureRepository();
    render(<App repository={repository} />);
    expect(await screen.findByText("debrief")).toBeInTheDocument();

    repository.loadSnapshot = async () => {
      throw new Error("refresh unavailable");
    };
    fireEvent.click(
      screen.getByRole("button", { name: /重新讀取/ }),
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "無法更新專案總覽。既有資料已保留，請再試一次。",
    );
    expect(document.body).not.toHaveTextContent("refresh unavailable");
    expect(screen.getByText("debrief")).toBeInTheDocument();
  });

  it("keeps prior content mounted while manual refresh feedback is busy", async () => {
    const repository = new FixtureRepository();
    render(<App repository={repository} />);
    expect(await screen.findByText("debrief")).toBeInTheDocument();
    const nextSnapshot = await repository.loadSnapshot();
    let resolveRefresh!: (snapshot: typeof nextSnapshot) => void;
    repository.loadSnapshot = () =>
      new Promise((resolve) => {
        resolveRefresh = resolve;
      });

    fireEvent.click(screen.getByRole("button", { name: /重新讀取/ }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /更新中/ })).toBeDisabled(),
    );
    expect(screen.getByRole("main")).toHaveAttribute("aria-busy", "true");
    expect(screen.getByText("debrief")).toBeInTheDocument();

    await act(async () => resolveRefresh(nextSnapshot));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /重新讀取/ })).toBeEnabled(),
    );
    expect(screen.getByRole("main")).toHaveAttribute("aria-busy", "false");
  });

  it("installs the approved background service from the runtime banner", async () => {
    const repository = new FixtureRepository();
    repository.runtimeStatus = {
      ...repository.runtimeStatus,
      daemon: {
        ...repository.runtimeStatus.daemon,
        installed: false,
        running: false,
        pid: null,
        state: null,
      },
      config: {
        exists: false,
        gatewayConfigured: false,
        summaryModelConfigured: false,
      },
    };
    render(<App repository={repository} />);

    expect(
      screen.queryByRole("button", {
        name: "開啟 macOS「隱私權與安全性」",
      }),
    ).not.toBeInTheDocument();
    fireEvent.click(
      await screen.findByRole("button", {
        name: "安裝並啟動背景服務",
      }),
    );
    await waitFor(() => expect(repository.daemonInstalls).toBe(1));
    expect(repository.runtimeStatus.daemon.running).toBe(true);
  });

  it("does not show a health banner for a usable rules fallback", async () => {
    const repository = new FixtureRepository();
    repository.runtimeStatus = {
      ...repository.runtimeStatus,
      config: {
        exists: true,
        gatewayConfigured: true,
        summaryModelConfigured: false,
      },
    };

    render(<App repository={repository} />);

    expect(await screen.findByText("debrief")).toBeInTheDocument();
    expect(
      screen.queryByRole("heading", {
        name: "背景服務正在執行 · 規則式摘要",
      }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", {
        name: "開啟 macOS「隱私權與安全性」",
      }),
    ).not.toBeInTheDocument();
  });

  it("renders detail immediately while the newest turn log loads independently", async () => {
    const repository = new FixtureRepository();
    let resolveTurnLog: (page: SessionTurnLogPage) => void =
      () => undefined;
    repository.loadSessionTurnLog = vi.fn(
      () =>
        new Promise<SessionTurnLogPage>((resolve) => {
          resolveTurnLog = resolve;
        }),
    );
    render(<App repository={repository} />);

    fireEvent.click(
      await screen.findByRole("button", { name: /debrief, 閒置/ }),
    );
    expect(
      await screen.findByRole("dialog", { name: "debrief session 詳情" }),
    ).toBeInTheDocument();
    expect(
      screen.getAllByText("The app shell renders real project data."),
    ).toHaveLength(3);
    expect(screen.getByRole("status")).toHaveTextContent(
      "正在讀取原始對話",
    );

    await act(async () => {
      resolveTurnLog(turnLogFixture());
    });
    expect(
      await screen.findByText("請完成原始對話 fixture。"),
    ).toBeInTheDocument();
  });

  it("auto-loads only the newest session and leaves older logs on demand", async () => {
    const project = projectFixture();
    const newest = project.latestSession!;
    const older = {
      ...newest,
      id: 9,
      endedAt: "2026-07-28T12:00:00.000Z",
      summary: {
        ...newest.summary!,
        id: 19,
        sessionId: 9,
      },
    };
    const repository = new FixtureRepository([project]);
    repository.loadProjectDetail = async () => ({
      project,
      sessions: [newest, older],
    });
    render(<App repository={repository} />);

    fireEvent.click(
      await screen.findByRole("button", { name: /debrief, 閒置/ }),
    );
    await waitFor(() => expect(repository.turnLogLoads).toEqual([10]));
    fireEvent.click(screen.getByRole("button", { name: `${formatDate(older.endedAt)} 1 個 session` }));
    expect(repository.turnLogLoads).toEqual([10]);
    fireEvent.click(
      screen.getByRole("button", { name: "查看原始對話" }),
    );
    await waitFor(() => expect(repository.turnLogLoads).toEqual([10, 9]));
  });

  it("P0-2 keeps Settings, Data Sources, and Usage reachable on initial load error and refreshes after daemon install", async () => {
    const repository = new FixtureRepository();
    const originalLoadSnapshot = repository.loadSnapshot.bind(repository);
    let failSnapshot = true;
    repository.loadSnapshot = vi.fn(async () => {
      if (failSnapshot) throw new Error("db missing");
      return originalLoadSnapshot();
    });
    repository.runtimeStatus = {
      ...repository.runtimeStatus,
      databaseExists: false,
      daemon: {
        ...repository.runtimeStatus.daemon,
        installed: false,
        running: false,
        pid: null,
        state: null,
      },
    };
    const originalInstall = repository.installDaemon.bind(repository);
    repository.installDaemon = vi.fn(async () => {
      failSnapshot = false;
      repository.runtimeStatus.databaseExists = true;
      return originalInstall();
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    render(<App repository={repository} />);
    expect(await screen.findByRole("heading", { name: "無法讀取 Debrief 資料" })).toBeInTheDocument();

    // Settings (Cmd+,) remains reachable
    fireEvent.keyDown(window, { key: ",", metaKey: true });
    expect(await screen.findByRole("heading", { name: "設定", level: 1 })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "無法讀取 Debrief 資料" })).not.toBeInTheDocument();

    // Usage remains reachable
    fireEvent.click(screen.getByRole("button", { name: "用量統計" }));
    expect(await screen.findByRole("heading", { name: "用量總覽", level: 1 })).toBeInTheDocument();

    // Data Sources remains reachable and installing daemon triggers dashboard.refresh()
    fireEvent.click(screen.getByRole("button", { name: /^資料來源:/ }));
    expect(await screen.findByRole("heading", { name: "資料來源", level: 1 })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "安裝並啟動" }));
    await waitFor(() => expect(repository.daemonInstalls).toBe(1));
    await waitFor(() => expect(repository.snapshotLoads).toBe(1));

    // Returning to Overview now displays loaded workspace
    fireEvent.click(screen.getByRole("button", { name: /^接手總覽/ }));
    expect(await screen.findByText("debrief")).toBeInTheDocument();
  });

  it("P1-4 preserves sidebar view, search query, and tool filter on DetailPanel Previous/Next navigation", async () => {
    const live = {
      pid: 77,
      tool: "claude-code" as const,
      tmuxTarget: null,
      detectedAt: TEST_NOW.toISOString(),
    };
    const alpha = projectFixture({
      id: 1,
      name: "Shared Alpha",
      path: "/Users/demo/Projects/shared-alpha",
      liveStatus: live,
      latestSession: { ...projectFixture().latestSession!, id: 101, projectId: 1, tool: "claude-code" },
    });
    const beta = projectFixture({
      id: 2,
      name: "Shared Beta",
      path: "/Users/demo/Projects/shared-beta",
      liveStatus: live,
      latestSession: { ...projectFixture().latestSession!, id: 102, projectId: 2, tool: "claude-code" },
    });
    const repository = new FixtureRepository([alpha, beta]);
    const { container } = render(<App repository={repository} />);
    await screen.findByText("Shared Alpha");

    fireEvent.click(screen.getByRole("button", { name: /^執行中/ }));
    const search = screen.getByRole("searchbox", { name: "搜尋專案、分支與摘要" });
    fireEvent.change(search, { target: { value: "Shared" } });
    fireEvent.click(
      within(screen.getByRole("group", { name: "Agent 工具篩選" })).getByRole("button", { name: "Claude" }),
    );

    fireEvent.click(screen.getByRole("button", { name: /Shared Alpha,/ }));
    await waitFor(() => expect(container.querySelector("#detail-title")).toHaveTextContent("Shared Alpha"));
    fireEvent.click(screen.getByRole("button", { name: /Shared Beta,/ }));
    await waitFor(() => expect(container.querySelector("#detail-title")).toHaveTextContent("Shared Beta"));

    fireEvent.click(screen.getByRole("button", { name: /上一個檢視的專案：Shared Alpha/ }));
    await waitFor(() => expect(container.querySelector("#detail-title")).toHaveTextContent("Shared Alpha"));

    expect(screen.getByRole("heading", { name: "執行中的 Agent", level: 1 })).toBeInTheDocument();
    expect(search).toHaveValue("Shared");
    expect(
      within(screen.getByRole("group", { name: "Agent 工具篩選" })).getByRole("button", { name: "Claude" }),
    ).toHaveAttribute("aria-pressed", "true");
  });

  it("P1-5 clears selected project when switching to Usage/Sources and blocks Cmd+Enter on non-project views", async () => {
    const repository = new FixtureRepository();
    render(<App repository={repository} />);
    fireEvent.click(await screen.findByRole("button", { name: /debrief, 閒置/ }));
    expect(await screen.findByRole("dialog", { name: "debrief session 詳情" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "用量統計" }));
    expect(await screen.findByRole("heading", { name: "用量總覽", level: 1 })).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Enter", metaKey: true });
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled();

    // Returning to Overview must NOT pop back a ghost DetailPanel
    fireEvent.click(screen.getByRole("button", { name: /^接手總覽/ }));
    expect(await screen.findByText("debrief")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("P1-6 clears non-empty global search or TurnLog filter on Escape without closing DetailPanel", async () => {
    const repository = new FixtureRepository();
    const { container } = render(<App repository={repository} />);
    fireEvent.click(await screen.findByRole("button", { name: /debrief, 閒置/ }));
    expect(await screen.findByRole("dialog", { name: "debrief session 詳情" })).toBeInTheDocument();
    await screen.findByText("請完成原始對話 fixture。");

    // Global search non-empty Escape clears query and keeps DetailPanel open
    const search = screen.getByRole("searchbox", { name: "搜尋專案、分支與摘要" });
    fireEvent.change(search, { target: { value: "debrief" } });
    fireEvent.keyDown(search, { key: "Escape" });
    expect(search).toHaveValue("");
    expect(screen.getByRole("dialog", { name: "debrief session 詳情" })).toBeInTheDocument();

    // TurnLog filter non-empty Escape clears filter and keeps DetailPanel open
    fireEvent.click(container.querySelector(".turn-log-filter-disclosure > summary")!);
    const turnFilter = screen.getByRole("searchbox", { name: "篩選已載入的輸入" });
    fireEvent.change(turnFilter, { target: { value: "fixture" } });
    fireEvent.keyDown(turnFilter, { key: "Escape" });
    expect(turnFilter).toHaveValue("");
    expect(screen.getByRole("dialog", { name: "debrief session 詳情" })).toBeInTheDocument();
  });

  it("P1-7 coordinates a single open project row menu and closes it on outside click", async () => {
    const repository = new FixtureRepository([
      projectFixture({ id: 1, name: "alpha" }),
      projectFixture({ id: 2, name: "beta", path: "/Users/demo/Projects/beta" }),
    ]);
    render(<App repository={repository} />);
    await screen.findByText("beta");

    const alphaCard = screen.getByTestId("project-card-1");
    const betaCard = screen.getByTestId("project-card-2");
    fireEvent.click(screen.getByLabelText("alpha 更多動作"));
    expect(alphaCard).toHaveAttribute("data-menu-open", "true");
    expect(betaCard).not.toHaveAttribute("data-menu-open");

    // Opening beta closes alpha
    fireEvent.click(screen.getByLabelText("beta 更多動作"));
    expect(alphaCard).not.toHaveAttribute("data-menu-open");
    expect(betaCard).toHaveAttribute("data-menu-open", "true");

    // Clicking outside closes beta
    fireEvent.pointerDown(document.body);
    expect(betaCard).not.toHaveAttribute("data-menu-open");
  });

  it("P1-8 sorts CommandPalette by recent activity, guards shortcuts while open, and restores row index on Escape", async () => {
    const projects = [
      projectFixture({ id: 1, name: "oldest-1", path: "/tmp/o1", lastActivityAt: "2026-07-01T00:00:00.000Z" }),
      projectFixture({ id: 2, name: "oldest-2", path: "/tmp/o2", lastActivityAt: "2026-07-02T00:00:00.000Z" }),
      projectFixture({ id: 3, name: "oldest-3", path: "/tmp/o3", lastActivityAt: "2026-07-03T00:00:00.000Z" }),
      projectFixture({ id: 4, name: "oldest-4", path: "/tmp/o4", lastActivityAt: "2026-07-04T00:00:00.000Z" }),
      projectFixture({ id: 5, name: "oldest-5", path: "/tmp/o5", lastActivityAt: "2026-07-05T00:00:00.000Z" }),
      projectFixture({ id: 6, name: "newest-6", path: "/tmp/n6", lastActivityAt: "2026-07-29T11:59:00.000Z" }),
    ];
    const repository = new FixtureRepository(projects);
    render(<App repository={repository} />);
    await screen.findByText("newest-6");

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    await screen.findByRole("dialog", { name: "快速前往" });

    // Recent projects in palette must include newest-6 and exclude oldest-1
    const optionTexts = screen.getAllByRole("option").map((node) => node.textContent ?? "");
    expect(optionTexts.some((text) => text.includes("newest-6"))).toBe(true);
    expect(optionTexts.some((text) => text.includes("oldest-1"))).toBe(false);

    // Cmd+2 and Cmd+Enter must be blocked while CommandPalette is open
    fireEvent.keyDown(window, { key: "2", metaKey: true });
    expect(screen.getByRole("heading", { name: "接手總覽", level: 1 })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Enter", metaKey: true });
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled();

    // Open oldest-3 via palette, then press Escape -> restores focus to oldest-3 row
    const search = screen.getByRole("combobox", { name: "搜尋頁面或專案" });
    fireEvent.change(search, { target: { value: "oldest-3" } });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(await screen.findByRole("dialog", { name: "oldest-3 session 詳情" })).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "oldest-3 session 詳情" })).not.toBeInTheDocument(),
    );
    await waitFor(() =>
      expect(screen.getByTestId("project-card-3").querySelector(".handoff-row-main")).toHaveFocus(),
    );
  });

  it("P1-9 switches from Usage/Settings to Overview on global search typing and focuses input on clear", async () => {
    const repository = new FixtureRepository();
    render(<App repository={repository} />);
    await screen.findByText("debrief");

    fireEvent.click(screen.getByRole("button", { name: "用量統計" }));
    expect(await screen.findByRole("heading", { name: "用量總覽", level: 1 })).toBeInTheDocument();

    const search = screen.getByRole("searchbox", { name: "搜尋專案、分支與摘要" });
    fireEvent.change(search, { target: { value: "debrief" } });
    expect(screen.getByRole("heading", { name: "接手總覽", level: 1 })).toBeInTheDocument();
    expect(screen.getByTestId("project-card-1")).toBeInTheDocument();

    const clearButton = screen.getByRole("button", { name: "清除搜尋" });
    fireEvent.click(clearButton);
    expect(search).toHaveValue("");
    expect(search).toHaveFocus();
  });

  it("P1-10 keeps Inspector open with inline retryable error on detail load failure", async () => {
    const repository = new FixtureRepository();
    const originalDetail = repository.loadProjectDetail.bind(repository);
    let fail = true;
    repository.loadProjectDetail = vi.fn(async (id: number) => {
      if (fail) throw new Error("detail boom");
      return originalDetail(id);
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    render(<App repository={repository} />);
    fireEvent.click(await screen.findByRole("button", { name: /debrief, 閒置/ }));
    expect(await screen.findByRole("dialog", { name: "無法顯示 Session 詳情" })).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("無法讀取專案詳情");

    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "再試一次" }));
    expect(await screen.findByRole("dialog", { name: "debrief session 詳情" })).toBeInTheDocument();
  });

  it("P2-2 & P2-3 makes error-toast dismissible and renders brief success notices without shell layout shift", async () => {
    const repository = new FixtureRepository();
    const { container } = render(<App repository={repository} />);
    const row = await screen.findByRole("button", { name: /debrief,/ });

    // Brief one-shot success notice floats without reserving the shell grid row
    fireEvent.keyDown(row, { key: "Enter", metaKey: true });
    expect(await screen.findByText("交接摘要已複製")).toBeInTheDocument();
    expect(container.querySelector(".handoff-shell")).toHaveAttribute("data-action-notice", "false");
    expect(container.querySelector(".action-notice")).toHaveAttribute("data-floating", "true");

    // Failed overview refresh renders dismissible .error-toast
    repository.loadSnapshot = vi.fn(async () => {
      throw new Error("refresh boom");
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    fireEvent.click(screen.getByRole("button", { name: /重新讀取/ }));
    const toast = await screen.findByRole("alert");
    expect(toast).toHaveClass("error-toast");
    fireEvent.click(within(toast).getByRole("button", { name: "關閉通知" }));
    expect(container.querySelector(".error-toast")).toBeNull();
  });

  it("switches appearance mode from Settings, jumps via Summary Strip shortcuts, and reports truthful source health", async () => {
    const blocked = projectWithSummary(1, "blocked-app", { blocked: true, blockedReason: "Pending review" });
    const running = projectFixture({
      id: 2,
      name: "running-app",
      liveStatus: { pid: 99, tool: "codex", tmuxTarget: null, detectedAt: TEST_NOW.toISOString() },
    });
    const repository = new FixtureRepository([blocked, running]);
    repository.loadRuntimeStatus = vi.fn(async () => ({
      daemon: {
        label: "com.tenten.debrief-daemon" as const,
        installed: true,
        running: false,
        pid: null,
        state: "stopped",
        runtimeVersion: "0.1.0",
      },
      config: { exists: true, gatewayConfigured: true, summaryModelConfigured: true },
      applications: {
        visualStudioCode: true,
        warp: true,
        editor: { kind: "visual-studio-code" as const, name: "Visual Studio Code", available: true },
      },
      databaseExists: true,
    }));
    render(<App repository={repository} />);
    await screen.findByText("blocked-app");

    // Clickable Summary Strip shortcuts jump to attention and running workspaces
    fireEvent.click(screen.getByRole("button", { name: "檢視待處理（1）" }));
    expect(screen.getByRole("heading", { name: "待處理", level: 1 })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^接手總覽/ }));
    fireEvent.click(screen.getByRole("button", { name: "檢視執行中（1）" }));
    expect(screen.getByRole("heading", { name: "執行中的 Agent", level: 1 })).toBeInTheDocument();

    // Settings Appearance segmented control updates theme and persists cleanly
    fireEvent.keyDown(window, { key: ",", metaKey: true });
    const darkRadio = await screen.findByRole("radio", { name: "深色" });
    fireEvent.click(darkRadio);
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(window.localStorage.getItem("debrief-theme")).toBe("dark");
    fireEvent.click(screen.getByRole("radio", { name: "跟隨系統" }));
    expect(window.localStorage.getItem("debrief-theme")).toBeNull();

    // Data Sources shows Antigravity CLI localized evidence and truthful attention state when daemon is stopped
    fireEvent.click(screen.getByRole("button", { name: /^資料來源:/ }));
    expect(
      await screen.findByText("原始來源：~/.gemini/antigravity-cli/conversations（背景服務唯讀 SQLite）"),
    ).toBeInTheDocument();
    expect(screen.getByText("2 個來源就緒")).toBeInTheDocument();
  });
});

function sortableProject(
  id: number,
  name: string,
  totalTokens: number | null,
  lastActivityAt: string | null,
  coverage: "complete" | "partial" = "complete",
): Project {
  const base = projectFixture({ id, name, lastActivityAt });
  return {
    ...base,
    latestSession: {
      ...base.latestSession!,
      id: id * 10,
      projectId: id,
      usage: usageFixture({ totalTokens, coverage }),
    },
  };
}

function projectWithSummary(
  id: number,
  name: string,
  summaryOverrides: Partial<Summary> = {},
): Project {
  const base = projectFixture({
    id,
    name,
    path: `/Users/demo/Projects/${name}`,
  });
  const sessionId = id * 10;
  return {
    ...base,
    latestSession: {
      ...base.latestSession!,
      id: sessionId,
      projectId: id,
      summary: {
        ...base.latestSession!.summary!,
        id: id * 100,
        sessionId,
        stateSummary: "Unrelated state",
        openItems: [],
        nextSteps: [],
        decisions: [],
        keyFiles: [],
        blocked: false,
        blockedReason: null,
        ...summaryOverrides,
      },
    },
  };
}

function projectCardOrder(): number[] {
  return Array.from(
    document.querySelectorAll<HTMLElement>(".handoff-project-row"),
  ).map((row) => Number(row.dataset.testid?.replace("project-card-", "")));
}

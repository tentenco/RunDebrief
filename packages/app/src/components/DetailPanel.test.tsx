// @vitest-environment jsdom

import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { projectFixture, usageFixture, turnLogFixture } from "../test/fixtures";
import type {
  ProjectDetail,
  SessionTurnLogState,
} from "../types";
import { DetailPanel } from "./DetailPanel";
import { formatDate } from "../lib/time";

beforeEach(() => {
  vi.mocked(navigator.clipboard.writeText)
    .mockReset()
    .mockResolvedValue(undefined);
});

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

describe("DetailPanel prompt-first retrieval", () => {
  const raw = "  # Exact input\n\n```ts\nconst value = '<example>';\n```\n\t保留空白 🌏  ";
  function fixture() {
    const project = projectFixture();
    const page = turnLogFixture(10, { turns: [
      { ordinal: 1, timestamp: null, promptSource: "system", userPrompt: "hidden context", assistantResponse: null },
      { ordinal: 2, timestamp: "2026-09-16T06:00:00Z", promptSource: "user", userPrompt: "older input", assistantResponse: "assistant-only needle" },
      { ordinal: 3, timestamp: "2026-09-16T07:00:00Z", promptSource: "unconfirmed", userPrompt: raw, assistantResponse: "paired response" },
    ], totalTurns: 8, hasEarlier: true, nextCursor: "cursor", sourceRevision: "revision" });
    return { project, page, props: detailPanelProps({ project, sessions: [project.latestSession!] }, false) };
  }
  it("immediately exposes newest input, timestamp and exact raw copy ahead of secondary context", async () => {
    const { props, page } = fixture();
    const { container } = render(<DetailPanel {...props} turnLogs={new Map([[10, { status: "ready", error: null, page }]])} />);
    const transcript = container.querySelector("details.turn-log")!;
    expect(transcript).toHaveAttribute("open");
    expect(container.querySelector(".inspector-context")).not.toHaveAttribute("open");
    expect(transcript.compareDocumentPosition(container.querySelector(".inspector-context")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const prompts = container.querySelectorAll(".turn-log-list > li");
    expect([...prompts].map(item => item.getAttribute("value"))).toEqual(["3", "2", "1"]);
    expect(prompts[0]!.querySelector("time")).toHaveAttribute("datetime", "2026-09-16T07:00:00Z");
    expect(prompts[0]!.querySelector(".turn-log-prompt")!.textContent).toBe(raw);
    expect(prompts[0]!.querySelector(".turn-log-prompt")).toBeVisible();
    expect(container.querySelector(".turn-log-system-context")).not.toHaveAttribute("open");
    expect(container.querySelector(".turn-response")).not.toHaveAttribute("open");
    fireEvent.click(within(prompts[0] as HTMLElement).getByRole("button", { name: "複製第 3 個 turn 的來源未確認 Prompt" }));
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith(raw));
    expect(props.onLoadTurnLog).not.toHaveBeenCalled();
  });
  it("filters only loaded input, leaves an earlier-page route and clears back to all inputs", () => {
    const { props, page } = fixture();
    const { container } = render(<DetailPanel {...props} turnLogs={new Map([[10, { status: "ready", error: null, page }]])} />);
    fireEvent.click(container.querySelector(".turn-log-filter-disclosure > summary")!);
    const filter = screen.getByRole("searchbox", { name: "篩選已載入的輸入" });
    fireEvent.change(filter, { target: { value: "assistant-only needle" } });
    expect(screen.getByText("已載入的輸入沒有符合結果。清除篩選或載入較早對話。" )).toBeVisible();
    expect(container.querySelectorAll(".turn-log-inputs > li")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "載入較早對話" }));
    expect(props.onLoadTurnLog).toHaveBeenCalledWith(10, { earlier: true });
    fireEvent.change(filter, { target: { value: "保留空白" } });
    expect(container.querySelectorAll(".turn-log-inputs > li")).toHaveLength(1);
    expect(container.querySelector(".turn-log-prompt")!.textContent).toBe(raw);
    fireEvent.click(screen.getByRole("button", { name: "清除輸入篩選" }));
    expect(filter).toHaveValue("");
    expect(filter).toHaveFocus();
    expect(container.querySelectorAll(".turn-log-inputs > li")).toHaveLength(2);
  });
  it("states that system-only pages contain no input without hiding recovery", () => {
    const { props, page } = fixture();
    page.turns = page.turns.slice(0, 1);
    render(<DetailPanel {...props} turnLogs={new Map([[10, { status: "ready", error: null, page }]])} />);
    expect(screen.getByText("已載入範圍沒有使用者輸入；可查看系統內容或載入較早對話。" )).toBeVisible();
    expect(screen.getByRole("button", { name: "載入較早對話" })).toBeVisible();
  });
});

describe("original input projection", () => {
  it("reveals and focuses the first input already loaded without another source read", () => {
    const project = projectFixture();
    const props = detailPanelProps({ project, sessions: [project.latestSession!] }, false);
    const page = turnLogFixture(10, { inputsOnly: true, turns: [
      { ordinal: 1, timestamp: "2026-11-09T01:00:00Z", promptSource: "user", userPrompt: "original first request", assistantResponse: null },
      { ordinal: 2, timestamp: "2026-11-09T02:00:00Z", promptSource: "user", userPrompt: "latest request", assistantResponse: null },
    ], totalTurns: 2 });
    const { container } = render(<DetailPanel {...props} turnLogs={new Map([[10, { status: "ready", page, error: null }]])} />);
    fireEvent.click(screen.getByRole("button", { name: "查看最早輸入" }));
    expect(container.querySelectorAll(".turn-log-inputs > li")).toHaveLength(1);
    expect(container.querySelector('.turn-log-inputs > li[value="1"] .turn-log-meta')).toHaveFocus();
    expect(screen.getByText("original first request")).toBeVisible();
    expect(props.onLoadTurnLog).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "回到最新輸入" }));
    expect(props.onLoadTurnLog).toHaveBeenCalledWith(10, { force: true });
    expect(container.querySelectorAll(".turn-log-inputs > li")).toHaveLength(2);
  });

  it("requests the exact first-input cursor while retaining visible content", () => {
    const project = projectFixture();
    const props = detailPanelProps({ project, sessions: [project.latestSession!] }, false);
    const latest = turnLogFixture(10, { inputsOnly: true, turns: [{ ordinal: 87, timestamp: null, promptSource: "user", userPrompt: "latest still readable", assistantResponse: null }], totalTurns: 87, sourceRevision: "revision", firstCursor: "revision:1", nextCursor: "revision:67" });
    const { container, rerender } = render(<DetailPanel {...props} turnLogs={new Map([[10, { status: "ready", page: latest, error: null }]])} />);
    fireEvent.click(screen.getByRole("button", { name: "查看最早輸入" }));
    expect(props.onLoadTurnLog).toHaveBeenCalledWith(10, { first: true });
    expect(screen.getByText("latest still readable")).toBeVisible();
    const first = { ...latest, firstCursor: null, nextCursor: null, hasEarlier: false, hasNewer: true, turns: [{ ...latest.turns[0]!, ordinal: 1, userPrompt: "first recovered request" }] };
    rerender(<DetailPanel {...props} turnLogs={new Map([[10, { status: "ready", page: first, error: null }]])} />);
    expect(container.querySelector('.turn-log-inputs > li[value="1"] .turn-log-meta')).toHaveFocus();
    expect(screen.getByText("first recovered request")).toBeVisible();
  });

  it("expands and focuses an older parent day even when history fits on one page", () => {
    const project = projectFixture();
    const sessions = [
      { ...project.latestSession!, id: 100, endedAt: new Date(2026, 10, 9, 12).toISOString() },
      { ...project.latestSession!, id: 99, endedAt: new Date(2026, 10, 8, 12).toISOString() },
    ];
    const props = detailPanelProps({ project, sessions }, false);
    const page = turnLogFixture(100, { inputsOnly: true, turns: [], totalTurns: 0, parentSessionId: 99 });
    const { container } = render(<DetailPanel {...props} turnLogs={new Map([[100, { status: "ready", page, error: null }]])} />);
    const parent = container.querySelector('[data-session-id="99"] .session-entry');
    expect(parent).not.toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "查看主對話輸入" }));
    expect(parent?.isConnected).toBe(false);
    const opened = container.querySelector('[data-session-id="99"] .session-entry');
    expect(opened).toBeVisible();
    expect(opened).toHaveFocus();
    expect(props.onLoadTurnLog).toHaveBeenCalledWith(99);
  });

  it("opens the original parent session when a child has no user input", () => {
    const project = projectFixture();
    const sessions = Array.from({ length: 25 }, (_, index) => ({ ...project.latestSession!, id: 100 - index }));
    const props = detailPanelProps({ project, sessions }, false);
    const page = turnLogFixture(100, { inputsOnly: true, turns: [], totalTurns: 0, parentSessionId: 76 });
    const { container } = render(<DetailPanel {...props} turnLogs={new Map([[100, { status: "ready", page, error: null }]])} />);
    fireEvent.click(screen.getByRole("button", { name: "查看主對話輸入" }));
    expect(container.querySelector("[data-session-id]")).toHaveAttribute("data-session-id", "76");
    expect(props.onLoadTurnLog).toHaveBeenCalledWith(76);
    expect(screen.queryByRole("button", { name: "查看 Agent 回覆" })).not.toBeInTheDocument();
  });

  it("shows original timestamps and copies only loaded prompts with their times", async () => {
    const project = projectFixture();
    const prompt = "  # Original input\n\n```ts\nconst value = 1;\n```\t🌏  ";
    const timestamp = "2026-11-09T01:23:45.678Z";
    const page = turnLogFixture(10, { inputsOnly: true, turns: [
      { ordinal: 1, timestamp, promptSource: "user", userPrompt: prompt, assistantResponse: "OUTPUT_MUST_STAY_OUT" },
      { ordinal: 2, timestamp: "2026-11-09T02:00:00Z", promptSource: "unconfirmed", userPrompt: prompt, assistantResponse: null },
    ], totalTurns: 25, hasEarlier: true, sourceRevision: "inputs", nextCursor: "inputs:0" });
    const props = detailPanelProps({ project, sessions: [project.latestSession!] }, false);
    const { container } = render(<DetailPanel {...props} turnLogs={new Map([[10, { status: "ready", page, error: null }]])} />);
    expect(container.querySelectorAll(".turn-log-inputs > li")).toHaveLength(2);
    expect(container.querySelector(".turn-response")).toBeNull();
    expect(container.querySelector(`time[datetime="${timestamp}"]`)).toBeInTheDocument();
    expect(screen.queryByText("OUTPUT_MUST_STAY_OUT")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "複製已載入的原始輸入與時間，共 2 / 25 則" }));
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledOnce());
    const copied = vi.mocked(navigator.clipboard.writeText).mock.calls[0]![0];
    expect(copied).toContain(timestamp);
    expect(copied).toContain("2026-11-09T02:00:00Z");
    expect(copied.split(prompt)).toHaveLength(3);
    expect(copied).not.toContain("OUTPUT_MUST_STAY_OUT");
    expect(copied).not.toContain("Agent 回覆");
    expect(screen.getByRole("button", { name: "載入較早對話" })).toBeVisible();
  });
});

describe("DetailPanel conversation refresh", () => {
  it("keeps readable content, disclosure state, scroll and the refresh control through retry", () => {
    const project = projectFixture();
    const props = detailPanelProps({ project, sessions: [project.latestSession!] }, false);
    const onLoadTurnLog = vi.fn();
    const page = turnLogFixture(10);
    const state: SessionTurnLogState = { status: "ready", page, error: null };
    const { container, rerender } = render(<DetailPanel {...props} onLoadTurnLog={onLoadTurnLog} turnLogs={new Map([[10, state]])} />);
    const disclosure = container.querySelector<HTMLDetailsElement>("details.turn-log")!;
    disclosure.open = true;
    const response = container.querySelector<HTMLDetailsElement>("details.turn-response")!;
    response.open = true;
    const scroller = container.querySelector<HTMLElement>(".detail-content") ?? container.querySelector<HTMLElement>(".handoff-inspector")!;
    scroller.scrollTop = 240;
    const refresh = screen.getByRole("button", { name: "重新載入對話" });
    refresh.focus();
    fireEvent.click(refresh);
    expect(onLoadTurnLog).toHaveBeenCalledWith(10, { force: true });
    rerender(<DetailPanel {...props} onLoadTurnLog={onLoadTurnLog} turnLogs={new Map([[10, { ...state, refreshing: true }]])} />);
    expect(refresh).toHaveFocus();
    expect(refresh).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(refresh);
    expect(onLoadTurnLog).toHaveBeenCalledOnce();
    expect(container.querySelector("details.turn-log")).toBe(disclosure);
    expect(disclosure.open).toBe(true);
    expect(response.open).toBe(true);
    expect(scroller.scrollTop).toBe(240);
    expect(screen.getByText("請完成原始對話 fixture。")).toBeVisible();
    rerender(<DetailPanel {...props} onLoadTurnLog={onLoadTurnLog} turnLogs={new Map([[10, { ...state, error: "無法重新載入對話。已保留上次讀取的內容，請再試一次。" }]])} />);
    expect(screen.getByRole("alert")).toHaveTextContent("已保留上次讀取的內容");
    expect(refresh).toHaveFocus();
    expect(refresh).toHaveAttribute("aria-disabled", "false");
    expect(disclosure.open).toBe(true);
    expect(response.open).toBe(true);
    expect(scroller.scrollTop).toBe(240);
    fireEvent.click(refresh);
    expect(onLoadTurnLog).toHaveBeenCalledTimes(2);
  });

  it("offers refresh on an empty loaded conversation and preserves the control when content arrives", () => {
    const project = projectFixture();
    const props = detailPanelProps({ project, sessions: [project.latestSession!] }, false);
    const onLoadTurnLog = vi.fn();
    const { rerender } = render(<DetailPanel {...props} onLoadTurnLog={onLoadTurnLog} turnLogs={new Map([[10, { status: "ready", error: null, page: turnLogFixture(10, { turns: [], totalTurns: 0 }) }]])} />);
    const refresh = screen.getByRole("button", { name: "重新載入對話" });
    refresh.focus();
    fireEvent.click(refresh);
    expect(onLoadTurnLog).toHaveBeenCalledWith(10, { force: true });
    rerender(<DetailPanel {...props} onLoadTurnLog={onLoadTurnLog} turnLogs={new Map([[10, { status: "ready", error: null, page: turnLogFixture(10) }]])} />);
    expect(screen.getByRole("button", { name: "重新載入對話" })).toBe(refresh);
    expect(refresh).toHaveFocus();
  });
});

describe("DetailPanel earlier-page controls", () => {
  it("keeps an explicit earlier control mounted while busy and offers latest recovery for stale evidence", () => {
    const project = projectFixture();
    const props = detailPanelProps({ project, sessions: [project.latestSession!] }, false);
    const onLoadTurnLog = vi.fn();
    const page = turnLogFixture(10, { sourceRevision: "revision", nextCursor: "revision:3", hasEarlier: true });
    const state: SessionTurnLogState = { status: "ready", page, error: null };
    const { container, rerender } = render(<DetailPanel {...props} onLoadTurnLog={onLoadTurnLog} turnLogs={new Map([[10, state]])} />);
    container.querySelector<HTMLDetailsElement>("details.turn-log")!.open = true;
    const button = screen.getByRole("button", { name: "載入較早對話" });
    button.focus(); fireEvent.click(button);
    expect(onLoadTurnLog).toHaveBeenCalledWith(10, { earlier: true });
    rerender(<DetailPanel {...props} onLoadTurnLog={onLoadTurnLog} turnLogs={new Map([[10, { ...state, earlierLoading: true }]])} />);
    expect(button).toHaveFocus();
    expect(button).toHaveAttribute("aria-busy", "true");
    fireEvent.click(button); expect(onLoadTurnLog).toHaveBeenCalledOnce();
    rerender(<DetailPanel {...props} onLoadTurnLog={onLoadTurnLog} turnLogs={new Map([[10, { ...state, stale: true, earlierError: "來源已變更；目前內容保留。" }]])} />);
    expect(screen.queryByRole("button", { name: "載入較早對話" })).not.toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("目前內容保留");
    expect(screen.getByText("請完成原始對話 fixture。")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "回到最新對話" }));
    expect(onLoadTurnLog).toHaveBeenLastCalledWith(10, { force: true });
  });
  it("does not attribute copied success to a different loaded range or replace the focused copy button", async () => {
    const project = projectFixture();
    const props = detailPanelProps({ project, sessions: [project.latestSession!] }, false);
    const page = turnLogFixture(10);
    const state: SessionTurnLogState = { status: "ready", page, error: null };
    const { container, rerender } = render(<DetailPanel {...props} turnLogs={new Map([[10, state]])} />);
    container.querySelector<HTMLDetailsElement>("details.turn-log")!.open = true;
    const button = container.querySelector<HTMLButtonElement>(".turn-log-toolbar button")!;
    button.focus(); fireEvent.click(button);
    await waitFor(() => expect(button).toHaveAttribute("data-copy-state", "copied"));
    const next = { ...page, turns: [{ ...page.turns[0]!, userPrompt: "Different loaded range" }] };
    rerender(<DetailPanel {...props} turnLogs={new Map([[10, { ...state, page: next }]])} />);
    expect(container.querySelector(".turn-log-toolbar button")).toBe(button);
    expect(button).toHaveFocus();
    expect(button).toHaveAttribute("data-copy-state", "idle");
  });
  it("names historical window copy by its exact range without claiming it is latest", () => {
    const project = projectFixture();
    const page = turnLogFixture(10, { sourceRevision: "revision", nextCursor: null, hasEarlier: false, hasNewer: true, totalTurns: 87 });
    const { container } = renderDetail({ project, sessions: [project.latestSession!] }, { status: "ready", page, error: null });
    container.querySelector<HTMLDetailsElement>("details.turn-log")!.open = true;
    const copy = container.querySelector<HTMLButtonElement>(".turn-log-toolbar button")!;
    expect(copy).toHaveTextContent("複製已載入對話");
    expect(copy).toHaveAccessibleName(`複製第 ${page.turns[0]!.ordinal}–${page.turns.at(-1)!.ordinal} 個 turn，共 87 個`);
    expect(copy).not.toHaveAccessibleName(/最新|不含更早/);
  });
  it("does not call a partial retained range a full conversation after an empty terminal page", () => {
    const project = projectFixture();
    const page = turnLogFixture(10, { sourceRevision: "revision", nextCursor: null, hasEarlier: false, totalTurns: 87 });
    const { container } = renderDetail({ project, sessions: [project.latestSession!] }, { status: "ready", page, error: null, earlierAdded: 0 });
    container.querySelector<HTMLDetailsElement>("details.turn-log")!.open = true;
    const copy = container.querySelector<HTMLButtonElement>(".turn-log-toolbar button")!;
    expect(copy).not.toHaveAccessibleName(/完整對話/);
    expect(copy).toHaveAccessibleName(/87/);
  });
  it("explains unavailable metadata continuation without claiming earlier content is loaded", () => {
    const project = projectFixture();
    const page = turnLogFixture(10, { sourceRevision: "revision", nextCursor: null, hasEarlier: true, continuationUnavailable: true });
    const { container } = renderDetail({ project, sessions: [project.latestSession!] }, { status: "ready", page, error: null });
    container.querySelector<HTMLDetailsElement>("details.turn-log")!.open = true;
    expect(screen.getByText("這份紀錄超過分頁索引上限，目前仍可閱讀最新對話。")).toBeVisible();
    expect(screen.queryByRole("button", { name: "載入較早對話" })).not.toBeInTheDocument();
    expect(screen.getByText("請完成原始對話 fixture。")).toBeVisible();
  });
});

describe("DetailPanel exact session recap", () => {
  it("passes the exact historical session to its copy-only action", async () => {
    const project = projectFixture();
    const olderSession = {
      ...project.latestSession!,
      id: 9,
      endedAt: "2026-07-28T12:00:00.000Z",
      gitBranch: "fix/exact-session",
      summary: {
        ...project.latestSession!.summary!,
        id: 19,
        sessionId: 9,
        stateSummary: "Exact historical session",
      },
    };
    const onCopySessionRecap = vi.fn(async () => true);
    render(
      <DetailPanel
        {...detailPanelProps(
          { project, sessions: [project.latestSession!, olderSession] },
          false,
        )}
        onCopySessionRecap={onCopySessionRecap}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: `${formatDate(olderSession.endedAt)} 1 個 session` }));
    const actions = screen.getAllByRole("button", {
      name: /複製此 session 的交接摘要：/,
    });
    fireEvent.click(actions[1]!);

    await waitFor(() =>
      expect(onCopySessionRecap).toHaveBeenCalledWith(project, olderSession),
    );
    expect(onCopySessionRecap).toHaveBeenCalledOnce();
  });

  it("keeps one focused control mounted through copying and copied, and blocks duplicate activation", async () => {
    const project = projectFixture();
    const pending = deferred<boolean>();
    const onCopySessionRecap = vi.fn(() => pending.promise);
    render(
      <DetailPanel
        {...detailPanelProps(
          { project, sessions: [project.latestSession!] },
          false,
        )}
        onCopySessionRecap={onCopySessionRecap}
      />,
    );

    const copy = screen.getByRole("button", {
      name: /複製此 session 的交接摘要：/,
    });
    copy.focus();
    fireEvent.click(copy);
    fireEvent.click(copy);

    expect(onCopySessionRecap).toHaveBeenCalledOnce();
    expect(copy).toBeDisabled();
    expect(copy).toHaveAttribute("aria-busy", "true");
    expect(copy).toHaveTextContent("正在複製 session 交接摘要…");
    expect(copy).toHaveFocus();

    pending.resolve(true);
    const copied = await screen.findByRole("button", {
      name: /已複製此 session 的交接摘要：/,
    });
    expect(copied).toBe(copy);
    expect(copied).not.toBeDisabled();
    expect(copied).toHaveFocus();

    await act(async () => {
      fireEvent.click(copied);
      await pending.promise;
    });
    expect(onCopySessionRecap).toHaveBeenCalledTimes(2);
  });

  it("shows safe retry guidance after failure and allows a later explicit copy", async () => {
    const project = projectFixture();
    const onCopySessionRecap = vi
      .fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    render(
      <DetailPanel
        {...detailPanelProps(
          { project, sessions: [project.latestSession!] },
          false,
        )}
        onCopySessionRecap={onCopySessionRecap}
      />,
    );

    const copy = screen.getByRole("button", {
      name: /複製此 session 的交接摘要：/,
    });
    copy.focus();
    fireEvent.click(copy);

    const retry = await screen.findByRole("button", {
      name: /重新複製此 session 的交接摘要：/,
    });
    expect(retry).toHaveTextContent("複製失敗，再試一次");
    expect(retry).toHaveFocus();

    fireEvent.click(retry);
    expect(
      await screen.findByRole("button", {
        name: /已複製此 session 的交接摘要：/,
      }),
    ).toBeInTheDocument();
    expect(onCopySessionRecap).toHaveBeenCalledTimes(2);
  });

  it("ignores a late completion after the Inspector changes projects", async () => {
    const firstProject = projectFixture();
    const secondProject = projectFixture({
      id: 2,
      path: "/Users/demo/Projects/hermes",
      name: "hermes",
      latestSession: {
        ...firstProject.latestSession!,
        projectId: 2,
      },
    });
    const pending = deferred<boolean>();
    const onCopySessionRecap = vi.fn(() => pending.promise);
    const { rerender } = render(
      <DetailPanel
        {...detailPanelProps(
          { project: firstProject, sessions: [firstProject.latestSession!] },
          false,
        )}
        onCopySessionRecap={onCopySessionRecap}
      />,
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: /複製此 session 的交接摘要：/,
      }),
    );

    rerender(
      <DetailPanel
        {...detailPanelProps(
          {
            project: secondProject,
            sessions: [secondProject.latestSession!],
          },
          false,
        )}
        onCopySessionRecap={onCopySessionRecap}
      />,
    );
    const secondCopy = screen.getByRole("button", {
      name: /複製此 session 的交接摘要：/,
    });
    expect(secondCopy).toHaveTextContent("複製 session 交接摘要");

    pending.resolve(true);
    await act(async () => pending.promise);
    expect(secondCopy).toHaveTextContent("複製 session 交接摘要");
    expect(
      screen.queryByRole("button", {
        name: /已複製此 session 的交接摘要：/,
      }),
    ).not.toBeInTheDocument();
  });

  it("keeps the empty timeline free of session recap actions", () => {
    const project = projectFixture({ latestSession: null });
    render(
      <DetailPanel
        {...detailPanelProps({ project, sessions: [] }, false)}
        onCopySessionRecap={vi.fn(async () => true)}
      />,
    );

    expect(screen.getByText("尚無 session 紀錄。")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", {
        name: /複製此 session 的交接摘要：/,
      }),
    ).not.toBeInTheDocument();
  });
});

function controlAnimationFrames() {
  const originalDescriptor = Object.getOwnPropertyDescriptor(
    window,
    "requestAnimationFrame",
  );
  const callbacks: FrameRequestCallback[] = [];
  Object.defineProperty(window, "requestAnimationFrame", {
    configurable: true,
    writable: true,
    value: vi.fn((callback: FrameRequestCallback) => {
      callbacks.push(callback);
      return callbacks.length;
    }),
  });

  return {
    flush() {
      act(() => {
        callbacks.splice(0).forEach((callback) => callback(0));
      });
    },
    restore() {
      if (originalDescriptor) {
        Object.defineProperty(
          window,
          "requestAnimationFrame",
          originalDescriptor,
        );
      } else {
        Reflect.deleteProperty(window, "requestAnimationFrame");
      }
    },
  };
}

function renderDetail(
  detail: ProjectDetail,
  turnLogState?: SessionTurnLogState,
  onLoadTurnLog = vi.fn(),
  onOpenExternalLink = vi.fn(),
) {
  const sessionId = detail.sessions[0]?.id;
  return render(
    <DetailPanel
      detail={detail}
      loading={false}
      busySummaryId={null}
      turnLogs={
        sessionId !== undefined && turnLogState
          ? new Map([[sessionId, turnLogState]])
          : new Map()
      }
      onClose={vi.fn()}
      onCopyRecap={vi.fn()}
      onCopySessionRecap={vi.fn(async () => true)}
      onOpenTerminal={vi.fn()}
      onAcknowledge={vi.fn<(summaryId: number) => Promise<boolean>>(
        async () => true,
      )}
      onLoadTurnLog={onLoadTurnLog}
      onOpenExternalLink={onOpenExternalLink}
    />,
  );
}

describe("DetailPanel previous available handoff", () => {
  function history() {
    const base = projectFixture();
    const older = { ...base.latestSession!, id: 9, tool: "claude-code" as const, gitBranch: "previous/work", endedAt: "2026-07-28T10:00:00.000Z", summary: { ...base.latestSession!.summary!, id: 19, sessionId: 9, stateSummary: "Previous completed work", nextSteps: ["Previous next step"], blocked: true, blockedReason: "Prior-only blocker" } };
    const latest = { ...base.latestSession!, summary: null };
    const project = { ...base, latestSession: latest, summaryState: "awaiting-summary" as const };
    return { project, sessions: [latest, older], older };
  }
  it("keeps a pending latest session while exposing a clearly previous dated handoff and exact copy", async () => {
    const fixture = history();
    const copy = vi.fn(async () => true);
    const { container } = render(<DetailPanel {...detailPanelProps(fixture, false)} onCopySessionRecap={copy} />);
    const previous = container.querySelector<HTMLElement>(".previous-handoff");
    expect(previous).not.toBeNull();
    expect(previous).toHaveTextContent("上一份可用交接摘要");
    expect(previous).toHaveTextContent("Previous completed work");
    expect(previous).toHaveTextContent("Previous next step");
    expect(previous).toHaveTextContent("previous/work");
    expect(previous).toHaveTextContent("Claude");
    expect(previous!.querySelector("time")).toHaveAttribute("datetime", fixture.older.endedAt);
    expect(container.querySelector(".inspector-summary")).not.toHaveTextContent("Previous completed work");
    expect(container.querySelector(".inspector-blocker")).toBeNull();
    expect(container.querySelector(".inspector-live-strip")).toHaveTextContent("Codex");
    expect(container.querySelector(".inspector-actions")).not.toContainElement(screen.queryByRole("button", { name: "標記已處理" }));
    fireEvent.click(within(previous!).getByRole("button", { name: /複製此 session/ }));
    await waitFor(() => expect(copy).toHaveBeenCalledWith(fixture.project, fixture.older));
  });
  it("replaces previous context atomically when the latest summary arrives and clears it on project switch", () => {
    const fixture = history();
    const { container, rerender } = render(<DetailPanel {...detailPanelProps(fixture, false)} />);
    const latest = { ...fixture.sessions[0]!, summary: { ...fixture.older.summary, id: 20, sessionId: 10, stateSummary: "New current handoff", nextSteps: ["Current next step"], blocked: false, blockedReason: null } };
    const ready = { project: { ...fixture.project, latestSession: latest, summaryState: "ready" as const }, sessions: [latest, fixture.older] };
    rerender(<DetailPanel {...detailPanelProps(ready, false)} />);
    expect(container.querySelector(".previous-handoff")).toBeNull();
    expect(container.querySelector(".inspector-summary")).toHaveTextContent("New current handoff");
    expect(container.querySelector(".inspector-next-step")).toHaveTextContent("Current next step");
    expect(container.querySelector(".inspector-actions button")).not.toHaveAttribute("aria-describedby");
    const other = projectFixture({ id: 2, name: "other project", summaryState: "awaiting-summary", latestSession: { ...fixture.sessions[0]!, id: 22, projectId: 2 } });
    rerender(<DetailPanel {...detailPanelProps({ project: other, sessions: [other.latestSession!] }, false)} />);
    expect(container).not.toHaveTextContent("Previous completed work");
    expect(container.querySelector(".previous-handoff")).toBeNull();
  });
  it("keeps all-pending history simple and renders previous rules fallback through the existing summary renderer", () => {
    const fixture = history();
    const { container, rerender } = render(<DetailPanel {...detailPanelProps({ ...fixture, sessions: fixture.sessions.map(session => ({ ...session, summary: null })) }, false)} />);
    expect(container.querySelector(".previous-handoff")).toBeNull();
    const older = { ...fixture.older, summary: { ...fixture.older.summary, model: "rules-fallback", stateSummary: "user: Previous wrapper noise\nassistant: Previous fallback remains readable\n<oai-mem-citation>fixture citation</oai-mem-citation>" } };
    rerender(<DetailPanel {...detailPanelProps({ ...fixture, sessions: [fixture.sessions[0]!, older] }, false)} />);
    expect(container.querySelector(".previous-handoff .summary-markdown")).toHaveTextContent("Previous fallback remains readable");
    expect(container.querySelector(".previous-handoff .summary-markdown")).not.toHaveTextContent("Previous wrapper noise");
    expect(container.querySelector(".previous-handoff .summary-markdown")).not.toHaveTextContent("fixture citation");
    expect(container.querySelector(".inspector-blocker")).toBeNull();
    expect(container.querySelector(".previous-handoff-evidence")).not.toHaveAttribute("open");
  });

});

describe("DetailPanel summary states", () => {
  it("focuses close once when the Inspector opens", () => {
    const project = projectFixture();
    const detail = {
      project,
      sessions: [project.latestSession!],
    };
    const { rerender } = render(
      <DetailPanel {...detailPanelProps(null, false)} />,
    );

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    rerender(
      <DetailPanel {...detailPanelProps(detail, false)} />,
    );

    expect(
      screen.getByRole("button", { name: "關閉詳情" }),
    ).toHaveFocus();
  });

  it("keeps Copy focused when a cloned detail for the same project arrives", () => {
    const project = projectFixture();
    const detail = {
      project,
      sessions: [project.latestSession!],
    };
    const { rerender } = render(
      <DetailPanel {...detailPanelProps(detail, false)} />,
    );
    const close = screen.getByRole("button", { name: "關閉詳情" });
    const copy = screen.getByRole("button", { name: /複製交接摘要/ });
    copy.focus();
    const closeFocus = vi.spyOn(close, "focus");

    rerender(
      <DetailPanel
        {...detailPanelProps(structuredClone(detail), false)}
      />,
    );

    expect(copy).toHaveFocus();
    expect(closeFocus).not.toHaveBeenCalled();
  });

  it("focuses close once when the Inspector switches projects", () => {
    const firstProject = projectFixture();
    const firstDetail = {
      project: firstProject,
      sessions: [firstProject.latestSession!],
    };
    const secondProject = projectFixture({
      id: 2,
      name: "hermes",
      path: "/Users/demo/Projects/hermes",
    });
    const secondDetail = {
      project: secondProject,
      sessions: [secondProject.latestSession!],
    };
    const { rerender } = render(
      <DetailPanel {...detailPanelProps(firstDetail, false)} />,
    );
    const close = screen.getByRole("button", { name: "關閉詳情" });
    screen.getByRole("button", { name: /複製交接摘要/ }).focus();
    const closeFocus = vi.spyOn(close, "focus");

    rerender(
      <DetailPanel {...detailPanelProps(secondDetail, false)} />,
    );

    expect(close).toHaveFocus();
    expect(closeFocus).toHaveBeenCalledOnce();

    rerender(
      <DetailPanel
        {...detailPanelProps(structuredClone(secondDetail), false)}
      />,
    );
    expect(closeFocus).toHaveBeenCalledOnce();
  });

  it("moves to the nearest Inspector control when refresh removes focus", () => {
    const project = projectFixture();
    const detail = {
      project,
      sessions: [project.latestSession!],
    };
    const { rerender } = render(
      <DetailPanel {...detailPanelProps(detail, false)} />,
    );
    screen.getByRole("button", { name: "標記已處理" }).focus();

    const acknowledgedSession = {
      ...project.latestSession!,
      summary: {
        ...project.latestSession!.summary!,
        acknowledged: true,
      },
    };
    rerender(
      <DetailPanel
        {...detailPanelProps(
          {
            project: {
              ...project,
              latestSession: acknowledgedSession,
            },
            sessions: [acknowledgedSession],
          },
          false,
        )}
      />,
    );

    expect(
      screen.getByRole("button", { name: "在 Terminal 開啟專案" }),
    ).toHaveFocus();
    expect(document.body).not.toHaveFocus();
  });

  it("marks every control for the busy latest summary and no unrelated summary", () => {
    const project = projectFixture();
    const detail = {
      project,
      sessions: [project.latestSession!],
    };
    const summaryId = project.latestSession!.summary!.id;
    const props = detailPanelProps(detail, false);
    const { rerender } = render(
      <DetailPanel {...props} busySummaryId={summaryId} />,
    );

    const busyControls = screen.getAllByRole("button", {
      name: /^(已處理|標記已處理)$/,
    });
    expect(busyControls).toHaveLength(2);
    busyControls.forEach((control) => {
      expect(control).toBeDisabled();
      expect(control).toHaveAttribute("aria-busy", "true");
    });

    rerender(
      <DetailPanel {...props} busySummaryId={summaryId + 1} />,
    );

    screen
      .getAllByRole("button", { name: /^(已處理|標記已處理)$/ })
      .forEach((control) => {
        expect(control).toBeEnabled();
        expect(control).not.toHaveAttribute("aria-busy");
      });
  });

  it("returns focus to a deferred acknowledge source that remains mounted", async () => {
    const animationFrames = controlAnimationFrames();
    try {
      const project = projectFixture();
      const detail = {
        project,
        sessions: [project.latestSession!],
      };
      const summaryId = project.latestSession!.summary!.id;
      const pending = deferred<boolean>();
      const onAcknowledge = vi.fn(() => pending.promise);
      const props = {
        ...detailPanelProps(detail, false),
        onAcknowledge,
      };
      const { rerender } = render(<DetailPanel {...props} />);
      const source = screen.getAllByRole("button", {
        name: /^(已處理|標記已處理)$/,
      })[0]!;

      source.focus();
      fireEvent.click(source);
      expect(onAcknowledge).toHaveBeenCalledOnce();
      expect(onAcknowledge).toHaveBeenCalledWith(summaryId);

      rerender(
        <DetailPanel {...props} busySummaryId={summaryId} />,
      );
      expect(source).toBeDisabled();

      await act(async () => {
        pending.resolve(false);
        await pending.promise;
      });
      rerender(<DetailPanel {...props} busySummaryId={null} />);
      screen.getByRole("button", { name: "關閉詳情" }).focus();

      animationFrames.flush();

      expect(source).toHaveFocus();
    } finally {
      animationFrames.restore();
    }
  });

  it("moves focus inside the Inspector when success removes the acknowledge source", async () => {
    const animationFrames = controlAnimationFrames();
    const outside = document.createElement("button");
    outside.textContent = "Outside Inspector";
    document.body.appendChild(outside);
    try {
      const project = projectFixture();
      const detail = {
        project,
        sessions: [project.latestSession!],
      };
      const summaryId = project.latestSession!.summary!.id;
      const pending = deferred<boolean>();
      const onAcknowledge = vi.fn(() => pending.promise);
      const props = {
        ...detailPanelProps(detail, false),
        onAcknowledge,
      };
      const { rerender } = render(<DetailPanel {...props} />);
      const source = screen
        .getAllByRole("button", {
          name: /^(已處理|標記已處理)$/,
        })
        .at(-1)!;

      source.focus();
      fireEvent.click(source);
      rerender(
        <DetailPanel {...props} busySummaryId={summaryId} />,
      );

      await act(async () => {
        pending.resolve(true);
        await pending.promise;
      });

      const acknowledgedSession = {
        ...project.latestSession!,
        summary: {
          ...project.latestSession!.summary!,
          acknowledged: true,
        },
      };
      rerender(
        <DetailPanel
          {...props}
          detail={{
            project: {
              ...project,
              latestSession: acknowledgedSession,
            },
            sessions: [acknowledgedSession],
          }}
          busySummaryId={null}
        />,
      );
      expect(source).not.toBeInTheDocument();
      outside.focus();

      animationFrames.flush();

      const dialog = screen.getByRole("dialog");
      expect(
        screen.getByRole("button", { name: "在 Terminal 開啟專案" }),
      ).toHaveFocus();
      expect(dialog).toContainElement(document.activeElement as HTMLElement);
      expect(document.body).not.toHaveFocus();
      expect(outside).not.toHaveFocus();
    } finally {
      outside.remove();
      animationFrames.restore();
    }
  });

  it("does not trigger a duplicate acknowledge from a disabled busy control", () => {
    const project = projectFixture();
    const detail = {
      project,
      sessions: [project.latestSession!],
    };
    const summaryId = project.latestSession!.summary!.id;
    const pending = deferred<boolean>();
    const onAcknowledge = vi.fn(() => pending.promise);
    const props = {
      ...detailPanelProps(detail, false),
      onAcknowledge,
    };
    const { rerender } = render(<DetailPanel {...props} />);
    const source = screen.getAllByRole("button", {
      name: /^(已處理|標記已處理)$/,
    })[0]!;

    fireEvent.click(source);
    expect(onAcknowledge).toHaveBeenCalledOnce();

    rerender(
      <DetailPanel {...props} busySummaryId={summaryId} />,
    );
    screen
      .getAllByRole("button", { name: /^(已處理|標記已處理)$/ })
      .forEach((control) => {
        expect(control).toBeDisabled();
        fireEvent.click(control);
      });

    expect(onAcknowledge).toHaveBeenCalledOnce();
  });

  it("renders a static awaiting-summary message instead of a shimmer", () => {
    const project = projectFixture({
      summaryState: "awaiting-summary",
    });
    const session = {
      ...project.latestSession!,
      summary: null,
    };
    const { container } = renderDetail({
      project: {
        ...project,
        latestSession: session,
      },
      sessions: [session],
    });

    expect(
      screen.getByText("索引已讀取；等待背景服務完成完整摘要。"),
    ).toBeInTheDocument();
    expect(container.querySelector(".session-loading")).not.toBeInTheDocument();
  });

  it("labels rules-fallback summaries as degraded while keeping them readable", () => {
    const project = projectFixture({
      summaryState: "degraded",
    });
    const session = {
      ...project.latestSession!,
      summary: {
        ...project.latestSession!.summary!,
        model: "rules-fallback",
        stateSummary: "保留可讀的規則式摘要。",
      },
    };
    renderDetail({
      project: {
        ...project,
        latestSession: session,
      },
      sessions: [session],
    });

    expect(
      screen.getByText("規則式摘要 · Gateway 未設定或暫時不可用"),
    ).toBeInTheDocument();
    const progress = screen.getByText("目前進度").closest("section");
    expect(progress).not.toBeNull();
    expect(
      within(progress!).getByText("保留可讀的規則式摘要。"),
    ).toBeInTheDocument();
  });

  it("opens the ready turn log by default and keeps its nested response optional", () => {
    const project = projectFixture();
    const detail = {
      project,
      sessions: [project.latestSession!],
    };
    renderDetail(detail, {
      status: "ready",
      error: null,
      page: {
        sessionId: project.latestSession!.id,
        turns: [
          {
            ordinal: 4,
            timestamp: "2026-07-29T10:00:00.000Z",
            promptSource: "user",
            userPrompt: "第一行 prompt\n第二行仍須完整顯示。",
            assistantResponse: "完整的 Agent 回覆\n也保留換行。",
          },
        ],
        totalTurns: 4,
        hasEarlier: true,
        skippedLines: 1,
        limit: 20,
      },
    });

    expect(screen.getByText("顯示最新 1 / 4 個 turns")).toBeInTheDocument();
    const outerSummary = screen.getByText("輸入紀錄").closest("summary");
    const outerDisclosure = outerSummary?.closest("details");
    expect(outerSummary).not.toBeNull();
    expect(outerDisclosure).toHaveAttribute("open");
    expect(
      screen.getByRole("button", {
        name: "複製已載入的最新 1 / 4 個 turns，不包含較早 turns",
      }),
    ).toHaveTextContent("複製已載入的最新 turns");
    expect(
      screen.queryByRole("button", { name: /複製完整對話/ }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText(/第一行 prompt/).textContent,
    ).toBe("第一行 prompt\n第二行仍須完整顯示。");
    const userPromptCard = outerDisclosure?.querySelector(
      '.turn-log-prompt-card[data-prompt-source="user"]',
    );
    expect(userPromptCard).not.toBeNull();
    expect(userPromptCard).toHaveTextContent("你的輸入");
    expect(screen.getByText(/已略過 1 行/)).toBeInTheDocument();

    const responseSummary = screen.getByText("查看 Agent 回覆");
    const responseDisclosure = responseSummary.closest("details");
    expect(responseDisclosure).not.toHaveAttribute("open");
    fireEvent.click(responseSummary);
    expect(responseDisclosure).toHaveAttribute("open");
    expect(
      screen.getByText(/完整的 Agent 回覆/).textContent,
    ).toBe("完整的 Agent 回覆\n也保留換行。");

    fireEvent.click(outerSummary!);
    expect(outerDisclosure).not.toHaveAttribute("open");
  });

  it("keeps system-injected context collapsed until explicitly opened", () => {
    const project = projectFixture();
    const { container } = renderDetail(
      { project, sessions: [project.latestSession!] },
      {
        status: "ready",
        error: null,
        page: {
          sessionId: project.latestSession!.id,
          turns: [
            {
              ordinal: 1,
              timestamp: null,
              promptSource: "system",
              userPrompt: "<environment_context>system</environment_context>",
              assistantResponse: null,
            },
          ],
          totalTurns: 1,
          hasEarlier: false,
          skippedLines: 0,
          limit: 20,
        },
      },
    );

    const systemLabel = container.querySelector(".turn-log-system-prompt .turn-log-meta")!;
    const systemDisclosure = systemLabel.closest("details");
    expect(systemDisclosure).not.toBeNull();
    expect(systemDisclosure).not.toHaveAttribute("open");
    expect(container.querySelector(".turn-log-prompt-card")).toHaveAttribute(
      "data-prompt-source",
      "system",
    );

    fireEvent.click(container.querySelector(".turn-log-system-context > summary")!);
    fireEvent.click(systemLabel.closest("summary")!);
    expect(systemDisclosure).toHaveAttribute("open");
    expect(
      screen.getByText("<environment_context>system</environment_context>"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", {
        name: "複製第 1 個 turn 的 System prompt",
      }),
    ).toBeInTheDocument();
  });

  it("presents user-authored prompts first without changing copied source order", async () => {
    const project = projectFixture();
    const { container } = renderDetail(
      { project, sessions: [project.latestSession!] },
      {
        status: "ready",
        error: null,
        page: {
          sessionId: project.latestSession!.id,
          turns: [
            {
              ordinal: 1,
              timestamp: null,
              promptSource: "system",
              userPrompt: "first system context",
              assistantResponse: null,
            },
            {
              ordinal: 2,
              timestamp: null,
              promptSource: "user",
              userPrompt: "first user prompt",
              assistantResponse: "first response",
            },
            {
              ordinal: 3,
              timestamp: null,
              promptSource: "system",
              userPrompt: "second system context",
              assistantResponse: null,
            },
            {
              ordinal: 4,
              timestamp: null,
              promptSource: "user",
              userPrompt: "second user prompt",
              assistantResponse: "second response",
            },
          ],
          totalTurns: 4,
          hasEarlier: false,
          skippedLines: 0,
          limit: 20,
        },
      },
    );

    const visibleTurns = [
      ...container.querySelectorAll<HTMLLIElement>(".turn-log-list > li"),
    ];
    expect(
      visibleTurns.map((item) =>
        item
          .querySelector(".turn-log-prompt-card")
          ?.getAttribute("data-prompt-source"),
      ),
    ).toEqual(["user", "user", "system", "system"]);
    expect(visibleTurns.map((item) => item.getAttribute("value"))).toEqual([
      "4",
      "2",
      "1",
      "3",
    ]);
    expect(
      visibleTurns
        .filter((item) =>
          item
            .querySelector(".turn-log-prompt-card")
            ?.matches('[data-prompt-source="system"]'),
        )
        .map((item) => item.querySelector("details")?.hasAttribute("open")),
    ).toEqual([false, false]);
    expect(
      visibleTurns
        .filter((item) =>
          item
            .querySelector(".turn-log-prompt-card")
            ?.matches('[data-prompt-source="user"]'),
        )
        .every((item) => item.querySelector("section") !== null),
    ).toBe(true);

    fireEvent.click(
      screen.getByRole("button", {
        name: "複製完整對話，共 4 個 turns",
      }),
    );
    await waitFor(() => {
      const copied = vi
        .mocked(navigator.clipboard.writeText)
        .mock.calls.at(-1)?.[0];
      expect(copied?.indexOf("first system context")).toBeLessThan(
        copied?.indexOf("first user prompt") ?? -1,
      );
      expect(copied?.indexOf("second system context")).toBeLessThan(
        copied?.indexOf("second user prompt") ?? -1,
      );
    });
  });

  it("keeps unconfirmed prompts visible and copies every source in original order", async () => {
    const project = projectFixture();
    const { container } = renderDetail({ project, sessions: [project.latestSession!] }, {
      status: "ready", error: null,
      page: { sessionId: project.latestSession!.id, turns: [
        { ordinal: 1, timestamp: null, promptSource: "system", userPrompt: "source context", assistantResponse: null },
        { ordinal: 2, timestamp: null, promptSource: "unconfirmed", userPrompt: "  Unconfirmed question\nwith spacing", assistantResponse: "retained answer" },
        { ordinal: 3, timestamp: null, promptSource: "user", userPrompt: "confirmed request", assistantResponse: null },
      ], totalTurns: 3, hasEarlier: false, skippedLines: 0, limit: 20 },
    });
    expect([...container.querySelectorAll(".turn-log-list > li")].map(item => item.getAttribute("value"))).toEqual(["3", "2", "1"]);
    const neutral = container.querySelector('[data-prompt-source="unconfirmed"]')!;
    expect(neutral.tagName).toBe("SECTION");
    expect(neutral).toHaveTextContent("Prompt · 來源未確認");
    expect(neutral).toHaveTextContent("Unconfirmed question");
    expect(container.querySelector('[data-prompt-source="system"]')).not.toHaveAttribute("open");
    fireEvent.click(within(neutral as HTMLElement).getByRole("button"));
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith("  Unconfirmed question\nwith spacing"));
    fireEvent.click(screen.getByRole("button", { name: "複製完整對話，共 3 個 turns" }));
    await waitFor(() => {
      const copy = vi.mocked(navigator.clipboard.writeText).mock.calls.at(-1)![0];
      expect(copy.indexOf("source context")).toBeLessThan(copy.indexOf("Unconfirmed question"));
      expect(copy.indexOf("Unconfirmed question")).toBeLessThan(copy.indexOf("confirmed request"));
      expect(copy).toContain("Prompt · 來源未確認");
      expect(copy).toContain("retained answer");
    });
  });

  it("copies exact prompt, response, and loaded log with independent states", async () => {
    const project = projectFixture();
    renderDetail(
      {
        project,
        sessions: [project.latestSession!],
      },
      {
        status: "ready",
        error: null,
        page: {
          sessionId: project.latestSession!.id,
          turns: [
            {
              ordinal: 4,
              timestamp: null,
              promptSource: "user",
              userPrompt: "exact prompt\nwith spacing",
              assistantResponse: "exact response\nwith spacing",
            },
          ],
          totalTurns: 8,
          hasEarlier: true,
          skippedLines: 0,
          limit: 20,
        },
      },
    );

    expect(screen.getByText("輸入紀錄").closest("details")).toHaveAttribute("open");
    const promptCopy = screen.getByRole("button", {
      name: "複製第 4 個 turn 的 User prompt",
    });
    promptCopy.focus();
    fireEvent.click(promptCopy);
    await waitFor(() =>
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
        "exact prompt\nwith spacing",
      ),
    );
    expect(
      screen.getByRole("button", {
        name: "已複製第 4 個 turn 的 User prompt",
      }),
    ).toHaveFocus();

    fireEvent.click(screen.getByText("查看 Agent 回覆"));
    const responseCopy = screen.getByRole("button", {
      name: "複製第 4 個 turn 的完整 Agent 回覆",
    });
    fireEvent.click(responseCopy);
    await waitFor(() =>
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
        "exact response\nwith spacing",
      ),
    );
    expect(
      screen.getByRole("button", {
        name: "已複製第 4 個 turn 的 User prompt",
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", {
        name: "已複製第 4 個 turn 的完整 Agent 回覆",
      }),
    ).toHaveTextContent("已複製");

    const loadedCopy = screen.getByRole("button", {
      name: "複製已載入的最新 1 / 8 個 turns，不包含較早 turns",
    });
    fireEvent.click(loadedCopy);
    await waitFor(() =>
      expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith(
        [
          "Turn 4",
          "",
          "你的輸入",
          "exact prompt\nwith spacing",
          "",
          "Agent 回覆",
          "exact response\nwith spacing",
        ].join("\n"),
      ),
    );
  });

  it("recovers a failed scoped copy without replacing the evidence", async () => {
    vi.mocked(navigator.clipboard.writeText).mockRejectedValueOnce(
      new Error("denied"),
    );
    const project = projectFixture();
    renderDetail(
      {
        project,
        sessions: [project.latestSession!],
      },
      {
        status: "ready",
        error: null,
        page: {
          sessionId: project.latestSession!.id,
          turns: [
            {
              ordinal: 1,
              timestamp: null,
              promptSource: "user",
              userPrompt: "evidence remains visible",
              assistantResponse: null,
            },
          ],
          totalTurns: 1,
          hasEarlier: false,
          skippedLines: 0,
          limit: 20,
        },
      },
    );

    expect(screen.getByText("輸入紀錄").closest("details")).toHaveAttribute("open");
    fireEvent.click(
      screen.getByRole("button", {
        name: "複製第 1 個 turn 的 User prompt",
      }),
    );
    const retry = await screen.findByRole("button", {
      name: "重新複製第 1 個 turn 的 User prompt",
    });
    expect(screen.getByText("evidence remains visible")).toBeInTheDocument();
    vi.mocked(navigator.clipboard.writeText).mockResolvedValueOnce(undefined);
    fireEvent.click(retry);
    expect(
      await screen.findByRole("button", {
        name: "已複製第 1 個 turn 的 User prompt",
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", {
        name: "複製第 1 個 turn 的完整 Agent 回覆",
      }),
    ).toBeDisabled();
  });

  it("keeps turn-log loading independent from the session summary", () => {
    const project = projectFixture();
    renderDetail(
      {
        project,
        sessions: [project.latestSession!],
      },
      {
        status: "loading",
        page: null,
        error: null,
      },
    );

    expect(screen.getByRole("status")).toHaveTextContent(
      "正在讀取原始對話",
    );
    const progress = screen.getByText("目前進度").closest("section");
    expect(progress).not.toBeNull();
    expect(
      within(progress!).getByText(
        "The app shell renders real project data.",
      ),
    ).toBeInTheDocument();
  });

  it("offers retry for a redacted turn-log error", () => {
    const project = projectFixture();
    const onLoadTurnLog = vi.fn();
    renderDetail(
      {
        project,
        sessions: [project.latestSession!],
      },
      {
        status: "error",
        page: null,
        error: "無法讀取這個 session 的原始紀錄。",
      },
      onLoadTurnLog,
    );

    expect(screen.getByRole("alert")).toHaveTextContent(
      "無法讀取這個 session 的原始紀錄。",
    );
    fireEvent.click(screen.getByRole("button", { name: "再試一次" }));
    expect(onLoadTurnLog).toHaveBeenCalledOnce();
  });

  it("reports an empty original log without affecting the summary", () => {
    const project = projectFixture();
    renderDetail(
      {
        project,
        sessions: [project.latestSession!],
      },
      {
        status: "ready",
        error: null,
        page: {
          sessionId: project.latestSession!.id,
          turns: [],
          totalTurns: 0,
          hasEarlier: false,
          skippedLines: 2,
          limit: 20,
        },
      },
    );

    expect(
      screen.getByText(/沒有可顯示的 user \/ assistant 文字/),
    ).toBeInTheDocument();
    const progress = screen.getByText("目前進度").closest("section");
    expect(progress).not.toBeNull();
    expect(
      within(progress!).getByText(
        "The app shell renders real project data.",
      ),
    ).toBeInTheDocument();
  });

  it("shows the latest breakdown before next-step and usage in recent headers", () => {
    const project = projectFixture();
    const latestSession = {
      ...project.latestSession!,
      usage: usageFixture({
        model: "gpt-5.6-sol",
        inputTokens: 10_000,
        cacheReadInputTokens: 4_000,
        cacheCreationInputTokens: 500,
        outputTokens: 2_000,
        reasoningOutputTokens: 750,
        totalTokens: 12_000,
      }),
    };
    const previousSession = {
      ...latestSession,
      id: 11,
      tool: "claude-code" as const,
      usage: usageFixture({
        provider: "claude-code",
        model: "claude-opus-5",
        reasoningOutputTokens: null,
        totalTokens: 5_000,
      }),
    };
    const { container } = renderDetail({
      project: {
        ...project,
        latestSession,
      },
      sessions: [latestSession, previousSession],
    });

    const usageStrip = container.querySelector(".inspector-usage");
    const nextStep = container.querySelector(".inspector-next-step");
    expect(usageStrip).not.toBeNull();
    expect(nextStep).not.toBeNull();
    expect(
      usageStrip!.compareDocumentPosition(nextStep!) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(within(usageStrip as HTMLElement).getByText("總量")).toBeInTheDocument();
    expect(within(usageStrip as HTMLElement).getByText("輸入")).toBeInTheDocument();
    expect(within(usageStrip as HTMLElement).getByText("輸出")).toBeInTheDocument();
    expect(within(usageStrip as HTMLElement).getByText("快取")).toBeInTheDocument();
    expect(within(usageStrip as HTMLElement).getByText("推理")).toBeInTheDocument();
    expect(usageStrip).toHaveTextContent("最新模型");
    expect(usageStrip).toHaveTextContent("整個 session");

    const recent = container.querySelectorAll(".agent-usage-recent");
    expect(recent).toHaveLength(2);
    expect(recent[0]).toHaveTextContent("OpenAI");
    expect(recent[0]).toHaveTextContent("gpt-5.6-sol");
    expect(recent[0]).toHaveTextContent("1.2萬");
    expect(recent[1]).toHaveTextContent("Claude");
    expect(recent[1]).toHaveTextContent("claude-opus-5");
  });

  it("keeps a missing detail unavailable and hides Claude reasoning", () => {
    const project = projectFixture();
    const session = {
      ...project.latestSession!,
      tool: "claude-code" as const,
      usage: usageFixture({
        provider: "claude-code",
        model: "claude-sonnet-4-5",
        reasoningOutputTokens: 0,
      }),
    };
    const { container, rerender } = renderDetail({
      project: { ...project, latestSession: session },
      sessions: [session],
    });

    expect(
      within(container.querySelector(".inspector-usage") as HTMLElement)
        .queryByText("推理"),
    ).not.toBeInTheDocument();

    const missing = { ...session, usage: null };
    rerender(
      <DetailPanel
        detail={{
          project: { ...project, latestSession: missing },
          sessions: [missing],
        }}
        loading={false}
        busySummaryId={null}
        turnLogs={new Map()}
        onClose={vi.fn()}
        onCopyRecap={vi.fn()}
        onCopySessionRecap={vi.fn(async () => true)}
        onOpenTerminal={vi.fn()}
        onAcknowledge={vi.fn<(summaryId: number) => Promise<boolean>>(
          async () => true,
        )}
        onLoadTurnLog={vi.fn()}
        onOpenExternalLink={vi.fn()}
      />,
    );
    const metrics = container.querySelector(".usage-metrics");
    expect(metrics).toHaveTextContent("—");
    expect(metrics).not.toHaveTextContent("0");
  });
});

function detailPanelProps(
  detail: ProjectDetail | null,
  loading: boolean,
): React.ComponentProps<typeof DetailPanel> {
  return {
    detail,
    loading,
    busySummaryId: null,
    turnLogs: new Map(),
    onClose: vi.fn(),
    onCopyRecap: vi.fn(),
    onCopySessionRecap: vi.fn(async () => true),
    onOpenTerminal: vi.fn(),
    onAcknowledge: vi.fn<(summaryId: number) => Promise<boolean>>(
      async () => true,
    ),
    onLoadTurnLog: vi.fn(),
    onOpenExternalLink: vi.fn(),
  };
}


describe("session date disclosures", () => {
  function fixture() {
    const project = projectFixture();
    const sessions = [
      { ...project.latestSession!, id: 30, endedAt: new Date(2026, 10, 9, 12).toISOString() },
      { ...project.latestSession!, id: 29, endedAt: new Date(2026, 10, 9, 10).toISOString() },
      { ...project.latestSession!, id: 28, endedAt: new Date(2026, 10, 8, 12).toISOString() },
    ];
    return { project, sessions, props: detailPanelProps({ project, sessions }, false) };
  }

  it("opens the newest day and independently collapses same-day sessions", () => {
    const { sessions, props } = fixture();
    const { container } = render(<DetailPanel {...props} />);
    const newest = screen.getByRole("button", { name: `${formatDate(sessions[0]!.endedAt)} 2 個 session` });
    const older = screen.getByRole("button", { name: `${formatDate(sessions[2]!.endedAt)} 1 個 session` });
    expect(newest).toHaveAttribute("aria-expanded", "true");
    expect(older).toHaveAttribute("aria-expanded", "false");
    expect(container.querySelector('[data-session-id="28"]')).not.toBeVisible();
    fireEvent.click(newest);
    expect(newest).toHaveAttribute("aria-expanded", "false");
    expect(container.querySelector('[data-session-id="30"]')).not.toBeVisible();
    expect(container.querySelector('[data-session-id="29"]')).not.toBeVisible();
    fireEvent.click(older);
    expect(container.querySelector('[data-session-id="28"]')).toBeVisible();
    expect(container.querySelectorAll(".session-entry")).toHaveLength(3);
    expect(props.onLoadTurnLog).not.toHaveBeenCalled();
  });

  it("preserves date and nested disclosure state on refresh and resets another project", () => {
    const { sessions, project, props } = fixture();
    const { container, rerender } = render(<DetailPanel {...props} />);
    const toggles = container.querySelectorAll<HTMLButtonElement>(".session-date-toggle");
    const nested = container.querySelector<HTMLDetailsElement>('[data-session-id="30"] .session-context')!;
    nested.open = true;
    fireEvent.click(toggles[0]!);
    fireEvent.click(toggles[1]!);
    rerender(<DetailPanel {...props} detail={{ project, sessions: sessions.map((session) => ({ ...session })) }} />);
    expect(toggles[0]).toHaveAttribute("aria-expanded", "false");
    expect(toggles[1]).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(toggles[0]!);
    expect(container.querySelector('[data-session-id="30"] .session-context')).toBe(nested);
    expect(nested.open).toBe(true);
    rerender(<DetailPanel {...props} detail={{ project: { ...project, id: 2 }, sessions }} />);
    expect(container.querySelectorAll(".session-date-toggle")[0]).toHaveAttribute("aria-expanded", "true");
    expect(container.querySelectorAll(".session-date-toggle")[1]).toHaveAttribute("aria-expanded", "false");
  });

  it("reopens the target day after explicit date navigation", () => {
    const { project, sessions } = fixture();
    const history = Array.from({ length: 30 }, (_, index) => ({ ...sessions[0]!, id: 100 - index, endedAt: new Date(2026, 10, 9 - index, 12).toISOString() }));
    const props = detailPanelProps({ project, sessions: history }, false);
    const { container } = render(<DetailPanel {...props} />);
    fireEvent.click(container.querySelector(".session-date-toggle")!);
    const date = screen.getByLabelText("前往日期");
    fireEvent.change(date, { target: { value: "2026-11-09" } });
    fireEvent.submit(date.closest("form")!);
    expect(container.querySelector(".session-date-toggle")).toHaveAttribute("aria-expanded", "true");
    fireEvent.change(date, { target: { value: "2026-10-18" } });
    fireEvent.submit(date.closest("form")!);
    expect(container.querySelector(".session-date-toggle")).toHaveAttribute("aria-expanded", "true");
    expect(container.querySelector('[data-session-id="78"]')).toBeVisible();
    expect(props.onLoadTurnLog).not.toHaveBeenCalled();
  });
});

describe("bounded session history", () => {
  it("renders only twenty entries and pages exact session identities without source reads", async () => {
    const project = projectFixture();
    const sessions = Array.from({ length: 105 }, (_, index) => ({ ...project.latestSession!, id: 5000 - index }));
    const props = detailPanelProps({ project, sessions }, false);
    const { container } = render(<DetailPanel {...props} />);
    expect(container.querySelectorAll(".session-entry")).toHaveLength(20);
    expect(screen.getByText("第 1–20 筆，共 105 筆")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "較早紀錄" }));
    expect(screen.getByText("第 21–40 筆，共 105 筆")).toBeVisible();
    const entry = container.querySelector(".session-entry") as HTMLElement;
    fireEvent.click(within(entry).getByRole("button", { name: /複製.*交接摘要/ }));
    await waitFor(() => expect(props.onCopySessionRecap).toHaveBeenCalledWith(project, sessions[20]));
    expect(props.onLoadTurnLog).not.toHaveBeenCalled();
    expect(container.querySelector(".session-history-range")).toHaveFocus();
  });
  it("retains a historical identity on prepend, clamps deletion and resets project without source reads", () => {
    const project = projectFixture();
    const sessions = Array.from({ length: 105 }, (_, index) => ({ ...project.latestSession!, id: 5000 - index }));
    const props = detailPanelProps({ project, sessions }, false);
    const { container, rerender } = render(<DetailPanel {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "較早紀錄" }));
    const appended = [{ ...sessions[0]!, id: 6000 }, ...sessions];
    rerender(<DetailPanel {...props} detail={{ project, sessions: appended }} />);
    expect(container.querySelector("[data-session-id]")).toHaveAttribute("data-session-id", "4980");
    expect(screen.getByText("第 22–41 筆，共 106 筆")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "較新紀錄" }));
    expect(screen.getByText("第 2–21 筆，共 106 筆")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "較新紀錄" }));
    expect(screen.getByText("第 1–1 筆，共 106 筆")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "較早紀錄" }));
    expect(screen.getByText("第 2–21 筆，共 106 筆")).toBeVisible();
    rerender(<DetailPanel {...props} detail={{ project: { ...project, id: 2 }, sessions }} />);
    expect(screen.getByText("第 1–20 筆，共 105 筆")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "較早紀錄" }));
    rerender(<DetailPanel {...props} detail={{ project: { ...project, id: 2 }, sessions: sessions.slice(0, 10) }} />);
    expect(container.querySelectorAll(".session-entry")).toHaveLength(10);
    expect(container.querySelector(".session-history-pages")).toBeNull();
    expect(props.onLoadTurnLog).not.toHaveBeenCalled();
  });
});

describe("session history date jump", () => {
  it("jumps on explicit submit, preserves page on no match and resets the draft per project", () => {
    const project = projectFixture();
    const sessions = Array.from({ length: 105 }, (_, index) => ({ ...project.latestSession!, id: 5000 - index, endedAt: new Date(2026, 8, 5 - index, 12).toISOString() }));
    const props = detailPanelProps({ project, sessions }, false);
    const { container, rerender } = render(<DetailPanel {...props} />);
    const date = screen.getByLabelText("前往日期");
    fireEvent.change(date, { target: { value: "2026-08-13" } });
    expect(container.querySelector("[data-session-id]")).toHaveAttribute("data-session-id", "5000");
    fireEvent.submit(date.closest("form")!);
    expect(container.querySelector("[data-session-id]")).toHaveAttribute("data-session-id", "4977");
    expect(container.querySelectorAll(".session-entry")).toHaveLength(20);
    expect(container.querySelector(".session-history-range")).toHaveFocus();
    fireEvent.change(date, { target: { value: "2020-01-01" } });
    fireEvent.submit(date.closest("form")!);
    expect(container.querySelector("[data-session-id]")).toHaveAttribute("data-session-id", "4977");
    expect(screen.getByText("此日期及之前沒有工作紀錄。已保留目前頁面。")).toBeVisible();
    rerender(<DetailPanel {...props} detail={{ project: { ...project, id: 2 }, sessions }} />);
    expect(screen.getByLabelText("前往日期")).toHaveValue("");
    expect(container.querySelector("[data-session-id]")).toHaveAttribute("data-session-id", "5000");
    expect(props.onLoadTurnLog).not.toHaveBeenCalled();
  });
});

describe("history-only tool filter", () => {
  it("filters exact sources, resets date and project state, and keeps recovery when a tool disappears", async () => {
    const project = projectFixture();
    const sessions = Array.from({ length: 105 }, (_, index) => ({ ...project.latestSession!, id: 5000 - index, tool: index % 2 ? "claude-code" as const : "codex" as const, endedAt: new Date(2026, 8, 5 - index, 12).toISOString() }));
    const props = detailPanelProps({ project, sessions }, false);
    const { container, rerender } = render(<DetailPanel {...props} />);
    const filter = screen.getByRole("group", { name: "工作紀錄工具" });
    const date = screen.getByLabelText("前往日期");
    fireEvent.change(date, { target: { value: "2026-08-13" } });
    fireEvent.submit(date.closest("form")!);
    fireEvent.click(within(filter).getByRole("button", { name: "Claude" }));
    expect(date).toHaveValue("");
    expect(container.querySelector("[data-session-id]")).toHaveAttribute("data-session-id", "4999");
    expect(container.querySelectorAll(".session-entry")).toHaveLength(20);
    expect(screen.getByText("第 1–20 筆，共 52 筆；專案共 105 筆")).toBeVisible();
    fireEvent.click(within(container.querySelector(".session-entry") as HTMLElement).getByRole("button", { name: /複製.*交接摘要/ }));
    await waitFor(() => expect(props.onCopySessionRecap).toHaveBeenCalledWith(project, sessions[1]));
    fireEvent.change(date, { target: { value: "2026-08-14" } });
    fireEvent.submit(date.closest("form")!);
    // August14 belongs to Codex; Claude must choose the nearest older August13 record.
    expect(container.querySelector("[data-session-id]")).toHaveAttribute("data-session-id", "4977");
    expect(container.querySelector(".session-history-date-result")).toHaveTextContent("最近的較早紀錄");
    rerender(<DetailPanel {...props} detail={{ project, sessions: [{ ...sessions[1]!, id: 6000 }, ...sessions] }} />);
    expect(container.querySelector("[data-session-id]")).toHaveAttribute("data-session-id", "4977");
    rerender(<DetailPanel {...props} detail={{ project, sessions: sessions.filter(session => session.tool === "codex") }} />);
    expect(container.querySelectorAll(".session-entry")).toHaveLength(0);
    expect(container.querySelector(".session-history-date-result")).toBeNull();
    expect(within(filter).getByRole("button", { name: "所有工具" })).toBeVisible();
    fireEvent.click(within(filter).getByRole("button", { name: "所有工具" }));
    expect(container.querySelectorAll(".session-entry")).toHaveLength(20);
    rerender(<DetailPanel {...props} />);
    fireEvent.click(within(screen.getByRole("group", { name: "工作紀錄工具" })).getByRole("button", { name: "Claude" }));
    rerender(<DetailPanel {...props} detail={{ project: { ...project, id: 2 }, sessions }} />);
    expect(within(screen.getByRole("group", { name: "工作紀錄工具" })).getByRole("button", { name: "所有工具" })).toHaveAttribute("aria-pressed", "true");
    expect(props.onLoadTurnLog).not.toHaveBeenCalled();
  });
});

describe("Inspector summary references", () => {
  it("threads the same exact opener to current, historical and explicitly previous summaries", () => {
    const project = projectFixture();
    const latest = { ...project.latestSession!, summary: { ...project.latestSession!.summary!, stateSummary: "[Current reference](https://example.com/current)" } };
    const older = { ...latest, id: 9, summary: { ...latest.summary, id: 19, sessionId: 9, stateSummary: "[Previous reference](https://example.com/previous)" } };
    const props = detailPanelProps({ project: { ...project, latestSession: latest }, sessions: [latest, older] }, false);
    const { container, rerender } = render(<DetailPanel {...props} />);
    fireEvent.click(within(container.querySelector(".inspector-summary") as HTMLElement).getByRole("link", { name: /Current reference/ }));
    fireEvent.click(within(container.querySelector(".inspector-timeline") as HTMLElement).getByRole("link", { name: /Previous reference/ }));
    expect(props.onOpenExternalLink).toHaveBeenNthCalledWith(1, "https://example.com/current");
    expect(props.onOpenExternalLink).toHaveBeenNthCalledWith(2, "https://example.com/previous");
    const pending = { ...latest, summary: null };
    rerender(<DetailPanel {...props} detail={{ project: { ...project, latestSession: pending, summaryState: "awaiting-summary" }, sessions: [pending, older] }} />);
    fireEvent.click(within(container.querySelector(".previous-handoff") as HTMLElement).getByRole("link", { name: /Previous reference/ }));
    expect(props.onOpenExternalLink).toHaveBeenNthCalledWith(3, "https://example.com/previous");
  });
});

describe("exact project location copy", () => {
  it("copies raw Unicode and shell metacharacters, deduplicates pending clicks and retries safe failure", async () => {
    const path = "/Users/demo/客戶 專案/$(echo inert);[draft] 'quotes' & more/";
    const project = projectFixture({ path });
    const props = detailPanelProps({ project, sessions: [] }, false);
    const pending = deferred<void>();
    vi.mocked(navigator.clipboard.writeText).mockImplementationOnce(() => pending.promise).mockRejectedValueOnce(new Error("PRIVATE_CLIPBOARD_DETAIL")).mockResolvedValue(undefined);
    const { container } = render(<DetailPanel {...props} />);
    const copy = screen.getByRole("button", { name: "複製專案位置" });
    copy.focus();
    fireEvent.click(copy);
    fireEvent.click(copy);
    expect(navigator.clipboard.writeText).toHaveBeenCalledOnce();
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(path);
    expect(copy).toHaveFocus();
    await act(async () => pending.resolve());
    expect(copy).toHaveAttribute("data-copy-state", "copied");
    fireEvent.click(copy);
    await waitFor(() => expect(copy).toHaveAttribute("data-copy-state", "failed"));
    expect(container).not.toHaveTextContent("PRIVATE_CLIPBOARD_DETAIL");
    expect(copy).toHaveTextContent("複製失敗，再試一次");
    fireEvent.click(copy);
    await waitFor(() => expect(copy).toHaveAttribute("data-copy-state", "copied"));
    expect(navigator.clipboard.writeText).toHaveBeenCalledTimes(3);
  });
  it("does not show another project's delayed copy result as this location's success", async () => {
    const project = projectFixture();
    const pending = deferred<void>();
    vi.mocked(navigator.clipboard.writeText).mockImplementationOnce(() => pending.promise);
    const props = detailPanelProps({ project, sessions: [] }, false);
    const { rerender } = render(<DetailPanel {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "複製專案位置" }));
    rerender(<DetailPanel {...props} detail={{ project: { ...project, id: 2, path: "/Users/demo/other" }, sessions: [] }} />);
    await act(async () => pending.resolve());
    expect(screen.getByRole("button", { name: "複製專案位置" })).toHaveAttribute("data-copy-state", "idle");
    expect(screen.getByRole("button", { name: "關閉詳情" })).toHaveFocus();
  });
});

describe("DetailPanel Wave 3A glitch regressions", () => {
  it("renders load-earlier controls after the descending turn list and omits dialog-wide aria-live", () => {
    const project = projectFixture();
    const page = turnLogFixture(10, {
      sourceRevision: "rev-1",
      nextCursor: "rev-1:1",
      hasEarlier: true,
      totalTurns: 5,
      turns: [
        { ordinal: 4, timestamp: null, promptSource: "user", userPrompt: "older", assistantResponse: null },
        { ordinal: 5, timestamp: null, promptSource: "user", userPrompt: "newest", assistantResponse: null },
      ],
    });
    const { container } = render(
      <DetailPanel
        {...detailPanelProps({ project, sessions: [project.latestSession!] }, false)}
        turnLogs={new Map([[10, { status: "ready", page, error: null }]])}
      />,
    );
    const dialog = screen.getByRole("dialog");
    expect(dialog).not.toHaveAttribute("aria-live");

    const list = container.querySelector(".turn-log-inputs")!;
    const earlierControls = container.querySelector(".turn-log-earlier-controls")!;
    expect(
      list.compareDocumentPosition(earlierControls) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("keeps turn <li> DOM identity stable across sourceRevision updates", () => {
    const project = projectFixture();
    const pageV1 = turnLogFixture(10, {
      sourceRevision: "rev-1",
      turns: [{ ordinal: 1, timestamp: null, promptSource: "user", userPrompt: "hello", assistantResponse: "world" }],
    });
    const props = detailPanelProps({ project, sessions: [project.latestSession!] }, false);
    const { container, rerender } = render(
      <DetailPanel {...props} turnLogs={new Map([[10, { status: "ready", page: pageV1, error: null }]])} />,
    );
    const firstLi = container.querySelector(".turn-log-inputs > li");
    expect(firstLi).not.toBeNull();

    const pageV2 = { ...pageV1, sourceRevision: "rev-2" };
    rerender(
      <DetailPanel {...props} turnLogs={new Map([[10, { status: "ready", page: pageV2, error: null }]])} />,
    );
    expect(container.querySelector(".turn-log-inputs > li")).toBe(firstLi);
  });

  it("toggles Show first input off cleanly, uses accurate first-input copy, and resets when page updates without turn 1", () => {
    const project = projectFixture();
    const props = detailPanelProps({ project, sessions: [project.latestSession!] }, false);
    const localPage = turnLogFixture(10, {
      inputsOnly: true,
      turns: [
        { ordinal: 1, timestamp: "2026-11-09T01:00:00Z", promptSource: "user", userPrompt: "first", assistantResponse: null },
        { ordinal: 2, timestamp: "2026-11-09T02:00:00Z", promptSource: "user", userPrompt: "second", assistantResponse: null },
      ],
      totalTurns: 2,
    });
    const { container, rerender } = render(
      <DetailPanel {...props} turnLogs={new Map([[10, { status: "ready", page: localPage, error: null }]])} />,
    );

    const toggle = screen.getByRole("button", { name: "查看最早輸入" });
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    expect(container.querySelectorAll(".turn-log-inputs > li")).toHaveLength(1);

    // Clicking again while showingFirst === true toggles it OFF without calling onLoad(true) when !hasNewer
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(container.querySelectorAll(".turn-log-inputs > li")).toHaveLength(2);
    expect(props.onLoadTurnLog).not.toHaveBeenCalled();

    // When showingFirst && hasNewer: shows accurate first-input copy and clicking toggles off via onLoad(true)
    const distantFirst = turnLogFixture(10, {
      inputsOnly: true,
      hasNewer: true,
      hasEarlier: false,
      firstCursor: null,
      nextCursor: null,
      totalTurns: 50,
      turns: [{ ordinal: 1, timestamp: "2026-11-09T01:00:00Z", promptSource: "user", userPrompt: "first", assistantResponse: null }],
    });
    rerender(
      <DetailPanel {...props} turnLogs={new Map([[10, { status: "ready", page: distantFirst, error: null }]])} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "查看最早輸入" }));
    expect(screen.getByText(/目前僅顯示最早的原始輸入/)).toBeInTheDocument();
    expect(screen.queryByText(/目前保留最多三頁較早對話/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "查看最早輸入" }));
    expect(props.onLoadTurnLog).toHaveBeenCalledWith(10, { force: true });

    // Auto-reset firstOnly when a live page arrives without ordinal 1
    fireEvent.click(screen.getByRole("button", { name: "查看最早輸入" }));
    expect(screen.getByRole("button", { name: "查看最早輸入" })).toHaveAttribute("aria-pressed", "true");
    const grownPage = turnLogFixture(10, {
      inputsOnly: true,
      hasNewer: false,
      firstCursor: "rev:1",
      totalTurns: 60,
      turns: [{ ordinal: 60, timestamp: "2026-11-09T05:00:00Z", promptSource: "user", userPrompt: "latest 60", assistantResponse: null }],
    });
    rerender(
      <DetailPanel {...props} turnLogs={new Map([[10, { status: "ready", page: grownPage, error: null }]])} />,
    );
    expect(screen.getByRole("button", { name: "查看最早輸入" })).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByRole("button", { name: "重新載入對話" })).toBeInTheDocument();
  });

  it("resets CopyAction and SessionRecapAction back to idle after 1600ms and routes copy via onCopyText", async () => {
    vi.useFakeTimers();
    try {
      const project = projectFixture();
      const onCopyText = vi.fn(async () => undefined);
      const onCopySessionRecap = vi.fn(async () => true);
      render(
        <DetailPanel
          {...detailPanelProps({ project, sessions: [project.latestSession!] }, false)}
          onCopyText={onCopyText}
          onCopySessionRecap={onCopySessionRecap}
        />,
      );

      const locationCopy = screen.getByRole("button", { name: "複製專案位置" });
      await act(async () => {
        fireEvent.click(locationCopy);
        await Promise.resolve();
      });
      expect(onCopyText).toHaveBeenCalledWith(project.path);
      expect(locationCopy).toHaveAttribute("data-copy-state", "copied");

      const sessionCopy = screen.getByRole("button", { name: /複製此 session 的交接摘要：/ });
      await act(async () => {
        fireEvent.click(sessionCopy);
        await Promise.resolve();
      });
      expect(sessionCopy).toHaveAttribute("data-copy-state", "copied");

      act(() => {
        vi.advanceTimersByTime(1_600);
      });
      expect(locationCopy).toHaveAttribute("data-copy-state", "idle");
      expect(sessionCopy).toHaveAttribute("data-copy-state", "idle");
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders inline retryable error state when detail fails to load", () => {
    const onRetry = vi.fn();
    const onClose = vi.fn();
    render(
      <DetailPanel
        {...detailPanelProps(null, false)}
        error="無法讀取專案詳情。請重新選取專案或再試一次。"
        onRetry={onRetry}
        onClose={onClose}
      />,
    );
    expect(screen.getByRole("dialog", { name: "無法顯示 Session 詳情" })).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("無法讀取專案詳情");
    fireEvent.click(screen.getByRole("button", { name: "再試一次" }));
    expect(onRetry).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "關閉詳情" }));
    expect(onClose).toHaveBeenCalledOnce();
  });
});

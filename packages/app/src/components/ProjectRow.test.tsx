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
import { describe, expect, it, vi } from "vitest";
import { projectFixture, usageFixture } from "../test/fixtures";
import type { Project } from "../types";
import { ProjectRow } from "./ProjectRow";

const applications: ComponentProps<typeof ProjectRow>["applications"] = {
  visualStudioCode: true,
  warp: true,
  editor: {
    kind: "visual-studio-code",
    name: "Visual Studio Code",
    available: true,
  },
};

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T | PromiseLike<T>): void;
  reject(reason?: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: Deferred<T>["resolve"];
  let reject!: Deferred<T>["reject"];
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function renderRow(
  project: Project,
  overrides: Partial<ComponentProps<typeof ProjectRow>> = {},
) {
  const defaultProps: ComponentProps<typeof ProjectRow> = {
    project,
    match: null,
    busy: false,
    acknowledgeBusy: false,
    rowIndex: 0,
    active: true,
    selected: false,
    applications,
    onOpen: vi.fn(),
    onFocus: vi.fn(),
    onNavigate: vi.fn(),
    onTerminal: vi.fn(),
    onEditor: vi.fn(),
    onVisualStudioCode: vi.fn(),
    onWarp: vi.fn(),
    onCopyRecap: vi.fn(),
    onAcknowledge: vi.fn<() => Promise<boolean>>(async () => true),
    onUpdate: vi.fn<ComponentProps<typeof ProjectRow>["onUpdate"]>(
      async () => true,
    ),
  };
  const props = { ...defaultProps, ...overrides };
  const view = render(<ProjectRow {...props} />);

  return {
    ...view,
    rerenderRow(
      nextOverrides: Partial<ComponentProps<typeof ProjectRow>> = {},
    ) {
      view.rerender(<ProjectRow {...props} {...nextOverrides} />);
    },
  };
}

function openActions() {
  const menu = screen.getByRole("group");
  const summary = menu.querySelector("summary");
  expect(summary).not.toBeNull();
  fireEvent.click(summary!);
}

function openEditor() {
  openActions();
  fireEvent.click(
    screen.getByRole("button", {
      name: "編輯名稱與客戶",
    }),
  );
}

function projectWithUsage(
  usage: ReturnType<typeof usageFixture> | null,
  live = false,
): Project {
  const project = projectFixture();
  return {
    ...project,
    liveStatus: live
      ? {
          pid: 77,
          tool: "codex" as const,
          tmuxTarget: null,
          detectedAt: "2026-07-31T02:00:00.000Z",
        }
      : null,
    latestSession: {
      ...project.latestSession!,
      usage,
    },
  };
}

describe("ProjectRow Agent usage", () => {
  it("SEARCH010 identifies the live tool without attaching another tool's historical usage", () => {
    const project = projectWithUsage(usageFixture({ model: "historical-codex-model", totalTokens: 9_999 }));
    project.liveStatus = { pid: 77, tool: "claude-code", tmuxTarget: null, detectedAt: "2026-10-07T00:00:00.000Z" };
    renderRow(project);
    const usage = document.querySelector(".agent-usage-row") as HTMLElement;
    expect(usage).toHaveTextContent("Claude");
    expect(usage).not.toHaveTextContent("OpenAI");
    expect(usage).not.toHaveTextContent("historical-codex-model");
    expect(usage).not.toHaveTextContent("9999");
    expect(screen.getByRole("button", { name: /debrief/ })).not.toHaveAttribute("aria-label", expect.stringContaining("historical-codex-model"));
    expect(screen.getByText("The app shell renders real project data.")).toBeInTheDocument();
  });

  it("SEARCH010 identifies a live tool before a historical session is available", () => {
    renderRow(projectFixture({
      latestSession: null,
      liveStatus: { pid: 78, tool: "codex", tmuxTarget: null, detectedAt: "2026-10-07T00:00:00.000Z" },
    }));
    expect(document.querySelector(".agent-usage-row")).toHaveTextContent("Codex");
  });

  it("SEARCH010 keeps a missing live tool unavailable instead of inferring it from history", () => {
    const project = projectWithUsage(usageFixture({ model: "historical-codex-model" }));
    project.liveStatus = { pid: 78, tool: null, tmuxTarget: null, detectedAt: null };
    renderRow(project);
    const usage = document.querySelector(".agent-usage-row");
    expect(usage).toHaveTextContent("不可用");
    expect(usage).not.toHaveTextContent("Claude");
    expect(usage).not.toHaveTextContent("historical-codex-model");
  });

  it("shows exact provider model, compact large total, and exact accessible total", () => {
    const longModel =
      "gpt-5.6-sol-2026-07-31-high-reasoning-preview-ultra-long-provider-native-identifier";
    renderRow(
      projectWithUsage(
        usageFixture({
          model: longModel,
          totalTokens: 15_789_321,
        }),
      ),
    );

    const usage = document.querySelector(".agent-usage-row");
    expect(usage).not.toBeNull();
    expect(within(usage as HTMLElement).getByText("OpenAI")).toBeInTheDocument();
    expect(within(usage as HTMLElement).getByText(longModel)).toHaveAttribute(
      "title",
      longModel,
    );
    expect(
      within(usage as HTMLElement).getByText("1578.9萬"),
    ).toBeInTheDocument();
    expect(usage).toHaveAttribute(
      "title",
      expect.stringContaining("15,789,321 tokens"),
    );
    expect(
      screen.getByRole("button", { name: /最新模型.*整個 session/ }),
    ).toBeInTheDocument();
  });

  it("never turns missing usage into zero", () => {
    renderRow(projectWithUsage(null));

    const usage = document.querySelector(".agent-usage-row");
    expect(usage).toHaveAttribute("data-usage-state", "missing");
    expect(usage).toHaveAttribute(
      "title",
      expect.stringContaining("不可用"),
    );
    expect(within(usage as HTMLElement).queryByText("0")).not.toBeInTheDocument();
  });

  it("renders explicit zero and both partial live qualifiers", () => {
    renderRow(
      projectWithUsage(
        usageFixture({
          totalTokens: 0,
          coverage: "partial",
        }),
        true,
      ),
    );

    const usage = document.querySelector(".agent-usage-row");
    expect(within(usage as HTMLElement).getByText("0")).toBeInTheDocument();
    expect(usage).toHaveTextContent("截至目前");
    expect(usage).toHaveTextContent("自建立索引起");
    expect(usage).toHaveAttribute(
      "title",
      expect.stringContaining("總量 0 tokens"),
    );
  });
});

describe("ProjectRow handoff structure", () => {
  it("replaces only ordinary meta with bounded non-interactive search provenance", () => {
    const { container, rerenderRow } = renderRow(projectFixture());
    const row = screen.getByRole("button", { name: /debrief, 久未更新/ });
    const main = container.querySelector(".handoff-row-main");
    const ordinaryMeta = container.querySelector(".handoff-row-meta");

    expect(ordinaryMeta).toHaveTextContent("內部專案·phase-3/app-shell");
    expect(row).not.toHaveAttribute("aria-describedby");
    expect(main?.children).toHaveLength(5);

    rerenderRow({
      match: {
        field: "decision",
        snippet: "Keep SQL reads read-only",
        before: "Keep SQL ",
        matched: "reads",
        after: " read-only",
      },
    });

    const provenance = container.querySelector(".handoff-row-search-match");
    expect(provenance).toHaveTextContent("決策·Keep SQL reads read-only");
    expect(within(provenance as HTMLElement).getByText("reads").tagName).toBe(
      "MARK",
    );
    expect(provenance?.querySelectorAll("a, button, input, [tabindex]")).toHaveLength(
      0,
    );
    expect(row).toHaveAttribute("aria-describedby", provenance?.id);
    expect(row).toHaveAccessibleDescription("決策 · Keep SQL reads read-only");
    expect(main?.children).toHaveLength(5);
    expect(screen.getByText("目前進度")).toBeInTheDocument();
    expect(screen.getByText("建議下一步")).toBeInTheDocument();
  });

  it("shows current state before the ordinary next action", () => {
    const { container } = renderRow(projectFixture());
    const brief = container.querySelector(".handoff-row-brief");

    expect(brief).not.toBeNull();
    expect(brief?.children[0]).toHaveClass("handoff-row-state");
    expect(brief?.children[1]).toHaveClass("handoff-row-next");
    expect(within(brief as HTMLElement).getByText("目前進度")).toBeInTheDocument();
    expect(
      within(brief as HTMLElement).getByText(
        "The app shell renders real project data.",
      ),
    ).toBeInTheDocument();
    expect(
      within(brief as HTMLElement).getByText("建議下一步"),
    ).toBeInTheDocument();
    expect(
      within(brief as HTMLElement).getByText("Verify native actions"),
    ).toBeInTheDocument();
  });

  it(
    "keeps a blocker explicit and visually stronger than an ordinary next action",
    () => {
      const project = projectFixture();
      const latestSession = project.latestSession!;
      renderRow({
        ...project,
        latestSession: {
          ...latestSession,
          summary: {
            ...latestSession.summary!,
            blocked: true,
            blockedReason: "等待 API contract 確認",
          },
        },
      });

      const next = document.querySelector(".handoff-row-next");
      expect(next).toHaveAttribute("data-blocked", "true");
      expect(
        within(next as HTMLElement).getByText("目前阻塞"),
      ).toBeInTheDocument();
      expect(
        within(next as HTMLElement).getByText("等待 API contract 確認"),
      ).toBeInTheDocument();
    },
  );

  it(
    "shows explicit pending state and preserves the waiting next-action guidance",
    () => {
      const project = projectFixture();
      renderRow({
        ...project,
        summaryState: "awaiting-summary",
        latestSession: {
          ...project.latestSession!,
          summary: null,
        },
      });

      expect(screen.getByText("摘要仍在產生中")).toBeInTheDocument();
      expect(screen.getByText("等待背景服務完成摘要")).toBeInTheDocument();
    },
  );

  it("labels a degraded recap and renders only the safely presented outcome", () => {
    const project = projectFixture();
    const latestSession = project.latestSession!;
    renderRow({
      ...project,
      summaryState: "degraded",
      latestSession: {
        ...latestSession,
        summary: {
          ...latestSession.summary!,
          model: "rules-fallback",
          stateSummary: [
            "developer: internal transport scaffolding",
            "assistant: Safe rules-based outcome.",
            "<oai-mem-citation>",
            "<citation_entries>MEMORY.md:1</citation_entries>",
            "</oai-mem-citation>",
          ].join("\n"),
        },
      },
    });

    expect(screen.getByText("規則式摘要")).toBeInTheDocument();
    expect(screen.getByText("Safe rules-based outcome.")).toBeInTheDocument();
    expect(
      screen.queryByText(/internal transport scaffolding/),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/oai-mem-citation/)).not.toBeInTheDocument();
  });

  it("uses localized unavailable copy for an empty safe presentation", () => {
    const project = projectFixture();
    renderRow({
      ...project,
      latestSession: {
        ...project.latestSession!,
        summary: {
          ...project.latestSession!.summary!,
          stateSummary: "",
        },
      },
    });

    expect(screen.getByText("目前進度不可用")).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(/null|undefined/);
  });

  it("announces summary confidence without repeating clamped prose", () => {
    const project = projectFixture();
    const longState = "A deliberately long current-state sentence that belongs in the visible handoff only.";
    renderRow({
      ...project,
      latestSession: {
        ...project.latestSession!,
        summary: {
          ...project.latestSession!.summary!,
          stateSummary: longState,
        },
      },
    });

    const row = screen.getByRole("button", { name: /debrief, 久未更新/ });
    expect(row).toHaveAccessibleName(/摘要可用/);
    expect(row).not.toHaveAccessibleName(new RegExp(longState));
    expect(row).not.toHaveAccessibleName(/Verify native actions/);
  });

  it.each([
    {
      name: "blocker",
      summaryState: "ready" as const,
      summary: {
        blocked: true,
        blockedReason: "等待 API contract 確認",
      },
      label: "目前阻塞",
      content: "等待 API contract 確認",
    },
    {
      name: "awaiting summary",
      summaryState: "awaiting-summary" as const,
      summary: null,
      label: "建議下一步",
      content: "等待背景服務完成摘要",
    },
    {
      name: "no next step",
      summaryState: "ready" as const,
      summary: {
        blocked: false,
        blockedReason: null,
        nextSteps: [],
      },
      label: "建議下一步",
      content: "目前沒有可用的下一步",
    },
  ])("keeps the $name handoff in the primary row order", (candidate) => {
    const project = projectFixture();
    const latestSession = project.latestSession!;
    const nextSummary =
      candidate.summary === null
        ? null
        : {
            ...latestSession.summary!,
            ...candidate.summary,
          };
    const { container } = renderRow({
      ...project,
      summaryState: candidate.summaryState,
      latestSession: {
        ...latestSession,
        summary: nextSummary,
      },
    });

    const main = container.querySelector(".handoff-row-main");
    const brief = container.querySelector(".handoff-row-brief");
    const handoff = container.querySelector(".handoff-row-next");
    expect(main?.children[0]).toHaveClass("handoff-row-status");
    expect(main?.children[1]).toHaveClass("handoff-row-project");
    expect(main?.children[2]).toHaveClass("agent-usage-row");
    expect(main?.children[3]).toBe(brief);
    expect(brief?.children[1]).toBe(handoff);
    expect(main?.children[4]).toHaveClass("handoff-row-activity");
    expect(handoff?.querySelector("small")).toHaveTextContent(candidate.label);
    expect(handoff?.lastElementChild).toHaveTextContent(candidate.content);
  });
});

describe("ProjectRow async mutations", () => {
  it("keeps metadata drafts mounted and disables duplicate saves while pending", async () => {
    const request = deferred<boolean>();
    const onUpdate = vi.fn<
      ComponentProps<typeof ProjectRow>["onUpdate"]
    >(() => request.promise);
    const { container } = renderRow(projectFixture(), { onUpdate });
    openEditor();

    const name = screen.getByRole("textbox", { name: "名稱" });
    const client = screen.getByRole("textbox", { name: "客戶" });
    const save = screen.getByRole("button", { name: "儲存" });
    const form = container.querySelector(".handoff-row-editor");
    expect(form).not.toBeNull();

    fireEvent.change(name, { target: { value: "  Async Debrief  " } });
    fireEvent.change(client, { target: { value: "  Tenten  " } });
    fireEvent.submit(form!);
    fireEvent.submit(form!);

    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect(onUpdate).toHaveBeenCalledWith({
      name: "Async Debrief",
      client: "Tenten",
    });
    expect(form).toBeInTheDocument();
    expect(form).toHaveAttribute("aria-busy", "true");
    expect(name).toHaveValue("  Async Debrief  ");
    expect(client).toHaveValue("  Tenten  ");
    expect(name).toBeDisabled();
    expect(client).toBeDisabled();
    expect(save).toBeDisabled();

    await act(async () => {
      request.resolve(false);
      await request.promise;
    });
  });

  it("closes the editor only after a successful save and focuses the stable row", async () => {
    const request = deferred<boolean>();
    const onUpdate = vi.fn<
      ComponentProps<typeof ProjectRow>["onUpdate"]
    >(() => request.promise);
    const { container } = renderRow(projectFixture(), { onUpdate });
    const rowMain = container.querySelector<HTMLButtonElement>(
      ".handoff-row-main",
    );
    openEditor();

    const form = container.querySelector(".handoff-row-editor");
    fireEvent.submit(form!);
    expect(form).toBeInTheDocument();

    await act(async () => {
      request.resolve(true);
      await request.promise;
    });

    await waitFor(() => expect(form).not.toBeInTheDocument());
    expect(rowMain).toHaveFocus();
  });

  it.each([
    {
      outcome: "false result",
      settle: (request: Deferred<boolean>) => request.resolve(false),
    },
    {
      outcome: "rejection",
      settle: (request: Deferred<boolean>) =>
        request.reject(new Error("metadata write failed")),
    },
  ])(
    "retains metadata drafts and restores Save focus after a $outcome",
    async ({ settle }) => {
      const request = deferred<boolean>();
      const onUpdate = vi.fn<
        ComponentProps<typeof ProjectRow>["onUpdate"]
      >(() => request.promise);
      const { container } = renderRow(projectFixture(), { onUpdate });
      openEditor();

      const name = screen.getByRole("textbox", { name: "名稱" });
      const client = screen.getByRole("textbox", { name: "客戶" });
      const save = screen.getByRole("button", { name: "儲存" });
      const form = container.querySelector(".handoff-row-editor");
      fireEvent.change(name, { target: { value: "Draft name" } });
      fireEvent.change(client, { target: { value: "Draft client" } });
      fireEvent.submit(form!);

      await act(async () => {
        settle(request);
        await Promise.resolve();
      });

      await waitFor(() => expect(form).toHaveAttribute("aria-busy", "false"));
      expect(form).toBeInTheDocument();
      expect(name).toHaveValue("Draft name");
      expect(client).toHaveValue("Draft client");
      expect(name).toBeEnabled();
      expect(client).toBeEnabled();
      expect(save).toBeEnabled();
      expect(save).toHaveFocus();
    },
  );

  it("focuses the invalid name without dispatching a metadata write", () => {
    const onUpdate = vi.fn<
      ComponentProps<typeof ProjectRow>["onUpdate"]
    >(async () => true);
    const { container } = renderRow(projectFixture(), { onUpdate });
    openEditor();

    const name = screen.getByRole("textbox", { name: "名稱" });
    fireEvent.change(name, { target: { value: "   " } });
    fireEvent.submit(container.querySelector(".handoff-row-editor")!);

    expect(onUpdate).not.toHaveBeenCalled();
    expect(name).toHaveFocus();
  });

  it("disables only the busy acknowledge control and restores row focus", async () => {
    const request = deferred<boolean>();
    const onAcknowledge = vi.fn<() => Promise<boolean>>(
      () => request.promise,
    );
    const { container, rerenderRow } = renderRow(projectFixture(), {
      onAcknowledge,
    });
    openActions();
    const rowMain = container.querySelector<HTMLButtonElement>(
      ".handoff-row-main",
    );
    let acknowledge = screen.getByRole("button", {
      name: "標記已處理",
    });

    acknowledge.focus();
    fireEvent.click(acknowledge);
    rerenderRow({ acknowledgeBusy: true });
    openActions();
    acknowledge = screen.getByRole("button", {
      name: "標記已處理",
    });

    expect(onAcknowledge).toHaveBeenCalledTimes(1);
    expect(acknowledge).toBeDisabled();
    expect(acknowledge).toHaveAttribute("aria-busy", "true");
    expect(
      screen.getByRole("button", { name: "置頂專案" }),
    ).toBeEnabled();

    await act(async () => {
      request.resolve(true);
      await request.promise;
    });
    rerenderRow({ acknowledgeBusy: false });

    expect(rowMain).toHaveFocus();
    expect(acknowledge).not.toHaveAttribute("aria-busy");
  });
});

describe("ProjectRow action geometry and named applications", () => {
  it("closes an open action menu on Escape and restores summary focus", () => {
    const onNavigate = vi.fn();
    const onOpen = vi.fn();
    const { container } = renderRow(projectFixture(), {
      onNavigate,
      onOpen,
    });
    const menu = container.querySelector(".handoff-row-menu");
    const menuSummary = menu?.querySelector("summary");
    expect(menu).not.toBeNull();
    expect(menuSummary).not.toBeNull();

    fireEvent.click(menuSummary!);
    expect(menu).toHaveAttribute("open");
    menuSummary!.focus();
    fireEvent.keyDown(menuSummary!, { key: "Escape" });
    expect(menu).not.toHaveAttribute("open");
    expect(menuSummary).toHaveFocus();

    fireEvent.click(menuSummary!);
    const terminal = screen.getByRole("button", {
      name: "在 Terminal 開啟",
    });
    terminal.focus();
    fireEvent.keyDown(terminal, { key: "Escape" });
    expect(menu).not.toHaveAttribute("open");
    expect(menuSummary).toHaveFocus();
    expect(onNavigate).not.toHaveBeenCalled();
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("keeps the action menu in its own cell when inline edit opens", () => {
    const { container } = renderRow(projectFixture());
    const row = container.querySelector(".handoff-project-row");
    const main = container.querySelector(".handoff-row-main");
    const action = container.querySelector(".handoff-row-action");
    expect(row?.children[0]).toBe(main);
    expect(row?.children[1]).toBe(action);

    openActions();
    fireEvent.click(
      screen.getByRole("button", {
        name: "編輯名稱與客戶",
      }),
    );
    const editor = container.querySelector(".handoff-row-editor");
    expect(editor).not.toBeNull();
    expect(row?.children[1]).toBe(action);
    expect(row?.children[2]).toBe(editor);
  });

  it("deduplicates a detected VS Code editor and exposes Warp by actual name", () => {
    renderRow(projectFixture());
    openActions();

    expect(
      screen.getAllByRole("button", {
        name: "在 Visual Studio Code 開啟",
      }),
    ).toHaveLength(1);
    expect(
      screen.getByRole("button", { name: "在 Warp 開啟專案目錄" }),
    ).toBeEnabled();
    expect(
      screen.queryByRole("button", { name: /Editor/ }),
    ).not.toBeInTheDocument();
  });

  it("keeps unavailable applications visible with disabled explanations", () => {
    renderRow(projectFixture(), {
      applications: {
        visualStudioCode: false,
        warp: false,
        editor: null,
      },
    });
    openActions();

    expect(
      screen.getByRole("button", {
        name: "Visual Studio Code 未安裝",
      }),
    ).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Warp 未安裝" }),
    ).toBeDisabled();
  });

  it("keeps a configured Cursor action separate from explicit VS Code", () => {
    renderRow(projectFixture(), {
      applications: {
        visualStudioCode: true,
        warp: true,
        editor: {
          kind: "cursor",
          name: "Cursor",
          available: true,
        },
      },
    });
    openActions();

    expect(
      screen.getByRole("button", { name: "在 Cursor 開啟" }),
    ).toBeEnabled();
    expect(
      screen.getByRole("button", {
        name: "在 Visual Studio Code 開啟",
      }),
    ).toBeEnabled();
  });

  it("uses one enabled VS Code action when only its configured CLI is available", () => {
    renderRow(projectFixture(), {
      applications: {
        visualStudioCode: false,
        warp: false,
        editor: {
          kind: "visual-studio-code",
          name: "Visual Studio Code",
          available: true,
        },
      },
    });
    openActions();

    expect(
      screen.getAllByRole("button", {
        name: "在 Visual Studio Code 開啟",
      }),
    ).toHaveLength(1);
    expect(
      screen.getByRole("button", {
        name: "在 Visual Studio Code 開啟",
      }),
    ).toBeEnabled();
  });

  it("auto-focuses inline editor name input and cancels cleanly via Cancel button or Escape", () => {
    const onUpdate = vi.fn<ComponentProps<typeof ProjectRow>["onUpdate"]>(
      async () => true,
    );
    const { container } = renderRow(projectFixture(), { onUpdate });
    const summary = container.querySelector<HTMLElement>(
      ".handoff-row-menu > summary",
    )!;

    openEditor();
    const nameInput = screen.getByRole("textbox", { name: "名稱" });
    expect(nameInput).toHaveFocus();

    fireEvent.change(nameInput, { target: { value: "Unsaved draft" } });
    const escapeEvent = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    fireEvent(nameInput, escapeEvent);
    expect(escapeEvent.defaultPrevented).toBe(true);
    expect(container.querySelector(".handoff-row-editor")).toBeNull();
    expect(summary).toHaveFocus();
    expect(onUpdate).not.toHaveBeenCalled();

    // Reopen and verify draft was discarded, then cancel via Cancel button
    openEditor();
    expect(screen.getByRole("textbox", { name: "名稱" })).toHaveValue("debrief");
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(container.querySelector(".handoff-row-editor")).toBeNull();
    expect(summary).toHaveFocus();
  });

  it("closes the menu on outside pointerdown and restores summary focus after row menu actions", () => {
    const onCopyRecap = vi.fn();
    const { container } = renderRow(projectFixture(), { onCopyRecap });
    const row = container.querySelector(".handoff-project-row")!;
    const summary = container.querySelector<HTMLElement>(
      ".handoff-row-menu > summary",
    )!;

    fireEvent.click(summary);
    expect(row).toHaveAttribute("data-menu-open", "true");
    fireEvent.pointerDown(document.body);
    expect(row).not.toHaveAttribute("data-menu-open");

    fireEvent.click(summary);
    const copyButton = screen.getByRole("button", { name: "複製交接摘要" });
    copyButton.focus();
    fireEvent.click(copyButton);
    expect(onCopyRecap).toHaveBeenCalledOnce();
    expect(row).not.toHaveAttribute("data-menu-open");
    expect(summary).toHaveFocus();
  });
});

// @vitest-environment jsdom

import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  accountOverviewFixture,
  usageDashboardFixture,
} from "../test/fixtures";
import { UsageDashboard } from "./UsageDashboard";

describe("UsageDashboard", () => {
  it("renders aligned summary, daily trend, models, and explicit coverage", () => {
    render(
      <UsageDashboard
        snapshot={usageDashboardFixture()}
        error={null}
        refreshing={false}
        toolFilter="all"
        onRetry={vi.fn()}
      />,
    );

    expect(
      screen.getByLabelText("觀測 Token: 2,000,000 tokens"),
    ).toBeInTheDocument();
    expect(screen.getByText("gpt-5.6-sol")).toBeInTheDocument();
    expect(screen.getByText("claude-opus-4-1")).toBeInTheDocument();
    expect(screen.getByRole("note")).toHaveTextContent("5");
    expect(screen.getByRole("note")).toHaveTextContent("10");
    expect(
      screen.getByRole("list", { name: /最近 7 天的每日 token 工作量/ }),
    ).toBeInTheDocument();
  });

  it("shows the highest day first and moves to adjacent days without treating missing totals as zero", () => {
    render(<UsageDashboard snapshot={usageDashboardFixture()} error={null} refreshing={false} toolFilter="all" onRetry={vi.fn()} />);
    const bar = screen.getByRole("button", { name: /7月28日.*1,200,000/ });
    expect(bar).toHaveAttribute("aria-pressed", "true");
    const detail = document.querySelector(".usage-day-detail");
    expect(detail).toHaveTextContent("1,200,000 tokens");
    fireEvent.keyDown(bar, { key: "ArrowRight" });
    expect(detail).toHaveTextContent("800,000 tokens");
    fireEvent.keyDown(document.activeElement!, { key: "Home" });
    expect(detail).toHaveTextContent("查無當日用量");
    expect(detail).not.toHaveTextContent("0 tokens");
  });

  it("keeps tool and date controls aligned to every metric", () => {
    const snapshot = usageDashboardFixture({
      loadedAt: "2026-07-29T12:00:00.000Z",
      buckets: [
        ...usageDashboardFixture().buckets,
        {
          ...usageDashboardFixture().buckets[0]!,
          day: "2026-07-10",
          totalTokens: 9_000_000,
        },
      ],
    });
    const { rerender } = render(
      <UsageDashboard
        snapshot={snapshot}
        error={null}
        refreshing={false}
        toolFilter="codex"
        onRetry={vi.fn()}
      />,
    );

    expect(
      screen.getByLabelText("觀測 Token: 1,200,000 tokens"),
    ).toBeInTheDocument();
    expect(screen.queryByText("claude-opus-4-1")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "30 天" }));
    expect(
      screen.getByLabelText("觀測 Token: 10,200,000 tokens"),
    ).toBeInTheDocument();

    rerender(
      <UsageDashboard
        snapshot={snapshot}
        error={null}
        refreshing={false}
        toolFilter="claude-code"
        onRetry={vi.fn()}
      />,
    );
    expect(
      screen.getByLabelText("觀測 Token: 800,000 tokens"),
    ).toBeInTheDocument();
    expect(screen.queryByText("gpt-5.6-sol")).not.toBeInTheDocument();
  });

  it("shows source-labelled accounts, attributable activity, and tool filtering", () => {
    const accountSnapshot = accountOverviewFixture();
    const { rerender } = render(
      <UsageDashboard
        snapshot={usageDashboardFixture()}
        error={null}
        refreshing={false}
        accountSnapshot={accountSnapshot}
        accountError={null}
        accountRefreshing={false}
        toolFilter="all"
        onRetry={vi.fn()}
      />,
    );

    expect(
      screen.getByRole("heading", { name: "帳號與設定檔" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Codex Fixture")).toBeInTheDocument();
    expect(screen.getByText("設定檔：Work, Review")).toBeInTheDocument();
    expect(screen.getByText("456 個 requests")).toBeInTheDocument();
    expect(screen.getByText("使用中")).toBeInTheDocument();
    expect(screen.getByText("Claude Team")).toBeInTheDocument();
    expect(screen.getByText("沒有可歸屬的活動")).toBeInTheDocument();
    expect(screen.getByText("未歸屬的 CC Switch 活動")).toBeInTheDocument();
    expect(screen.getByText("32 個 requests")).toBeInTheDocument();

    rerender(
      <UsageDashboard
        snapshot={usageDashboardFixture()}
        error={null}
        refreshing={false}
        accountSnapshot={accountSnapshot}
        accountError={null}
        accountRefreshing={false}
        toolFilter="claude-code"
        onRetry={vi.fn()}
      />,
    );
    expect(screen.queryByText("Codex Fixture")).not.toBeInTheDocument();
    expect(screen.getByText("Claude Team")).toBeInTheDocument();
    expect(
      screen.queryByText("未歸屬的 CC Switch 活動"),
    ).not.toBeInTheDocument();
  });

  it("shows source-labelled cross-tool usage without inventing unavailable tokens", () => {
    const accountSnapshot = accountOverviewFixture();
    const { rerender } = render(
      <UsageDashboard
        snapshot={usageDashboardFixture()}
        error={null}
        refreshing={false}
        accountSnapshot={accountSnapshot}
        accountError={null}
        accountRefreshing={false}
        toolFilter="all"
        onRetry={vi.fn()}
      />,
    );

    expect(
      screen.getByRole("heading", { name: "跨工具本機用量" }),
    ).toBeInTheDocument();
    expect(screen.getByText("grok-4.6-build")).toBeInTheDocument();
    expect(
      screen.getByTitle("Grok：855,571,396 tokens"),
    ).toBeInTheDocument();
    expect(screen.getByText("1 / 72 sessions")).toBeInTheDocument();
    expect(screen.getByText("Meta Muse / Spark")).toBeInTheDocument();
    expect(screen.getByText("8 個對話 · 無 Token metadata")).toBeInTheDocument();
    expect(screen.getAllByText("Token metadata 不可用")).toHaveLength(1);

    rerender(
      <UsageDashboard
        snapshot={usageDashboardFixture()}
        error={null}
        refreshing={false}
        accountSnapshot={accountSnapshot}
        accountError={null}
        accountRefreshing={false}
        toolFilter="codex"
        onRetry={vi.fn()}
      />,
    );
    expect(screen.getByText("目前只顯示 Claude 或 Codex")).toBeInTheDocument();
    expect(screen.queryByText("grok-4.6-build")).not.toBeInTheDocument();
  });

  it("contains account loading, empty, partial, and error states", () => {
    const props = {
      snapshot: usageDashboardFixture(),
      error: null,
      refreshing: false,
      toolFilter: "all" as const,
      onRetry: vi.fn(),
    };
    const { rerender } = render(
      <UsageDashboard
        {...props}
        accountSnapshot={null}
        accountError={null}
        accountRefreshing
      />,
    );
    expect(
      screen.getByLabelText("正在載入本機帳號與設定檔"),
    ).toBeInTheDocument();

    rerender(
      <UsageDashboard
        {...props}
        accountSnapshot={accountOverviewFixture({ profiles: [] })}
        accountError={null}
        accountRefreshing={false}
      />,
    );
    expect(screen.getByText("尚未找到本機帳號")).toBeInTheDocument();

    rerender(
      <UsageDashboard
        {...props}
        accountSnapshot={accountOverviewFixture({
          sourceStatus: {
            nativeCodex: "unreadable",
            nativeClaude: "available",
            ccSwitch: "missing",
            ccSwitchSchemaVersion: null,
          },
        })}
        accountError={null}
        accountRefreshing={false}
      />,
    );
    expect(
      screen.getByText("僅顯示本機登入 · 未偵測到 CC Switch 資料"),
    ).toBeInTheDocument();
    expect(screen.getByText("部分本機登入資料無法讀取。")).toBeInTheDocument();

    rerender(
      <UsageDashboard
        {...props}
        accountSnapshot={null}
        accountError="raw source error"
        accountRefreshing={false}
      />,
    );
    expect(screen.queryByText("raw source error")).not.toBeInTheDocument();
    expect(screen.getByText("帳號來源暫時無法讀取")).toBeInTheDocument();
  });

  it("keeps Antigravity activity visible when its Agent filter is selected", () => {
    render(
      <UsageDashboard
        snapshot={usageDashboardFixture()}
        error={null}
        refreshing={false}
        accountSnapshot={accountOverviewFixture()}
        toolFilter="antigravity"
        onRetry={vi.fn()}
      />,
    );

    expect(screen.getByText("Gemini Antigravity")).toBeInTheDocument();
    expect(screen.getByText("8 個對話 · 無 Token metadata")).toBeInTheDocument();
    expect(screen.queryByText("grok-4.6-build")).not.toBeInTheDocument();
    expect(screen.queryByText("目前只顯示 Claude 或 Codex")).not.toBeInTheDocument();
  });

  it.each(["loading", "error", "unsupported"] as const)(
    "keeps independent local tool evidence visible while the session index is %s",
    (state) => {
      render(
        <UsageDashboard
          snapshot={state === "unsupported"
            ? usageDashboardFixture({ supported: false, buckets: [] })
            : null}
          error={state === "error" ? "index unavailable" : null}
          refreshing={state === "loading"}
          accountSnapshot={accountOverviewFixture()}
          toolFilter="all"
          onRetry={vi.fn()}
        />,
      );

      expect(screen.getByText("Meta Muse / Spark")).toBeInTheDocument();
      expect(screen.getByTitle("Grok：855,571,396 tokens")).toBeInTheDocument();
      expect(screen.getByText("DeepSeek Harness")).toBeInTheDocument();
      expect(screen.getByText("Gemini Antigravity")).toBeInTheDocument();
    },
  );

  it("covers loading, unsupported, empty, missing totals, and error states", () => {
    const retry = vi.fn();
    const { rerender } = render(
      <UsageDashboard
        snapshot={null}
        error={null}
        refreshing
        toolFilter="all"
        onRetry={retry}
      />,
    );
    expect(screen.getByLabelText("正在載入用量總覽")).toHaveAttribute(
      "aria-busy",
      "true",
    );

    rerender(
      <UsageDashboard
        snapshot={usageDashboardFixture({ supported: false, buckets: [] })}
        error={null}
        refreshing={false}
        toolFilter="all"
        onRetry={retry}
      />,
    );
    expect(screen.getByText("目前的索引不支援用量總覽")).toBeInTheDocument();

    rerender(
      <UsageDashboard
        snapshot={usageDashboardFixture({ buckets: [] })}
        error={null}
        refreshing={false}
        toolFilter="all"
        onRetry={retry}
      />,
    );
    expect(screen.getByText("這段期間沒有 session")).toBeInTheDocument();

    rerender(
      <UsageDashboard
        snapshot={usageDashboardFixture({
          buckets: [{
            ...usageDashboardFixture().buckets[0]!,
            observedSessions: 0,
            knownTotalSessions: 0,
            completeSessions: 0,
            totalTokens: 0,
          }],
        })}
        error={null}
        refreshing={false}
        toolFilter="all"
        onRetry={retry}
      />,
    );
    expect(screen.getByText("Session 尚無 token metadata")).toBeInTheDocument();

    rerender(
      <UsageDashboard
        snapshot={null}
        error="database locked"
        refreshing={false}
        toolFilter="all"
        onRetry={retry}
      />,
    );
    expect(screen.queryByText("database locked")).not.toBeInTheDocument();
    expect(
      screen.getByText(/本機用量索引暫時無法讀取/),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "再試一次" }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("avoids contradictory empty banner for Antigravity CLI and never attributes non-Claude buckets to Claude", () => {
    const snapshotWithAntigravity = usageDashboardFixture({
      buckets: [
        ...usageDashboardFixture().buckets,
        {
          day: "2026-07-29",
          tool: "antigravity",
          model: "gemini-3-pro",
          indexedSessions: 2,
          observedSessions: 2,
          knownTotalSessions: 2,
          completeSessions: 2,
          partialSessions: 0,
          totalTokens: 500_000,
          inputTokens: 400_000,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          outputTokens: 100_000,
          reasoningOutputTokens: 0,
        },
      ],
    });

    // When Antigravity has no indexed token buckets, show honest notice rather than "這段期間沒有 session"
    const { rerender } = render(
      <UsageDashboard
        snapshot={usageDashboardFixture()}
        error={null}
        refreshing={false}
        accountSnapshot={accountOverviewFixture()}
        toolFilter="antigravity"
        onRetry={vi.fn()}
      />,
    );
    expect(screen.queryByText("這段期間沒有 session")).not.toBeInTheDocument();
    expect(
      screen.getByText("Antigravity CLI 活動顯示於下方跨工具區塊"),
    ).toBeInTheDocument();
    expect(screen.getByText("Gemini Antigravity")).toBeInTheDocument();

    // When an Antigravity bucket exists in snapshot, it renders its own bar series, legend entry, and aria breakdown without bleeding into Claude
    rerender(
      <UsageDashboard
        snapshot={snapshotWithAntigravity}
        error={null}
        refreshing={false}
        accountSnapshot={accountOverviewFixture()}
        toolFilter="all"
        onRetry={vi.fn()}
      />,
    );
    const july29Bar = screen.getByLabelText(/7月29日.*總計 1,300,000 tokens/);
    expect(july29Bar).toHaveAttribute(
      "aria-label",
      expect.stringContaining("Antigravity CLI 500,000"),
    );
    expect(july29Bar).toHaveAttribute(
      "aria-label",
      expect.stringContaining("Claude 800,000"),
    );
    expect(
      july29Bar.querySelector('span[data-tool="antigravity"]'),
    ).not.toBeNull();
    expect(screen.getByText("gemini-3-pro")).toBeInTheDocument();
  });

  it("displays secondary per-event model buckets (e.g. subagent models) in Top Models without double-counting sessions", () => {
    const snapshot = usageDashboardFixture({
      buckets: [
        ...usageDashboardFixture().buckets,
        {
          day: "2026-07-29",
          tool: "claude-code",
          model: "claude-sonnet-5-5",
          indexedSessions: 0,
          observedSessions: 0,
          knownTotalSessions: 0,
          completeSessions: 0,
          partialSessions: 0,
          totalTokens: 500_000,
          inputTokens: 450_000,
          cacheReadInputTokens: 400_000,
          cacheCreationInputTokens: 20_000,
          outputTokens: 50_000,
          reasoningOutputTokens: 0,
        },
      ],
    });
    render(
      <UsageDashboard
        snapshot={snapshot}
        error={null}
        refreshing={false}
        toolFilter="all"
        onRetry={vi.fn()}
      />,
    );
    expect(
      screen.getByLabelText("觀測 Token: 2,500,000 tokens"),
    ).toBeInTheDocument();
    expect(
      screen.getByLabelText("有用量紀錄的對話: 已索引 10 段對話，其中 5 段有 Token 總量"),
    ).toBeInTheDocument();
    expect(screen.getByText("claude-sonnet-5-5")).toBeInTheDocument();
  });

  it("keeps a single section root and persistent account sections with working retry buttons", () => {
    const onRetry = vi.fn();
    const onRetryAccounts = vi.fn();
    const { container, rerender } = render(
      <UsageDashboard
        snapshot={null}
        error={null}
        refreshing
        accountSnapshot={accountOverviewFixture()}
        toolFilter="all"
        onRetry={onRetry}
        onRetryAccounts={onRetryAccounts}
      />,
    );
    const rootSection = container.querySelector("section.usage-dashboard");
    const localSection = container.querySelector(".usage-local-tool-panel");
    const accountSection = container.querySelector(
      ".usage-account-panel:not(.usage-local-tool-panel)",
    );
    expect(rootSection).not.toBeNull();
    expect(localSection).not.toBeNull();
    expect(accountSection).not.toBeNull();

    // Transition to error state -> same root & local/account section nodes stay mounted
    rerender(
      <UsageDashboard
        snapshot={null}
        error="db unavailable"
        refreshing={false}
        accountSnapshot={null}
        accountError="accounts unavailable"
        toolFilter="all"
        onRetry={onRetry}
        onRetryAccounts={onRetryAccounts}
      />,
    );
    expect(container.querySelector("section.usage-dashboard")).toBe(rootSection);
    expect(container.querySelector(".usage-local-tool-panel")).toBe(localSection);
    expect(
      container.querySelector(
        ".usage-account-panel:not(.usage-local-tool-panel)",
      ),
    ).toBe(accountSection);

    const retryButtons = screen.getAllByRole("button", { name: "再試一次" });
    expect(retryButtons).toHaveLength(3);
    fireEvent.click(retryButtons[0]!);
    expect(onRetry).toHaveBeenCalledTimes(1);
    fireEvent.click(retryButtons[1]!);
    fireEvent.click(retryButtons[2]!);
    expect(onRetryAccounts).toHaveBeenCalledTimes(2);
  });
});

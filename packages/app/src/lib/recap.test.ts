import { describe, expect, it } from "vitest";
import { projectFixture } from "../test/fixtures";
import {
  buildRecap,
  buildSessionRecap,
  selectRecapSession,
} from "./recap";

describe("buildRecap", () => {
  it("renders the exact DESIGN section order and continuation guard", () => {
    const recap = buildRecap(projectFixture());

    expect(recap).toContain("# Recap — debrief (Internal)");
    expect(recap.indexOf("## State")).toBeLessThan(
      recap.indexOf("## Decisions made"),
    );
    expect(recap.indexOf("## Decisions made")).toBeLessThan(
      recap.indexOf("## Open items"),
    );
    expect(recap).toContain("- packages/app/src/App.tsx");
    expect(recap).toContain(
      "Continue from here. Verify the open items above before starting new work.",
    );
  });

  it("exports only the latest assistant outcome from a polluted rules fallback", () => {
    const project = projectFixture();
    project.latestSession!.summary = {
      ...project.latestSession!.summary!,
      model: "rules-fallback",
      stateSummary: [
        "Git phase-4/runtime-fix; dirty; last commit test: fixture",
        "developer: Do not expose this internal envelope.",
        "<environment_context><cwd>/private/worktree</cwd></environment_context>",
        "user: Continue.",
        "assistant: ## Verified outcome",
        "",
        "Preserve the real Agent result and fenced code.",
        "",
        "```ts",
        "const ready = true;",
        "```",
        "",
        "<oai-mem-citation>",
        "<citation_entries>transport only</citation_entries>",
        "</oai-mem-citation>",
      ].join("\n"),
    };

    const recap = buildRecap(project);

    expect(recap).toContain("## Verified outcome");
    expect(recap).toContain("```ts\nconst ready = true;\n```");
    expect(recap).not.toContain("developer:");
    expect(recap).not.toContain("<environment_context>");
    expect(recap).not.toContain("<oai-mem-citation>");
    expect(recap).not.toContain("user: Continue.");
  });

  it("uses a readable recap fallback when no assistant outcome remains", () => {
    const project = projectFixture();
    project.latestSession!.summary = {
      ...project.latestSession!.summary!,
      model: "rules-fallback",
      stateSummary: [
        "developer: Internal envelope.",
        "user: Continue.",
        "assistant:",
        "<oai-mem-citation>transport</oai-mem-citation>",
      ].join("\n"),
    };

    const recap = buildRecap(project);

    expect(recap).toContain(
      "Structured summary unavailable. Review the original conversation.",
    );
    expect(recap).not.toContain("Internal envelope");
  });

  it("keeps gateway summary text verbatim", () => {
    const project = projectFixture();
    const gatewaySummary = [
      "developer: Agent-authored gateway example",
      "<oai-mem-citation>verbatim gateway text</oai-mem-citation>",
      "```bash",
      "pnpm test",
      "```",
    ].join("\n");
    project.latestSession!.summary = {
      ...project.latestSession!.summary!,
      model: "deepseek-chat",
      stateSummary: gatewaySummary,
    };

    expect(buildRecap(project)).toContain(gatewaySummary);
  });

  it("selects the newest summarized session when the latest is pending", () => {
    const project = projectFixture();
    const ready = project.latestSession!;
    const latestPending = {
      ...ready,
      id: 11,
      endedAt: "2026-07-30T12:00:00.000Z",
      summary: null,
    };
    const newestReady = {
      ...ready,
      id: 10,
      summary: {
        ...ready.summary!,
        stateSummary: "Newest complete handoff",
      },
    };
    const olderReady = {
      ...ready,
      id: 9,
      summary: {
        ...ready.summary!,
        id: 19,
        sessionId: 9,
        stateSummary: "Older complete handoff",
      },
    };

    const selected = selectRecapSession([
      latestPending,
      newestReady,
      olderReady,
    ]);
    const recap = buildRecap(project, [
      latestPending,
      newestReady,
      olderReady,
    ]);

    expect(selected?.id).toBe(newestReady.id);
    expect(recap).toContain("Newest complete handoff");
    expect(recap).not.toContain("Older complete handoff");
    expect(recap).toContain(`Last session: ${newestReady.endedAt}`);
  });

  it("keeps the pending fallback when every session is pending", () => {
    const project = projectFixture();
    const newestPending = {
      ...project.latestSession!,
      id: 12,
      endedAt: "2026-07-31T12:00:00.000Z",
      summary: null,
    };
    const olderPending = {
      ...newestPending,
      id: 11,
      endedAt: "2026-07-30T12:00:00.000Z",
    };

    const recap = buildRecap(project, [newestPending, olderPending]);

    expect(selectRecapSession([newestPending, olderPending])?.id).toBe(12);
    expect(recap).toContain(`Last session: ${newestPending.endedAt}`);
    expect(recap).toContain(
      "The local index is available; the final summary is still pending.",
    );
  });

  it("preserves Unknown and None fallbacks when there are no sessions", () => {
    const project = projectFixture({ latestSession: null });

    const recap = buildRecap(project, []);

    expect(selectRecapSession([])).toBeNull();
    expect(recap).toContain("Last session: Unknown · Unknown · branch Unknown");
    expect(recap).toContain("## Decisions made\n- None");
  });

  it("sanitizes a selected older rules fallback before export", () => {
    const project = projectFixture();
    const latestPending = {
      ...project.latestSession!,
      id: 11,
      summary: null,
    };
    const rulesReady = {
      ...project.latestSession!,
      id: 10,
      summary: {
        ...project.latestSession!.summary!,
        model: "rules-fallback",
        stateSummary: [
          "developer: hidden transport",
          "assistant: Safe older handoff",
          "<oai-mem-citation>hidden</oai-mem-citation>",
        ].join("\n"),
      },
    };

    const recap = buildRecap(project, [latestPending, rulesReady]);

    expect(recap).toContain("Safe older handoff");
    expect(recap).not.toContain("developer:");
    expect(recap).not.toContain("oai-mem-citation");
  });

  it("builds an exact older session recap without selecting a newer handoff", () => {
    const project = projectFixture();
    const newerReady = {
      ...project.latestSession!,
      summary: {
        ...project.latestSession!.summary!,
        stateSummary: "NEWER_PROJECT_HANDOFF_MUST_STAY_OUT",
      },
    };
    const olderReady = {
      ...project.latestSession!,
      id: 9,
      endedAt: "2026-07-28T12:00:00.000Z",
      gitBranch: "fix/exact-older-session",
      summary: {
        ...project.latestSession!.summary!,
        id: 19,
        sessionId: 9,
        stateSummary: "EXACT_OLDER_SESSION_HANDOFF",
      },
    };
    const recap = buildSessionRecap(
      { ...project, latestSession: newerReady },
      olderReady,
    );

    expect(recap).toContain("EXACT_OLDER_SESSION_HANDOFF");
    expect(recap).toContain("Last session: 2026-07-28T12:00:00.000Z");
    expect(recap).toContain("branch fix/exact-older-session");
    expect(recap).not.toContain("NEWER_PROJECT_HANDOFF_MUST_STAY_OUT");
  });

  it("keeps the exact pending fallback even when the project has a newer ready session", () => {
    const project = projectFixture();
    const olderPending = {
      ...project.latestSession!,
      id: 8,
      endedAt: "2026-07-27T12:00:00.000Z",
      summary: null,
    };
    const recap = buildSessionRecap(project, olderPending);

    expect(recap).toContain("Last session: 2026-07-27T12:00:00.000Z");
    expect(recap).toContain(
      "The local index is available; the final summary is still pending.",
    );
    expect(recap).not.toContain(
      project.latestSession!.summary!.stateSummary,
    );
  });

  it("sanitizes the exact rules fallback without consulting another session", () => {
    const project = projectFixture();
    const exactRulesSession = {
      ...project.latestSession!,
      id: 7,
      summary: {
        ...project.latestSession!.summary!,
        id: 17,
        sessionId: 7,
        model: "rules-fallback",
        stateSummary: [
          "developer: hidden exact-session transport",
          "assistant: Safe exact-session result",
          "<oai-mem-citation>hidden</oai-mem-citation>",
        ].join("\n"),
      },
    };
    const recap = buildSessionRecap(project, exactRulesSession);

    expect(recap).toContain("Safe exact-session result");
    expect(recap).not.toContain("hidden exact-session transport");
    expect(recap).not.toContain("oai-mem-citation");
  });
});

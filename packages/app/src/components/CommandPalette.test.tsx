// @vitest-environment jsdom

import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { projectFixture, renamedFolderProjectFixture } from "../test/fixtures";
import type { Project, Summary } from "../types";
import { CommandPalette } from "./CommandPalette";

describe("CommandPalette search", () => {
  it("finds a phrase that exists only in a summary decision", () => {
    renderPalette([
      projectWithSummary("alpha", {
        decisions: ["Adopt the reverse cursor for earlier turns"],
      }),
      projectWithSummary("beta", { decisions: ["Unrelated"] }),
    ]);

    typeQuery("reverse cursor");

    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(1);
    expect(options[0]).toHaveTextContent("alpha");
    expect(within(options[0]!).getByText("reverse cursor")).toBeTruthy();
  });

  it("previews the full block and marks every occurrence in it", () => {
    const block =
      "zephyr at the start, then a long middle section, and zephyr at the end";
    renderPalette([projectWithSummary("alpha", { decisions: [block] })]);

    typeQuery("zephyr");

    const preview = document.querySelector(".command-preview-block");
    expect(preview?.textContent).toBe(block);
    expect(preview?.querySelectorAll("mark")).toHaveLength(2);
  });

  it("reports the project's other matching fields", () => {
    renderPalette([
      projectWithSummary("shared", {
        decisions: ["a shared decision"],
        blockedReason: "a shared blocker",
      }),
    ]);

    typeQuery("shared");

    const more = document.querySelector(".command-preview-more");
    expect(more).toBeTruthy();
    expect(more?.querySelectorAll("li").length).toBeGreaterThanOrEqual(1);
  });

  it("names the searched scope when nothing matches", () => {
    renderPalette([projectWithSummary("alpha", {})]);

    typeQuery("absent-phrase");

    expect(document.querySelector(".command-empty")?.textContent).toContain(
      "absent-phrase",
    );
    expect(screen.queryAllByRole("option")).toHaveLength(0);
  });

  it("states the coverage boundary so the search never looks exhaustive", () => {
    renderPalette([projectWithSummary("alpha", {})]);

    const coverage = document.querySelector(".command-coverage");
    expect(coverage?.textContent).toBeTruthy();
    // Whatever the active locale, the note must not be an empty placeholder.
    expect(coverage?.textContent).not.toBe("command.coverage");
  });

  it("moves the preview with the active option without opening a project", () => {
    const onProject = vi.fn();
    renderPalette(
      [
        projectWithSummary("alpha", { decisions: ["zephyr alpha"] }),
        projectWithSummary("beta", { decisions: ["zephyr beta"] }),
      ],
      { onProject },
    );

    typeQuery("zephyr");
    const input = screen.getByRole("combobox");
    fireEvent.keyDown(input, { key: "ArrowDown" });

    expect(document.querySelector(".command-preview-block")?.textContent).toBe(
      "zephyr beta",
    );
    expect(onProject).not.toHaveBeenCalled();
  });

  it("opens the active project on Enter", () => {
    const onProject = vi.fn();
    renderPalette([projectWithSummary("alpha", { decisions: ["zephyr"] })], {
      onProject,
    });

    typeQuery("zephyr");
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });

    expect(onProject).toHaveBeenCalledTimes(1);
    expect(onProject.mock.calls[0]?.[0]).toMatchObject({ name: "alpha" });
  });

  it("ranks a real content match above a page that only matches its description", () => {
    // The localized Usage page description mentions "token"; a project whose
    // decision contains it is the stronger result.
    renderPalette([
      projectWithSummary("alpha", { decisions: ["a token decision"] }),
    ]);

    typeQuery("token");

    const options = screen.getAllByRole("option");
    expect(options[0]).toHaveTextContent("alpha");
    expect(document.querySelector(".command-preview-block")?.textContent).toBe(
      "a token decision",
    );
  });

  it("keeps the existing page-and-project listing for an empty query", () => {
    renderPalette([projectWithSummary("alpha", {})]);

    expect(screen.getAllByRole("option").length).toBeGreaterThan(1);
    expect(document.querySelector(".command-preview-hint")).toBeTruthy();
    expect(document.querySelector(".command-preview-block")).toBeNull();
  });

  it("finds a renamed project by folder tokens in any order and marks every token", () => {
    renderPalette([
      renamedFolderProjectFixture(),
      projectWithSummary("beta", {
        decisions: ["Ship the hero first; the hero ships before pricing"],
      }),
    ]);

    typeQuery("acme 07-17");

    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(1);
    expect(options[0]).toHaveTextContent("ACME website revamp");
    expect(
      options[0]?.querySelector(".command-result-field")?.textContent,
    ).toBe("資料夾");
    // The option row marks every token, not only the first.
    expect(
      Array.from(
        options[0]?.querySelectorAll(".command-result-snippet mark") ?? [],
      ).map((mark) => mark.textContent),
    ).toEqual(["07-17", "ACME"]);
    const preview = document.querySelector(".command-preview-block");
    expect(preview?.textContent).toBe("07-17-ACME-2311-website-revamp");
    expect(
      Array.from(preview?.querySelectorAll("mark") ?? []).map(
        (mark) => mark.textContent,
      ),
    ).toEqual(["07-17", "ACME"]);
    // So does every "more matching fields" entry (path holds both tokens).
    const moreEntry = document.querySelector(".command-preview-more li");
    expect(moreEntry?.textContent).toContain("07-17-ACME-2311-website-revamp");
    expect(
      Array.from(moreEntry?.querySelectorAll("mark") ?? []).map(
        (mark) => mark.textContent,
      ),
    ).toEqual(["07-17", "ACME"]);

    // Every occurrence of every token is marked in the preview block.
    typeQuery("ship hero");
    expect(screen.getAllByRole("option")).toHaveLength(1);
    expect(
      Array.from(
        document.querySelectorAll(".command-preview-block mark"),
      ).map((mark) => mark.textContent),
    ).toEqual(["Ship", "hero", "hero", "ship"]);

    typeQuery("acme zzz");
    expect(screen.queryAllByRole("option")).toHaveLength(0);
  });

  it("finds a page command with two tokens in any order", () => {
    renderPalette([projectWithSummary("alpha", {})]);

    typeQuery("總覽 接手");

    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(1);
    expect(options[0]).toHaveTextContent("接手總覽");
  });

  it("describes the active option with the preview region", () => {
    renderPalette([projectWithSummary("alpha", { decisions: ["zephyr"] })]);

    typeQuery("zephyr");
    const option = screen.getAllByRole("option")[0];
    const previewId = option?.getAttribute("aria-describedby");

    expect(previewId).toBeTruthy();
    expect(document.getElementById(previewId!)).toBeTruthy();
  });

  it("scrolls keyboard-selected options into view and uses mouseEnter rather than mouseMove", () => {
    renderPalette([
      projectWithSummary("alpha", { decisions: ["shared needle"] }),
      projectWithSummary("beta", { decisions: ["shared needle"] }),
    ]);

    typeQuery("shared needle");
    const options = screen.getAllByRole("option");
    const scrollIntoView = vi.fn();
    options[1]!.scrollIntoView = scrollIntoView;

    fireEvent.keyDown(screen.getByRole("combobox"), { key: "ArrowDown" });
    expect(options[1]).toHaveAttribute("data-active", "true");
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });

    // mouseMove must NOT steal activeIndex back to option 0
    fireEvent.mouseMove(options[0]!);
    expect(options[1]).toHaveAttribute("data-active", "true");

    // mouseEnter updates activeIndex
    fireEvent.mouseEnter(options[0]!);
    expect(options[0]).toHaveAttribute("data-active", "true");
  });
});

function renderPalette(
  projects: Project[],
  overrides: Partial<{
    onClose(): void;
    onPage(): void;
    onProject(project: Project): void;
  }> = {},
) {
  return render(
    <CommandPalette
      projects={projects}
      onClose={overrides.onClose ?? vi.fn()}
      onPage={overrides.onPage ?? vi.fn()}
      onProject={overrides.onProject ?? vi.fn()}
    />,
  );
}

function typeQuery(value: string) {
  fireEvent.change(screen.getByRole("combobox"), { target: { value } });
}

let nextProjectId = 0;

function projectWithSummary(
  name: string,
  summaryOverrides: Partial<Summary>,
): Project {
  nextProjectId += 1;
  const base = projectFixture({ name, id: nextProjectId });
  const session = base.latestSession;
  if (!session?.summary) return base;
  return {
    ...base,
    name,
    latestSession: {
      ...session,
      summary: {
        ...session.summary,
        stateSummary: "",
        openItems: [],
        nextSteps: [],
        decisions: [],
        keyFiles: [],
        blockedReason: null,
        ...summaryOverrides,
      },
    },
  };
}

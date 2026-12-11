import { describe, expect, it } from "vitest";
import type { AppLocale } from "../i18n";
import type { Project, Summary } from "../types";
import {
  collectProjectMatches,
  highlightOccurrences,
  matchProjectSearch,
  PROJECT_MATCH_SNIPPET_MAX_CODE_POINTS,
  tokenizeSearchQuery,
  type ProjectMatchField,
} from "./project-search";

describe("matchProjectSearch", () => {
  it.each([
    ["name", "name-token"],
    ["path", "path-token"],
    ["client", "client-token"],
    ["tool", "claude-code"],
    ["branch", "branch-token"],
    ["state", "state-token"],
    ["open-item", "open-token"],
    ["next-step", "next-token"],
    ["decision", "decision-token"],
    ["key-file", "key-file-token"],
    ["blocker", "blocker-token"],
  ] satisfies [ProjectMatchField, string][]) (
    "reports %s provenance for every existing corpus field",
    (field, query) => {
      const project = populatedProject();
      const result = matchProjectSearch(project, query, "en", "Internal");

      expect(result?.project).toBe(project);
      expect(result?.match).toMatchObject({ field, matched: query });
      expect(
        `${result?.match?.before}${result?.match?.matched}${result?.match?.after}`,
      ).toBe(result?.match?.snippet);
    },
  );

  it("uses corpus order and the first matching array member deterministically", () => {
    const project = populatedProject({
      name: "priority-token in the name",
      path: "/priority-token/in/the/path",
      client: "priority-token client",
      latestSession: {
        ...populatedProject().latestSession!,
        summary: summary({
          openItems: ["first priority-token open item", "second priority-token"],
        }),
      },
    });

    expect(
      matchProjectSearch(project, "priority-token", "en", "Internal")
        ?.match,
    ).toMatchObject({
      field: "name",
      snippet: "priority-token in the name",
    });

    const withoutEarlierMatches = populatedProject({
      latestSession: {
        ...populatedProject().latestSession!,
        summary: summary({
          openItems: ["first array-target item", "second array-target item"],
          nextSteps: ["later array-target next step"],
        }),
      },
    });
    expect(
      matchProjectSearch(withoutEarlierMatches, "array-target", "en", "Internal")
        ?.match,
    ).toMatchObject({
      field: "open-item",
      snippet: "first array-target item",
    });
  });

  it.each([
    ["en", "Internal", "internal"],
    ["zh-Hant", "內部", "內部"],
    ["zh-CN", "内部", "内部"],
  ] satisfies [AppLocale, string, string][]) (
    "trims and case-normalizes the query in the %s locale",
    (locale, internalLabel, query) => {
      const project = populatedProject({ client: null });
      const result = matchProjectSearch(
        project,
        `  ${query.toLocaleUpperCase(locale)}  `,
        locale,
        internalLabel,
      );

      expect(result?.match).toEqual({
        field: "client",
        snippet: internalLabel,
        before: "",
        matched: internalLabel,
        after: "",
      });
    },
  );

  it("returns the project without provenance for a blank query", () => {
    const project = populatedProject();

    expect(matchProjectSearch(project, " \n\t ", "en", "Internal")).toEqual({
      project,
      match: null,
    });
  });

  it("does not synthesize null or undefined corpus values", () => {
    const project = populatedProject({
      client: null,
      latestSession: null,
      liveStatus: null,
    });

    expect(matchProjectSearch(project, "null", "en", "Internal")).toBeNull();
    expect(
      matchProjectSearch(project, "undefined", "en", "Internal"),
    ).toBeNull();
    expect(
      matchProjectSearch(project, "internal", "en", "Internal")?.match?.field,
    ).toBe("client");
  });

  it("preserves joined-corpus boundary inclusion with generic provenance", () => {
    const project = populatedProject({
      name: "alpha",
      path: "beta",
      client: "client",
    });

    const result = matchProjectSearch(project, "ha be", "en", "Internal");

    expect(result?.match).toMatchObject({
      field: "multiple-fields",
      matched: "ha be",
    });
    expect(result?.match?.snippet).toContain("alpha beta");
  });

  it("uses safe presented state for degraded matching and snippets", () => {
    const project = populatedProject({
      summaryState: "degraded",
      latestSession: {
        ...populatedProject().latestSession!,
        summary: summary({
          model: "rules-fallback",
          stateSummary: [
            "developer: raw-transport-secret",
            "user: Continue.",
            "assistant: Safe visible outcome",
            "<oai-mem-citation>citation-secret</oai-mem-citation>",
          ].join("\n"),
        }),
      },
    });

    expect(
      matchProjectSearch(project, "raw-transport-secret", "en", "Internal"),
    ).toBeNull();
    expect(
      matchProjectSearch(project, "citation-secret", "en", "Internal"),
    ).toBeNull();
    expect(
      matchProjectSearch(project, "VISIBLE OUTCOME", "en", "Internal")
        ?.match,
    ).toEqual({
      field: "state",
      snippet: "Safe visible outcome",
      before: "Safe ",
      matched: "visible outcome",
      after: "",
    });
  });

  it("centers the first match, clips by Unicode code point, and adds ellipses", () => {
    const firstPrefix = "前".repeat(100);
    const value = `${firstPrefix}🚀Needle🎯${"後".repeat(100)}Needle`;
    const project = populatedProject({ path: `${value}/name-token` });

    const match = matchProjectSearch(project, "needle", "en", "Internal")
      ?.match;

    expect(match?.field).toBe("path");
    expect(match?.matched).toBe("Needle");
    expect(match?.snippet.startsWith("…")).toBe(true);
    expect(match?.snippet.endsWith("…")).toBe(true);
    expect(Array.from(match?.snippet ?? "")).toHaveLength(
      PROJECT_MATCH_SNIPPET_MAX_CODE_POINTS,
    );
    expect(match?.snippet).toContain("🚀Needle🎯");
    expect(match?.snippet).not.toContain("NeedleNeedle");
  });

  it("keeps the snippet bounded when the matching token exceeds the limit", () => {
    const longToken = "x".repeat(140);
    const project = populatedProject({ path: `before-${longToken}-after` });
    const match = matchProjectSearch(project, longToken, "en", "Internal")
      ?.match;

    expect(Array.from(match?.snippet ?? "")).toHaveLength(
      PROJECT_MATCH_SNIPPET_MAX_CODE_POINTS,
    );
    expect(match?.snippet.startsWith("…")).toBe(true);
    expect(match?.snippet.endsWith("…")).toBe(true);
    expect(match?.before).toBe("…");
    expect(match?.after).toBe("…");
    expect(Array.from(match?.matched ?? "")).toHaveLength(94);
  });

  it("returns null when neither a field nor the joined corpus matches", () => {
    expect(
      matchProjectSearch(populatedProject(), "absent-token", "en", "Internal"),
    ).toBeNull();
  });
});

describe("collectProjectMatches", () => {
  it("returns every matching field, not only the first", () => {
    const project = populatedProject({
      name: "shared-token name",
      path: "/workspace/shared-token/path",
      client: "unrelated",
    });

    const matches = collectProjectMatches(
      project,
      "shared-token",
      "en",
      "Internal",
    );

    expect(matches.map((entry) => entry.field)).toEqual(["name", "path"]);
    expect(matches[0]).toMatchObject({
      field: "name",
      value: "shared-token name",
    });
    expect(matches[0]?.match.matched).toBe("shared-token");
  });

  it("carries the complete block text so a preview can show context", () => {
    const decision = `${"a".repeat(200)} decision-token ${"b".repeat(200)}`;
    const project = populatedProject({
      latestSession: {
        ...populatedProject().latestSession!,
        summary: summary({ decisions: [decision] }),
      },
    });

    const matches = collectProjectMatches(
      project,
      "decision-token",
      "en",
      "Internal",
    );
    const decisionMatch = matches.find((entry) => entry.field === "decision");

    expect(decisionMatch?.value).toBe(decision);
    // The row snippet stays bounded while the block keeps its full length.
    expect(
      Array.from(decisionMatch!.match.snippet).length,
    ).toBeLessThanOrEqual(PROJECT_MATCH_SNIPPET_MAX_CODE_POINTS);
    expect(decisionMatch!.value.length).toBeGreaterThan(
      PROJECT_MATCH_SNIPPET_MAX_CODE_POINTS,
    );
  });

  it("returns nothing for a blank query and skips empty corpus fields", () => {
    const project = populatedProject({ client: null });

    expect(collectProjectMatches(project, "   ", "en", "Internal")).toEqual([]);
    expect(
      collectProjectMatches(project, "Internal", "en", "Internal").map(
        (entry) => entry.field,
      ),
    ).toEqual(["client"]);
  });
});

describe("highlightOccurrences", () => {
  it("marks every occurrence in the block, not just the first", () => {
    const segments = highlightOccurrences(
      "token alpha token beta token",
      "token",
      "en",
    );

    expect(segments.filter((segment) => segment.matched)).toHaveLength(3);
    expect(segments.map((segment) => segment.text).join("")).toBe(
      "token alpha token beta token",
    );
  });

  it("matches case-insensitively and preserves original casing", () => {
    const segments = highlightOccurrences("Token and TOKEN", "token", "en");

    expect(
      segments.filter((segment) => segment.matched).map((s) => s.text),
    ).toEqual(["Token", "TOKEN"]);
  });

  it("keeps astral characters intact around a match", () => {
    const segments = highlightOccurrences("🐛 token 🐛", "token", "en");

    expect(segments.map((segment) => segment.text).join("")).toBe(
      "🐛 token 🐛",
    );
    expect(segments.some((segment) => segment.text.includes("\uFFFD"))).toBe(
      false,
    );
  });

  it("returns the untouched block when nothing matches or the query is blank", () => {
    expect(highlightOccurrences("plain block", "absent", "en")).toEqual([
      { text: "plain block", matched: false },
    ]);
    expect(highlightOccurrences("plain block", "  ", "en")).toEqual([
      { text: "plain block", matched: false },
    ]);
    expect(highlightOccurrences("", "token", "en")).toEqual([]);
  });
});

describe("tokenizeSearchQuery", () => {
  it("splits on Unicode whitespace, lower-cases, drops empties, and de-duplicates", () => {
    expect(
      tokenizeSearchQuery("  Acme\tACME\n07-17\u300007-17 ", "en"),
    ).toEqual(["acme", "07-17"]);
  });

  it("keeps CJK tokens whole and splits only on whitespace", () => {
    expect(tokenizeSearchQuery("接手 總覽", "zh-Hant")).toEqual([
      "接手",
      "總覽",
    ]);
    expect(tokenizeSearchQuery("接手總覽", "zh-Hant")).toEqual(["接手總覽"]);
  });

  it("returns no tokens for an empty or whitespace-only query", () => {
    expect(tokenizeSearchQuery("", "en")).toEqual([]);
    expect(tokenizeSearchQuery(" \n\t\u3000", "en")).toEqual([]);
  });
});

describe("matchProjectSearch with several tokens", () => {
  it("treats a full-width-space-only query as blank", () => {
    const project = populatedProject();

    expect(matchProjectSearch(project, "\u3000\u3000", "en", "Internal")).toEqual({
      project,
      match: null,
    });
  });

  it.each([
    ["Acme 07-17"],
    ["07-17 acme"],
    ["ACME   07-17"],
  ])("finds a renamed project by folder tokens in any order (%s)", (query) => {
    const result = matchProjectSearch(renamedProject(), query, "en", "Internal");

    expect(result?.match).toMatchObject({
      field: "folder",
      snippet: "07-17-ACME-2311-website-revamp",
      before: "",
      matched: "07-17",
      after: "-ACME-2311-website-revamp",
    });
  });

  it("finds a hyphenated folder from tokens typed with a space", () => {
    const project = populatedProject({
      name: "Studio skills",
      path: "/Users/demo/Projects/07-11-Studio-Skill-Repo",
    });

    expect(
      matchProjectSearch(project, "07-11 studio", "en", "Internal")?.match,
    ).toMatchObject({ field: "folder", snippet: "07-11-Studio-Skill-Repo" });
  });

  it("excludes a project when any token is unmatched", () => {
    expect(
      matchProjectSearch(renamedProject(), "acme zzz", "en", "Internal"),
    ).toBeNull();
    expect(
      matchProjectSearch(renamedProject(), "zzz 07-17", "en", "Internal"),
    ).toBeNull();
  });

  it("explains the field holding the most distinct tokens, then corpus order", () => {
    const project = renamedProject({
      latestSession: {
        ...populatedProject().latestSession!,
        summary: summary({ decisions: ["ACME pricing page approved"] }),
      },
    });

    // name and folder both hold two tokens: the earlier field wins.
    expect(
      matchProjectSearch(project, "website acme", "en", "Internal")?.match,
    ).toMatchObject({ field: "name", snippet: "ACME website revamp" });
    // A later field holding more tokens outranks earlier partial fields.
    expect(
      matchProjectSearch(project, "acme pricing approved", "en", "Internal")
        ?.match,
    ).toMatchObject({ field: "decision", snippet: "ACME pricing page approved" });
    // Tokens spread over non-adjacent fields still match the project.
    expect(
      matchProjectSearch(project, "acme branch-token", "en", "Internal")?.match
        ?.field,
    ).toBe("name");
  });

  it("offers the folder candidate only when it differs from the name", () => {
    const unrenamed = populatedProject({
      name: "07-17-ACME-2311-website-revamp",
      path: "/Users/demo/Projects/07-17-ACME-2311-website-revamp",
    });

    expect(
      matchProjectSearch(unrenamed, "acme 07-17", "en", "Internal")?.match
        ?.field,
    ).toBe("name");
    expect(
      collectProjectMatches(unrenamed, "acme 07-17", "en", "Internal").map(
        (entry) => entry.field,
      ),
    ).not.toContain("folder");
    expect(
      collectProjectMatches(renamedProject(), "acme 07-17", "en", "Internal")
        .map((entry) => entry.field),
    ).toContain("folder");
  });

  it("marks each token once inside the window without nesting", () => {
    const match = matchProjectSearch(
      renamedProject(),
      "acme 07-17",
      "en",
      "Internal",
    )?.match;

    expect(match?.segments).toEqual([
      { text: "07-17", matched: true },
      { text: "-", matched: false },
      { text: "ACME", matched: true },
      { text: "-2311-website-revamp", matched: false },
    ]);
    expect(match?.segments?.map((segment) => segment.text).join("")).toBe(
      match?.snippet,
    );

    const repeated = renamedProject({
      latestSession: {
        ...populatedProject().latestSession!,
        summary: summary({ decisions: ["acme first, acme second 07-17"] }),
      },
    });
    const repeatedMatch = matchProjectSearch(
      repeated,
      "07-17 acme",
      "en",
      "Internal",
    )?.match;
    expect(repeatedMatch?.field).toBe("folder");
    const decisionMatch = collectProjectMatches(
      repeated,
      "07-17 acme",
      "en",
      "Internal",
    ).find((entry) => entry.field === "decision")?.match;
    expect(
      decisionMatch?.segments?.filter((segment) => segment.matched),
    ).toEqual([
      { text: "acme", matched: true },
      { text: "07-17", matched: true },
    ]);

    const overlapping = matchProjectSearch(
      renamedProject(),
      "acme acme-2311",
      "en",
      "Internal",
    )?.match;
    expect(overlapping?.segments?.filter((segment) => segment.matched)).toEqual([
      { text: "ACME-2311", matched: true },
    ]);
  });

  it("keeps single-token matches free of segments so today's shape is untouched", () => {
    const match = matchProjectSearch(renamedProject(), "acme", "en", "Internal")
      ?.match;

    expect(match).toEqual({
      field: "name",
      snippet: "ACME website revamp",
      before: "",
      matched: "ACME",
      after: " website revamp",
    });
  });

  it("treats a query that de-duplicates to one token like that token", () => {
    const duplicated = matchProjectSearch(
      renamedProject(),
      "acme acme",
      "en",
      "Internal",
    )?.match;

    expect(duplicated).toMatchObject({
      field: "name",
      snippet: "ACME website revamp",
      before: "",
      matched: "ACME",
      after: " website revamp",
    });
    // The de-duplicated query walks the token rule after the phrase misses,
    // so it also carries one marked segment; both shapes render the same.
    expect(duplicated?.segments).toEqual([
      { text: "ACME", matched: true },
      { text: " website revamp", matched: false },
    ]);
    expect(
      matchProjectSearch(renamedProject(), "zzz zzz", "en", "Internal"),
    ).toBeNull();
  });

  it("merges adjacent token ranges into one mark", () => {
    const match = matchProjectSearch(
      populatedProject({ name: "acme thing" }),
      "ac me",
      "en",
      "Internal",
    )?.match;

    expect(match?.field).toBe("name");
    expect(match?.segments).toEqual([
      { text: "acme", matched: true },
      { text: " thing", matched: false },
    ]);
  });
});

describe("collectProjectMatches with several tokens", () => {
  it("lists the same fields for a query that de-duplicates to one token", () => {
    expect(
      collectProjectMatches(renamedProject(), "acme acme", "en", "Internal").map(
        (entry) => entry.field,
      ),
    ).toEqual(
      collectProjectMatches(renamedProject(), "acme", "en", "Internal").map(
        (entry) => entry.field,
      ),
    );
  });

  it("returns nothing unless every token is satisfied", () => {
    expect(
      collectProjectMatches(renamedProject(), "acme zzz", "en", "Internal"),
    ).toEqual([]);
  });

  it("orders fields best-first so the palette agrees with the row", () => {
    const matches = collectProjectMatches(
      renamedProject(),
      "acme 07-17",
      "en",
      "Internal",
    );

    expect(matches.map((entry) => entry.field)).toEqual([
      "folder",
      "path",
      "name",
      "client",
    ]);
    expect(matches[0]?.match).toMatchObject({
      field: "folder",
      snippet: "07-17-ACME-2311-website-revamp",
      matched: "07-17",
    });
    expect(matches[0]?.field).toBe(
      matchProjectSearch(renamedProject(), "acme 07-17", "en", "Internal")
        ?.match?.field,
    );
  });
});

describe("highlightOccurrences with several tokens", () => {
  it("marks every occurrence of every token", () => {
    const block = "Ship the hero first; the hero ships before pricing";
    const segments = highlightOccurrences(block, "hero ship", "en");

    expect(
      segments.filter((segment) => segment.matched).map((s) => s.text),
    ).toEqual(["Ship", "hero", "hero", "ship"]);
    expect(segments.map((segment) => segment.text).join("")).toBe(block);
  });

  it("merges overlapping token ranges and ignores absent tokens", () => {
    const segments = highlightOccurrences(
      "acme-2311 and acme",
      "acme acme-2311 zzz",
      "en",
    );

    expect(segments).toEqual([
      { text: "acme-2311", matched: true },
      { text: " and ", matched: false },
      { text: "acme", matched: true },
    ]);
  });

  it("merges adjacent token ranges so touching marks become one", () => {
    expect(highlightOccurrences("acme", "ac me", "en")).toEqual([
      { text: "acme", matched: true },
    ]);
  });
});

describe("SEARCH010 directory and live-tool search", () => {
  it.each(["en", "zh-Hant", "zh-CN"] satisfies AppLocale[])(
    "keeps matcher, preview and highlights consistent for pasted directories (%s)",
    (locale) => {
      const project = renamedProject({ path: "/Users/demo/Projects/ACME workspace" });
      const query = `  ${project.path}///  `;
      const result = matchProjectSearch(project, query, locale, "Internal");
      expect(result?.match).toMatchObject({ field: "path", matched: project.path, snippet: project.path });
      expect(collectProjectMatches(project, query, locale, "Internal")).toEqual([
        { field: "path", value: project.path, match: result!.match },
      ]);
      expect(highlightOccurrences(project.path, query, locale)).toEqual([
        { text: "/Users/demo/Projects/ACME", matched: true },
        { text: " ", matched: false },
        { text: "workspace", matched: true },
      ]);
      expect(tokenizeSearchQuery("acme-folder/", locale)).toEqual(["acme-folder"]);
    },
  );

  it("preserves prose and root slash queries instead of turning them into blank match-all", () => {
    expect(tokenizeSearchQuery("Review branch/", "en")).toEqual(["review", "branch/"]);
    expect(highlightOccurrences("Review branch", "Review branch/", "en")).toEqual([
      { text: "Review", matched: true },
      { text: " branch", matched: false },
    ]);
    expect(tokenizeSearchQuery("/", "en")).toEqual(["/"]);
    expect(matchProjectSearch(populatedProject({ path: "plainpath" }), "/", "en", "Internal")).toBeNull();
    expect(matchProjectSearch(renamedProject(), "07-17-ACME-2311-website-revamp/", "en", "Internal")?.match?.field).toBe("folder");
  });

  it("searches current live tool evidence while preserving historical tool search", () => {
    const project = populatedProject({
      liveStatus: { pid: 77, tool: "codex", tmuxTarget: null, detectedAt: "2026-10-07T00:00:00.000Z" },
    });
    expect(matchProjectSearch(project, "codex", "en", "Internal")?.match).toMatchObject({ field: "tool", matched: "codex" });
    expect(collectProjectMatches(project, "codex", "en", "Internal")).toHaveLength(1);
    expect(highlightOccurrences(collectProjectMatches(project, "codex", "en", "Internal")[0]!.value, "codex", "en")).toEqual([{ text: "codex", matched: true }]);
    expect(matchProjectSearch(project, "claude-code", "en", "Internal")?.match?.field).toBe("tool");
  });

  it("does not synthesize a tool when live evidence has no tool identity", () => {
    const project = populatedProject({
      liveStatus: { pid: 77, tool: null, tmuxTarget: null, detectedAt: null },
    });
    expect(matchProjectSearch(project, "codex", "en", "Internal")).toBeNull();
    expect(matchProjectSearch(project, "null", "en", "Internal")).toBeNull();
  });
});

describe("Unicode, astral-character, and overlapping-highlight invariants", () => {
  it("clips dense astral emoji and CJK supplementary snippets to <= 96 code points without splitting surrogate pairs", () => {
    const prefix = "🚀𠮷".repeat(60); // 120 code points, 240 UTF-16 code units
    const suffix = "🎯𠀀".repeat(60); // 120 code points, 240 UTF-16 code units
    const value = `${prefix}Target𠮷Hit${suffix}`;
    const project = populatedProject({
      latestSession: {
        ...populatedProject().latestSession!,
        summary: summary({ stateSummary: value }),
      },
    });

    const match = matchProjectSearch(project, "target𠮷hit", "zh-Hant", "內部")?.match;
    expect(match?.field).toBe("state");
    expect(match?.matched).toBe("Target𠮷Hit");
    expect(`${match?.before}${match?.matched}${match?.after}`).toBe(match?.snippet);
    expect(Array.from(match?.snippet ?? "").length).toBeLessThanOrEqual(
      PROJECT_MATCH_SNIPPET_MAX_CODE_POINTS,
    );
    expect(match?.snippet.startsWith("…")).toBe(true);
    expect(match?.snippet.endsWith("…")).toBe(true);
    for (const part of [match?.before, match?.matched, match?.after, match?.snippet]) {
      expect(hasNoLoneSurrogates(part ?? "")).toBe(true);
    }
  });

  it.each(["en", "zh-Hant", "zh-CN"] satisfies AppLocale[])(
    "preserves exact ASCII and non-ASCII match ranges after astral prefixes in %s",
    (locale) => {
      const value = "🚀𠮷 Café Übung 總覽 API-Gateway";
      const project = populatedProject({ name: value });

      const ascii = matchProjectSearch(project, "api-gateway", locale, "Internal")?.match;
      expect(ascii).toMatchObject({
        field: "name",
        matched: "API-Gateway",
        snippet: value,
      });
      expect(`${ascii?.before}${ascii?.matched}${ascii?.after}`).toBe(value);

      const nonAscii = matchProjectSearch(project, "café übung", locale, "Internal")?.match;
      expect(nonAscii).toMatchObject({
        field: "name",
        matched: "Café Übung",
        snippet: value,
      });
      expect(`${nonAscii?.before}${nonAscii?.matched}${nonAscii?.after}`).toBe(value);

      const cjk = matchProjectSearch(project, "總覽", locale, "Internal")?.match;
      expect(cjk).toMatchObject({
        field: "name",
        matched: "總覽",
        snippet: value,
      });
      expect(`${cjk?.before}${cjk?.matched}${cjk?.after}`).toBe(value);
    },
  );

  it("merges chained overlapping and nested token ranges cleanly around astral characters", () => {
    const block = "🚀Alpha-Beta-Gamma𠮷 and beta-gamma plus ALPHA";
    const segments = highlightOccurrences(
      block,
      "alpha-beta beta-gamma alpha",
      "en",
    );

    expect(segments).toEqual([
      { text: "🚀", matched: false },
      { text: "Alpha-Beta-Gamma", matched: true },
      { text: "𠮷 and ", matched: false },
      { text: "beta-gamma", matched: true },
      { text: " plus ", matched: false },
      { text: "ALPHA", matched: true },
    ]);
    expect(segments.map((segment) => segment.text).join("")).toBe(block);
    for (const segment of segments) {
      expect(hasNoLoneSurrogates(segment.text)).toBe(true);
    }
  });
});

function hasNoLoneSurrogates(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function renamedProject(overrides: Partial<Project> = {}): Project {
  return populatedProject({
    name: "ACME website revamp",
    path: "/Users/demo/Projects/07-17-ACME-2311-website-revamp",
    client: "ACME",
    ...overrides,
  });
}

function populatedProject(overrides: Partial<Project> = {}): Project {
  return {
    id: 1,
    name: "name-token",
    // The basename equals the name, as for every un-renamed project, so the
    // path-only token below keeps reporting `path` provenance.
    path: "/workspace/path-token/name-token",
    client: "client-token",
    pinned: false,
    hidden: false,
    brainLinked: false,
    lastActivityAt: "2026-08-14T10:00:00.000Z",
    latestSession: {
      id: 2,
      projectId: 1,
      tool: "claude-code",
      startedAt: "2026-08-14T09:00:00.000Z",
      endedAt: "2026-08-14T10:00:00.000Z",
      gitBranch: "branch-token",
      summary: summary(),
      usage: null,
    },
    liveStatus: null,
    summaryState: "ready",
    ...overrides,
  };
}

function summary(overrides: Partial<Summary> = {}): Summary {
  return {
    id: 3,
    sessionId: 2,
    generatedAt: "2026-08-14T10:00:00.000Z",
    model: "gateway-model",
    stateSummary: "state-token",
    openItems: ["open-token"],
    nextSteps: ["next-token"],
    decisions: ["decision-token"],
    keyFiles: ["key-file-token"],
    blocked: true,
    blockedReason: "blocker-token",
    acknowledged: false,
    ...overrides,
  };
}

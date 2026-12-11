import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CodexAdapter } from "../adapters/codex.js";
import { silentLogger } from "./helpers.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      fs.rm(directory, { recursive: true, force: true }),
    ),
  );
});

const fixtureDirectory = path.resolve("packages/core/fixtures/codex");
const fixturePath = path.join(fixtureDirectory, "rollout.jsonl");
const roleFilteringFixtureDirectory = path.resolve(
  "packages/core/fixtures/codex-role-filtering",
);
const roleFilteringFixturePath = path.join(
  roleFilteringFixtureDirectory,
  "rollout.jsonl",
);
const usageFixtureDirectory = path.resolve(
  "packages/core/fixtures/codex-usage",
);
const usageFixturePath = path.join(usageFixtureDirectory, "rollout.jsonl");

describe("CodexAdapter", () => {
  it("discovers recursive rollout JSONL files from session_meta cwd", async () => {
    const adapter = new CodexAdapter(fixtureDirectory, silentLogger());
    const discovered = [];
    for await (const source of adapter.discover()) discovered.push(source);

    expect(discovered).toHaveLength(1);
    expect(discovered[0]).toMatchObject({
        sourcePath: fixturePath,
        projectPath: "/REDACTED/sample-repo",
        tool: "codex",
        sourceSizeBytes: 889,
        metadataBytesRead: 889,
    });
    expect(discovered[0]?.mtimeMs).toBeGreaterThan(0);
  });

  it("parses rollout messages, timestamps, and apply_patch files", async () => {
    const adapter = new CodexAdapter(fixtureDirectory, silentLogger());
    const parsed = await adapter.parseIncrement(
      {
        sourcePath: fixturePath,
        projectPath: "/REDACTED/sample-repo",
        tool: "codex",
      },
      0,
    );

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.extraction.messages).toHaveLength(2);
    expect(parsed.extraction.touchedFiles).toEqual(["src/example.ts"]);
    expect(parsed.extraction.startedAt).toBe("2026-01-03T04:05:06.000Z");
    expect(parsed.extraction.endedAt).toBe("2026-01-03T04:05:09.000Z");
  });

  it("keeps only user and assistant conversation while preserving tool evidence", async () => {
    const adapter = new CodexAdapter(
      roleFilteringFixtureDirectory,
      silentLogger(),
    );
    const parsed = await adapter.parseIncrement(
      {
        sourcePath: roleFilteringFixturePath,
        projectPath: "/REDACTED/role-filter-repo",
        tool: "codex",
      },
      0,
    );

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.extraction.messages).toEqual([
      {
        role: "user",
        text: "Show the fixture-safe result.",
        timestamp: "2026-02-04T05:06:10.000Z",
      },
      {
        role: "assistant",
        text: "Implemented the parser.\n\n```ts\nconst ready = true;\n```",
        timestamp: "2026-02-04T05:06:11.000Z",
      },
    ]);
    expect(parsed.extraction.touchedFiles).toEqual(["src/roles.ts"]);
    expect(parsed.extraction.startedAt).toBe("2026-02-04T05:06:07.000Z");
    expect(parsed.extraction.endedAt).toBe("2026-02-04T05:06:13.000Z");
  });

  it("extracts direct custom input and escaped exec patch literals including move destinations", async () => {
    const sourcePath = path.resolve("packages/core/fixtures/codex-custom-tools/rollout.jsonl");
    const adapter = new CodexAdapter(path.dirname(sourcePath), silentLogger());
    const parsed = await adapter.parseIncrement({ sourcePath, projectPath: "/REDACTED/sample-repo", tool: "codex" }, 0);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.extraction.touchedFiles).toEqual(["src/exec.ts", "src/new.ts", "src/old.ts", "src/removed.ts", "src/改名.ts"]);
  });

  it("preserves legacy arguments while rejecting malformed, nonpatch and stale custom fields", async () => {
    const sourcePath = path.resolve("packages/core/fixtures/codex-custom-tools/compatibility.jsonl");
    const adapter = new CodexAdapter(path.dirname(sourcePath), silentLogger());
    const parsed = await adapter.parseIncrement({ sourcePath, projectPath: "/REDACTED/sample-repo", tool: "codex" }, 0);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.extraction.touchedFiles).toEqual(["src/input-wins.ts", "src/legacy-custom.ts", "src/legacy-patch.ts", "src/legacy-path.ts", "src/wrapper.ts"]);
  });

  it("resumes custom input extraction at the UTF-8 offset without replaying earlier files", async () => {
    const sourcePath = path.resolve("packages/core/fixtures/codex-custom-tools/rollout.jsonl");
    const adapter = new CodexAdapter(path.dirname(sourcePath), silentLogger());
    const text = await fs.readFile(sourcePath, "utf8");
    const prefix = text.split("\n").slice(0, 2).join("\n") + "\n";
    const offset = Buffer.byteLength(prefix);
    const source = { sourcePath, projectPath: "/REDACTED/sample-repo", tool: "codex" as const };
    const parsed = await adapter.parseIncrement(source, offset);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.extraction.touchedFiles).toEqual(["src/exec.ts"]);
    expect(parsed.nextOffset).toBe(Buffer.byteLength(text));
    expect(parsed.bytesParsed).toBe(Buffer.byteLength(text) - offset);
    const unchanged = await adapter.parseIncrement(source, parsed.nextOffset);
    expect(unchanged.ok && unchanged.extraction.touchedFiles).toEqual([]);
    expect(unchanged.bytesParsed).toBe(0);
    const usageOnly = await adapter.parseIncrement(source, 0, { usageOnly: true });
    expect(usageOnly.ok && usageOnly.extraction.touchedFiles).toEqual([]);
  });

  it("keeps the maximum cumulative snapshot and latest transcript model", async () => {
    const adapter = new CodexAdapter(usageFixtureDirectory, silentLogger());
    const parsed = await adapter.parseIncrement(
      {
        sourcePath: usageFixturePath,
        projectPath: "/REDACTED/usage-repo",
        tool: "codex",
      },
      0,
    );

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.extraction.model).toBe("gpt-5.6-terra");
    expect(parsed.extraction.usageEvents).toEqual([]);
    expect(parsed.extraction.cumulativeUsage).toEqual({
      inputTokens: 100,
      baseInputTokens: 100,
      cacheReadInputTokens: 40,
      cacheCreationInputTokens: 10,
      outputTokens: 20,
      reasoningOutputTokens: 5,
      providerTotalTokens: 120,
      totalTokens: 120,
      observedAt: "2026-03-02T00:00:02.000Z",
    });
  });

  it("uses a bounded tail for cumulative usage backfill", async () => {
    const adapter = new CodexAdapter(usageFixtureDirectory, silentLogger());
    const sourceSizeBytes = (await fs.stat(usageFixturePath)).size;
    const result = await adapter.backfillUsage(
      {
        sourcePath: usageFixturePath,
        projectPath: "/REDACTED/usage-repo",
        tool: "codex",
        mtimeMs: 1,
        sourceSizeBytes,
        metadataBytesRead: 0,
      },
    );

    expect(result).toMatchObject({
      ok: true,
      bytesRead: sourceSizeBytes,
      coveredFromOffset: 0,
      coveredToOffset: sourceSizeBytes,
      extraction: {
        model: "gpt-5.6-terra",
        cumulativeUsage: expect.objectContaining({ totalTokens: 120 }),
        usageEvents: [],
      },
    });
  });

  it("reads 4KB first on cold discovery and skips disk reads when knownSources matches", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "debrief-codex-discover-"));
    temporaryDirectories.push(root);
    const rolloutPath = path.join(root, "rollout.jsonl");
    const projectPath = "/REDACTED/large-repo";
    const header = JSON.stringify({
      timestamp: "2026-03-02T00:00:00.000Z",
      type: "session_meta",
      payload: { id: "REDACTED", cwd: projectPath },
    });
    const padding = JSON.stringify({
      timestamp: "2026-03-02T00:00:01.000Z",
      type: "response_item",
      payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "x".repeat(55_000) }] },
    });
    await fs.writeFile(rolloutPath, `${header}\n${padding}\n`);
    const fileSize = (await fs.stat(rolloutPath)).size;

    const adapter = new CodexAdapter(root, silentLogger());
    const cold = [];
    for await (const source of adapter.discover()) cold.push(source);
    expect(cold).toHaveLength(1);
    expect(cold[0]).toMatchObject({
      sourcePath: rolloutPath,
      projectPath,
      sourceSizeBytes: fileSize,
      metadataBytesRead: 4096,
    });

    const steady = [];
    for await (const source of adapter.discover({
      knownSources: new Map([
        [rolloutPath, { projectPath, sourceSizeBytes: fileSize }],
      ]),
    })) {
      steady.push(source);
    }
    expect(steady).toHaveLength(1);
    expect(steady[0]).toMatchObject({
      sourcePath: rolloutPath,
      projectPath,
      sourceSizeBytes: fileSize,
      metadataBytesRead: 0,
    });

    const truncated = [];
    for await (const source of adapter.discover({
      knownSources: new Map([
        [rolloutPath, { projectPath: "/REDACTED/old-repo", sourceSizeBytes: fileSize + 10 }],
      ]),
    })) {
      truncated.push(source);
    }
    expect(truncated).toHaveLength(1);
    expect(truncated[0]).toMatchObject({
      projectPath,
      metadataBytesRead: 4096,
    });
  });
});

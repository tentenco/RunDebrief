import fs from "node:fs/promises";
import path from "node:path";
import { openDatabase } from "@debrief/core";
import { afterEach, describe, expect, it } from "vitest";
import { Mem0Writer } from "../mem0.js";
import {
  FALLBACK_RETRY_COOLDOWN_MS,
  SessionEndProcessor,
  SESSION_QUIET_MS,
} from "../session-end.js";
import {
  GatewaySummarizer,
  type SummaryInput,
  type SummaryProvider,
  type SummaryResult,
} from "../summarizer.js";
import type { LiveStatusProvider } from "../types.js";
import { FakeClock, silentLogger, startJsonServer, temporaryDirectory } from "./helpers.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      fs.rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe("SessionEndProcessor", () => {
  it("stores one final summary without replacing rules extraction", async () => {
    const root = await temporaryDirectory("debrief-daemon-end-");
    temporaryDirectories.push(root);
    const sourcePath = path.join(root, "session.jsonl");
    await fs.writeFile(sourcePath, "{}\n");
    const db = openDatabase(path.join(root, "debrief.db"));
    seedSession(db, sourcePath);
    const server = await startJsonServer(() => ({
      body: {
        choices: [
          {
            message: {
              content: JSON.stringify({
                state_summary: "The daemon summary is valid.",
                open_items: [],
                next_steps: ["Run G2"],
                decisions: ["Keep rules extraction"],
                key_files: ["src/daemon.ts"],
                blocked: false,
                blocked_reason: null,
              }),
            },
          },
        ],
      },
    }));
    const clock = new FakeClock(Date.parse("2026-07-29T12:00:00.000Z"));
    let memoryWrites = 0;
    const processor = new SessionEndProcessor(
      db,
      alwaysIdle(),
      new GatewaySummarizer(
        {
          gatewayUrl: server.url,
          gatewayKey: "",
          summaryModel: "fixture-model",
        },
        silentLogger(),
      ),
      {
        writeOutcome() {
          memoryWrites += 1;
        },
      },
      silentLogger(),
      clock,
    );

    try {
      processor.observe(sourcePath);
      expect(await processor.process(sourcePath)).toBe("not-quiet");
      clock.advance(SESSION_QUIET_MS);
      expect(await processor.process(sourcePath)).toBe("summarized");
      expect(await processor.process(sourcePath)).toBe("already-summarized");

      const rows = db
        .prepare(
          "SELECT model, state_summary FROM summaries ORDER BY id",
        )
        .all() as Array<{ model: string; state_summary: string }>;
      expect(rows).toHaveLength(2);
      expect(rows[0]?.model).toBe("rules-extraction");
      expect(JSON.parse(rows[0]!.state_summary)).toMatchObject({ version: 1 });
      expect(rows[1]).toEqual({
        model: "fixture-model",
        state_summary: "The daemon summary is valid.",
      });
      expect(server.requests()).toHaveLength(1);
      expect(memoryWrites).toBe(0);
    } finally {
      db.close();
      await server.close();
    }
  });

  it("stores rules fallback after a killed gateway and remains callable", async () => {
    const root = await temporaryDirectory("debrief-daemon-fallback-");
    temporaryDirectories.push(root);
    const sourcePath = path.join(root, "session.jsonl");
    await fs.writeFile(sourcePath, "{}\n");
    const db = openDatabase(path.join(root, "debrief.db"));
    seedSession(db, sourcePath, true);
    const server = await startJsonServer(() => ({ body: {} }));
    const unreachableUrl = server.url;
    await server.close();
    const clock = new FakeClock(Date.parse("2026-07-29T12:00:00.000Z"));
    let memoryWrites = 0;
    const processor = new SessionEndProcessor(
      db,
      alwaysIdle(),
      new GatewaySummarizer(
        {
          gatewayUrl: unreachableUrl,
          gatewayKey: "",
          summaryModel: "fixture-model",
        },
        silentLogger(),
      ),
      { writeOutcome() { memoryWrites += 1; } },
      silentLogger(),
      clock,
      0,
    );
    processor.observe(sourcePath);

    expect(await processor.process(sourcePath)).toBe("degraded");
    expect(await processor.process(sourcePath)).toBe("already-summarized");
    const final = db
      .prepare(
        "SELECT model, blocked_reason FROM summaries WHERE model <> 'rules-extraction'",
      )
      .get() as { model: string; blocked_reason: string | null };
    expect(final).toEqual({ model: "rules-fallback", blocked_reason: null });
    expect(memoryWrites).toBe(0);
    db.close();
  });

  it("uses the persisted fallback timestamp as an exact restart-stable cooldown", async () => {
    const root = await temporaryDirectory("debrief-daemon-retry-clock-");
    temporaryDirectories.push(root);
    const sourcePath = path.join(root, "deleted-session.jsonl");
    const db = openDatabase(path.join(root, "debrief.db"));
    seedSession(db, sourcePath, true);
    const fallback = insertFallback(
      db,
      sourcePath,
      "2026-07-29T12:00:00.000Z",
      1,
    );
    const clock = new FakeClock(
      Date.parse("2026-07-29T12:00:00.000Z") + FALLBACK_RETRY_COOLDOWN_MS - 1,
    );
    let providerCalls = 0;
    let memoryWrites = 0;
    const processor = new SessionEndProcessor(
      db,
      alwaysIdle(),
      new GatewaySummarizer(async () => {
        providerCalls += 1;
        return { gatewayUrl: "", gatewayKey: "", summaryModel: "fixture-model" };
      }, silentLogger()),
      { writeOutcome() { memoryWrites += 1; } },
      silentLogger(),
      clock,
      0,
    );

    expect(await processor.processDueFallbacks()).toBe("none");
    expect(providerCalls).toBe(0);
    clock.advance(1);
    expect(await processor.processDueFallbacks()).toBe("degraded");
    expect(providerCalls).toBe(1);
    expect(await processor.processDueFallbacks()).toBe("none");
    expect(providerCalls).toBe(1);
    expect(memoryWrites).toBe(0);
    expect(readFinal(db, sourcePath)).toEqual({
      ...fallback,
      generated_at: "2026-07-29T12:15:00.000Z",
    });

    const restarted = new SessionEndProcessor(
      db,
      alwaysIdle(),
      new GatewaySummarizer(async () => {
        providerCalls += 1;
        return { gatewayUrl: "", gatewayKey: "", summaryModel: "fixture-model" };
      }, silentLogger()),
      { writeOutcome() { memoryWrites += 1; } },
      silentLogger(),
      clock,
      0,
    );
    clock.advance(FALLBACK_RETRY_COOLDOWN_MS - 1);
    expect(await restarted.processDueFallbacks()).toBe("none");
    clock.advance(1);
    expect(await restarted.processDueFallbacks()).toBe("degraded");
    expect(providerCalls).toBe(2);

    db.prepare(
      "UPDATE summaries SET generated_at = 'invalid' WHERE id = ?",
    ).run(fallback.id);
    expect(await restarted.processDueFallbacks()).toBe("degraded");
    expect(providerCalls).toBe(3);
    db.close();
  });

  it("upgrades a deleted-source fallback in place and writes Mem0 once", async () => {
    const root = await temporaryDirectory("debrief-daemon-retry-upgrade-");
    temporaryDirectories.push(root);
    const sourcePath = path.join(root, "deleted-session.jsonl");
    const db = openDatabase(path.join(root, "debrief.db"));
    seedSession(db, sourcePath, true);
    const fallback = insertFallback(
      db,
      sourcePath,
      "2026-07-29T12:00:00.000Z",
      1,
    );
    const gateway = await startJsonServer(() => ({
      body: {
        choices: [{ message: { content: JSON.stringify(validSummary("Recovered summary.")) } }],
      },
    }));
    let memoryWrites = 0;
    const processor = new SessionEndProcessor(
      db,
      alwaysIdle(),
      new GatewaySummarizer(async () => ({
        gatewayUrl: gateway.url,
        gatewayKey: "",
        summaryModel: "fixture-model",
      }), silentLogger()),
      { writeOutcome() { memoryWrites += 1; } },
      silentLogger(),
      new FakeClock(Date.parse("2026-07-29T12:15:00.000Z")),
      0,
    );

    try {
      expect(await processor.processDueFallbacks()).toBe("summarized");
      expect(readFinal(db, sourcePath)).toMatchObject({
        id: fallback.id,
        model: "fixture-model",
        state_summary: "Recovered summary.",
        acknowledged: 0,
      });
      expect(memoryWrites).toBe(1);
      expect(await processor.processDueFallbacks()).toBe("none");
      expect(gateway.requests()).toHaveLength(1);
    } finally {
      db.close();
      await gateway.close();
    }
  });

  it("skips a live oldest fallback and gives one invocation to the next session", async () => {
    const root = await temporaryDirectory("debrief-daemon-retry-fairness-");
    temporaryDirectories.push(root);
    const firstSource = path.join(root, "first", "session.jsonl");
    const secondSource = path.join(root, "second", "session.jsonl");
    const db = openDatabase(path.join(root, "debrief.db"));
    seedSession(db, firstSource);
    seedSession(db, secondSource);
    insertFallback(db, firstSource, "2026-07-29T11:00:00.000Z", 0);
    insertFallback(db, secondSource, "2026-07-29T11:01:00.000Z", 0);
    const firstProjectId = sessionProjectId(db, firstSource);
    const inputs: SummaryInput[] = [];
    const summarizer: SummaryProvider = {
      async summarize(input) {
        inputs.push(input);
        return successfulResult("Recovered eligible session.");
      },
    };
    const processor = new SessionEndProcessor(
      db,
      {
        poll: async () => [],
        isProjectLive: (projectId) => projectId === firstProjectId,
      },
      summarizer,
      { writeOutcome() {} },
      silentLogger(),
      new FakeClock(Date.parse("2026-07-29T12:00:00.000Z")),
      0,
    );

    expect(await processor.processDueFallbacks()).toBe("summarized");
    expect(inputs.map((input) => input.projectPath)).toEqual([
      path.dirname(secondSource),
    ]);
    expect(readFinal(db, firstSource).model).toBe("rules-fallback");
    expect(readFinal(db, secondSource).model).toBe("fixture-model");
    db.close();
  });

  it("attempts only the oldest fallback and moves a degraded row behind the next session", async () => {
    const root = await temporaryDirectory("debrief-daemon-retry-order-");
    temporaryDirectories.push(root);
    const firstSource = path.join(root, "first", "session.jsonl");
    const secondSource = path.join(root, "second", "session.jsonl");
    const db = openDatabase(path.join(root, "debrief.db"));
    seedSession(db, firstSource);
    seedSession(db, secondSource);
    const firstFallback = insertFallback(
      db,
      firstSource,
      "2026-07-29T11:00:00.000Z",
      1,
    );
    insertFallback(db, secondSource, "2026-07-29T11:01:00.000Z", 0);
    const inputs: SummaryInput[] = [];
    const processor = new SessionEndProcessor(
      db,
      alwaysIdle(),
      {
        async summarize(input) {
          inputs.push(input);
          return inputs.length === 1
            ? { ...successfulResult("Ignored degraded content."), model: "rules-fallback", degraded: true }
            : successfulResult("Second session recovered.");
        },
      },
      { writeOutcome() {} },
      silentLogger(),
      new FakeClock(Date.parse("2026-07-29T12:00:00.000Z")),
      0,
    );

    expect(await processor.processDueFallbacks()).toBe("degraded");
    expect(inputs).toHaveLength(1);
    expect(readFinal(db, firstSource)).toEqual({
      ...firstFallback,
      generated_at: "2026-07-29T12:00:00.000Z",
    });

    expect(await processor.processDueFallbacks()).toBe("summarized");
    expect(inputs).toHaveLength(2);
    expect(readFinal(db, secondSource)).toMatchObject({
      model: "fixture-model",
      state_summary: "Second session recovered.",
    });
    db.close();
  });

  it("skips an in-flight oldest fallback so another due session can progress", async () => {
    const root = await temporaryDirectory("debrief-daemon-retry-inflight-");
    temporaryDirectories.push(root);
    const firstSource = path.join(root, "first", "session.jsonl");
    const secondSource = path.join(root, "second", "session.jsonl");
    const db = openDatabase(path.join(root, "debrief.db"));
    seedSession(db, firstSource);
    seedSession(db, secondSource);
    insertFallback(db, firstSource, "2026-07-29T11:00:00.000Z", 0);
    insertFallback(db, secondSource, "2026-07-29T11:01:00.000Z", 0);
    let markFirstStarted!: () => void;
    let releaseFirst!: () => void;
    const firstStarted = new Promise<void>((resolve) => { markFirstStarted = resolve; });
    const firstReleased = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const inputs: SummaryInput[] = [];
    const processor = new SessionEndProcessor(
      db,
      alwaysIdle(),
      {
        async summarize(input) {
          inputs.push(input);
          if (input.projectPath === path.dirname(firstSource)) {
            markFirstStarted();
            await firstReleased;
          }
          return successfulResult(`Recovered ${path.basename(input.projectPath)}.`);
        },
      },
      { writeOutcome() {} },
      silentLogger(),
      new FakeClock(Date.parse("2026-07-29T12:00:00.000Z")),
      0,
    );

    const firstRetry = processor.processDueFallbacks();
    await firstStarted;
    expect(await processor.processDueFallbacks()).toBe("summarized");
    releaseFirst();
    expect(await firstRetry).toBe("summarized");
    expect(inputs.map((input) => input.projectPath)).toEqual([
      path.dirname(firstSource),
      path.dirname(secondSource),
    ]);
    db.close();
  });

  it("does not overwrite a concurrent final when a retry token becomes stale", async () => {
    const root = await temporaryDirectory("debrief-daemon-retry-race-");
    temporaryDirectories.push(root);
    const sourcePath = path.join(root, "session.jsonl");
    const db = openDatabase(path.join(root, "debrief.db"));
    seedSession(db, sourcePath, true);
    const fallback = insertFallback(
      db,
      sourcePath,
      "2026-07-29T11:00:00.000Z",
      1,
    );
    let release!: (result: SummaryResult) => void;
    const pending = new Promise<SummaryResult>((resolve) => { release = resolve; });
    let memoryWrites = 0;
    const processor = new SessionEndProcessor(
      db,
      alwaysIdle(),
      { summarize: async () => pending },
      { writeOutcome() { memoryWrites += 1; } },
      silentLogger(),
      new FakeClock(Date.parse("2026-07-29T12:00:00.000Z")),
      0,
    );

    const retry = processor.processDueFallbacks();
    await Promise.resolve();
    db.prepare(
      `UPDATE summaries
       SET model = 'concurrent-model', state_summary = 'Concurrent success.'
       WHERE id = ?`,
    ).run(fallback.id);
    release(successfulResult("Late retry."));

    expect(await retry).toBe("stale");
    expect(readFinal(db, sourcePath)).toMatchObject({
      id: fallback.id,
      model: "concurrent-model",
      state_summary: "Concurrent success.",
      acknowledged: 1,
    });
    expect(memoryWrites).toBe(0);
    db.close();
  });

  it("waits through the quiet window when an observed timestamp is ahead of the clock", async () => {
    const root = await temporaryDirectory("debrief-daemon-future-observation-");
    temporaryDirectories.push(root);
    const sourcePath = path.join(root, "session.jsonl");
    await fs.writeFile(sourcePath, "{}\n");
    const db = openDatabase(path.join(root, "debrief.db"));
    seedSession(db, sourcePath);
    const clock = new FakeClock(Date.parse("2026-07-29T12:00:00.000Z"));
    const processor = new SessionEndProcessor(
      db,
      alwaysIdle(),
      new GatewaySummarizer(
        {
          gatewayUrl: "",
          gatewayKey: "",
          summaryModel: "fixture-model",
        },
        silentLogger(),
      ),
      { writeOutcome() {} },
      silentLogger(),
      clock,
    );
    const observedAt = new Date(clock.now().getTime() + 1_000);
    processor.observe(sourcePath, observedAt);

    expect(await processor.process(sourcePath)).toBe("not-quiet");
    clock.advance(1_000 + SESSION_QUIET_MS - 1);
    expect(await processor.process(sourcePath)).toBe("not-quiet");
    clock.advance(1);
    expect(await processor.process(sourcePath)).toBe("degraded");
    db.close();
  });

  it("writes one brain-linked outcome and does not block on Mem0 HTTP failure", async () => {
    const root = await temporaryDirectory("debrief-daemon-mem0-");
    temporaryDirectories.push(root);
    const sourcePath = path.join(root, "session.jsonl");
    await fs.writeFile(sourcePath, "{}\n");
    const db = openDatabase(path.join(root, "debrief.db"));
    seedSession(db, sourcePath, true);
    const gateway = await startJsonServer(() => ({
      body: {
        choices: [
          {
            message: {
              content: JSON.stringify({
                state_summary: "Brain-linked summary.",
                open_items: [],
                next_steps: [],
                decisions: [],
                key_files: [],
                blocked: false,
                blocked_reason: null,
              }),
            },
          },
        ],
      },
    }));
    const mem0 = await startJsonServer(() => ({
      status: 503,
      body: { error: "fixture unavailable" },
    }));
    const warnings: Array<Record<string, unknown>> = [];
    const base = silentLogger();
    const logger = {
      debug: base.debug.bind(base),
      error: base.error.bind(base),
      info: base.info.bind(base),
      warn(object: Record<string, unknown>) {
        warnings.push(object);
      },
    };
    const processor = new SessionEndProcessor(
      db,
      alwaysIdle(),
      new GatewaySummarizer(
        {
          gatewayUrl: gateway.url,
          gatewayKey: "",
          summaryModel: "fixture-model",
        },
        logger,
      ),
      new Mem0Writer(mem0.url, "", "fixture-user", logger),
      logger,
      new FakeClock(Date.parse("2026-07-29T12:00:00.000Z")),
      0,
    );
    processor.observe(sourcePath);

    try {
      await expect(processor.process(sourcePath)).resolves.toBe("summarized");
      await expect(processor.process(sourcePath)).resolves.toBe(
        "already-summarized",
      );
      await waitFor(() => warnings.some((event) => event.event === "mem0_write_failed"));
      expect(mem0.requests()).toHaveLength(1);
      expect(mem0.requests()[0]).toMatchObject({
        user_id: "fixture-user",
        metadata: {
          project_name: "fixture-project",
          session_id: expect.any(Number),
          source: "debrief",
        },
      });
      expect(JSON.stringify(mem0.requests()[0])).not.toContain(root);
      expect(warnings).toContainEqual(
        expect.objectContaining({
          event: "mem0_write_failed",
          reason: "Mem0 returned HTTP 503",
        }),
      );
    } finally {
      db.close();
      await gateway.close();
      await mem0.close();
    }
  });

  it("drops terminal candidates and updates one final row after a later change", async () => {
    const root = await temporaryDirectory("debrief-daemon-resumed-");
    temporaryDirectories.push(root);
    const sourcePath = path.join(root, "session.jsonl");
    await fs.writeFile(sourcePath, "{}\n");
    const db = openDatabase(path.join(root, "debrief.db"));
    seedSession(db, sourcePath);
    const gateway = await startJsonServer((requestNumber) => ({
      body: {
        choices: [
          {
            message: {
              content: JSON.stringify({
                state_summary: `Summary version ${requestNumber}.`,
                open_items: [],
                next_steps: [],
                decisions: [],
                key_files: [],
                blocked: false,
                blocked_reason: null,
              }),
            },
          },
        ],
      },
    }));
    const clock = new FakeClock(Date.parse("2026-07-29T12:00:00.000Z"));
    const processor = new SessionEndProcessor(
      db,
      alwaysIdle(),
      new GatewaySummarizer(
        {
          gatewayUrl: gateway.url,
          gatewayKey: "",
          summaryModel: "fixture-model",
        },
        silentLogger(),
      ),
      { writeOutcome() {} },
      silentLogger(),
      clock,
      0,
    );
    processor.observe(sourcePath);

    try {
      const first = await processor.processAllObserved();
      expect(first.get(sourcePath)).toBe("summarized");
      expect(await processor.processAllObserved()).toEqual(new Map());
      const initial = db
        .prepare(
          `SELECT id, generated_at, state_summary
           FROM summaries WHERE model <> 'rules-extraction'`,
        )
        .get() as {
        id: number;
        generated_at: string;
        state_summary: string;
      };

      processor.observe(sourcePath, new Date(initial.generated_at));
      const covered = await processor.processAllObserved();
      expect(covered.get(sourcePath)).toBe("already-summarized");
      expect(await processor.processAllObserved()).toEqual(new Map());

      clock.advance(60_000);
      processor.observe(sourcePath, clock.now());
      const resumed = await processor.processAllObserved();
      expect(resumed.get(sourcePath)).toBe("summarized");
      expect(await processor.processAllObserved()).toEqual(new Map());

      const finalRows = db
        .prepare(
          `SELECT id, generated_at, state_summary
           FROM summaries WHERE model <> 'rules-extraction'`,
        )
        .all() as Array<{
        id: number;
        generated_at: string;
        state_summary: string;
      }>;
      expect(finalRows).toEqual([
        {
          id: initial.id,
          generated_at: "2026-07-29T12:01:00.000Z",
          state_summary: "Summary version 2.",
        },
      ]);
      expect(Date.parse(finalRows[0]!.generated_at)).toBeGreaterThan(
        Date.parse(initial.generated_at),
      );
      expect(
        db
          .prepare(
            "SELECT COUNT(*) AS count FROM summaries WHERE model = 'rules-extraction'",
          )
          .get(),
      ).toEqual({ count: 1 });
      expect(gateway.requests()).toHaveLength(2);
    } finally {
      db.close();
      await gateway.close();
    }
  });

  it("backfills only the newest unsummarized session per project in a bounded batch", async () => {
    const root = await temporaryDirectory("debrief-daemon-backfill-");
    temporaryDirectories.push(root);
    const oldSource = path.join(root, "old.jsonl");
    const latestSource = path.join(root, "latest.jsonl");
    await fs.writeFile(oldSource, "{}\n");
    await fs.writeFile(latestSource, "{}\n");
    const historicalTime = new Date("2026-07-29T01:00:00.000Z");
    await fs.utimes(oldSource, historicalTime, historicalTime);
    await fs.utimes(latestSource, historicalTime, historicalTime);
    const db = openDatabase(path.join(root, "debrief.db"));
    const project = db
      .prepare("INSERT INTO projects (path, name) VALUES (?, 'fixture-project')")
      .run(root);
    insertRulesSession(
      db,
      Number(project.lastInsertRowid),
      oldSource,
      "2026-07-28T01:00:00.000Z",
    );
    insertRulesSession(
      db,
      Number(project.lastInsertRowid),
      latestSource,
      "2026-07-29T01:00:00.000Z",
    );
    const processor = new SessionEndProcessor(
      db,
      alwaysIdle(),
      new GatewaySummarizer(
        {
          gatewayUrl: "",
          gatewayKey: "",
          summaryModel: "fixture-model",
        },
        silentLogger(),
      ),
      { writeOutcome() {} },
      silentLogger(),
      new FakeClock(Date.parse("2026-07-30T12:00:00.000Z")),
      0,
    );

    expect(await processor.seedLatestUnsummarized(1)).toBe(1);
    expect(await processor.processAllObserved()).toEqual(
      new Map([[latestSource, "degraded"]]),
    );
    const finals = db
      .prepare(
        `SELECT sessions.source_path
         FROM summaries
         JOIN sessions ON sessions.id = summaries.session_id
         WHERE summaries.model <> 'rules-extraction'`,
      )
      .all() as Array<{ source_path: string }>;
    expect(finals).toEqual([{ source_path: latestSource }]);
    expect(await processor.seedLatestUnsummarized(1)).toBe(0);
    db.close();
  });

  it("suppresses a missing newest backfill source until the watcher observes it again", async () => {
    const root = await temporaryDirectory("debrief-daemon-missing-backfill-");
    temporaryDirectories.push(root);
    const availableSource = path.join(root, "available.jsonl");
    const olderSource = path.join(root, "older.jsonl");
    const missingSource = path.join(root, "missing-latest.jsonl");
    await fs.writeFile(availableSource, "{}\n");
    await fs.writeFile(olderSource, "{}\n");
    const historicalTime = new Date("2026-07-29T01:00:00.000Z");
    await fs.utimes(availableSource, historicalTime, historicalTime);
    await fs.utimes(olderSource, historicalTime, historicalTime);
    const db = openDatabase(path.join(root, "debrief.db"));
    const availableProject = db
      .prepare("INSERT INTO projects (path, name) VALUES (?, 'available')")
      .run(path.join(root, "available-project"));
    insertRulesSession(
      db,
      Number(availableProject.lastInsertRowid),
      availableSource,
      "2026-07-29T02:00:00.000Z",
    );
    const missingProject = db
      .prepare("INSERT INTO projects (path, name) VALUES (?, 'missing')")
      .run(path.join(root, "missing-project"));
    insertRulesSession(
      db,
      Number(missingProject.lastInsertRowid),
      olderSource,
      "2026-07-28T01:00:00.000Z",
    );
    insertRulesSession(
      db,
      Number(missingProject.lastInsertRowid),
      missingSource,
      "2026-07-29T03:00:00.000Z",
    );
    const warnings: Array<Record<string, unknown>> = [];
    const baseLogger = silentLogger();
    const logger = {
      debug: baseLogger.debug.bind(baseLogger),
      error: baseLogger.error.bind(baseLogger),
      info: baseLogger.info.bind(baseLogger),
      warn(object: Record<string, unknown>) {
        warnings.push(object);
      },
    };
    const processor = new SessionEndProcessor(
      db,
      alwaysIdle(),
      new GatewaySummarizer(
        {
          gatewayUrl: "",
          gatewayKey: "",
          summaryModel: "fixture-model",
        },
        logger,
      ),
      { writeOutcome() {} },
      logger,
      new FakeClock(Date.parse("2026-07-30T12:00:00.000Z")),
      0,
    );

    expect(await processor.seedLatestUnsummarized(1)).toBe(1);
    expect(warnings).toEqual([
      expect.objectContaining({
        event: "backfill_candidate_stat_failed",
        sourcePath: missingSource,
        suppressed: true,
      }),
    ]);
    expect(await processor.processAllObserved()).toEqual(
      new Map([[availableSource, "degraded"]]),
    );

    expect(await processor.seedLatestUnsummarized(1)).toBe(0);
    expect(await processor.seedLatestUnsummarized(1)).toBe(0);
    expect(warnings).toHaveLength(1);
    expect(
      db
        .prepare(
          `SELECT COUNT(*) AS count
           FROM summaries
           JOIN sessions ON sessions.id = summaries.session_id
           WHERE summaries.model <> 'rules-extraction'
             AND sessions.source_path = ?`,
        )
        .get(olderSource),
    ).toEqual({ count: 0 });

    await fs.writeFile(missingSource, "{}\n");
    expect(await processor.seedLatestUnsummarized(1)).toBe(0);
    expect(await processor.processAllObserved()).toEqual(new Map());
    processor.observe(missingSource);
    expect(await processor.processAllObserved()).toEqual(
      new Map([[missingSource, "degraded"]]),
    );
    expect(warnings).toHaveLength(1);
    db.close();
  });

  it("processes observed sessions with bounded concurrency of 4 while preserving newer observations", async () => {
    const root = await temporaryDirectory("debrief-daemon-concurrency-");
    temporaryDirectories.push(root);
    const db = openDatabase(path.join(root, "debrief.db"));
    const sources: string[] = [];
    for (let index = 0; index < 6; index += 1) {
      const dir = path.join(root, `proj-${index}`);
      await fs.mkdir(dir, { recursive: true });
      const sourcePath = path.join(dir, `session-${index}.jsonl`);
      await fs.writeFile(sourcePath, "{}\n");
      seedSession(db, sourcePath);
      sources.push(sourcePath);
    }

    const clock = new FakeClock(Date.parse("2026-07-29T12:00:00.000Z"));
    let active = 0;
    let maxActive = 0;
    const processor = new SessionEndProcessor(
      db,
      alwaysIdle(),
      {
        async summarize(input) {
          active += 1;
          maxActive = Math.max(maxActive, active);
          if (input.projectPath === path.dirname(sources[0]!)) {
            processor.observe(sources[0]!, new Date(clock.now().getTime() + 60_000));
          }
          await new Promise((resolve) => setTimeout(resolve, 20));
          active -= 1;
          return successfulResult(`Summary for ${path.basename(input.projectPath)}.`);
        },
      },
      { writeOutcome() {} },
      silentLogger(),
      clock,
      0,
    );

    try {
      for (const sourcePath of sources) {
        processor.observe(sourcePath);
      }
      const results = await processor.processAllObserved();
      expect(results.size).toBe(6);
      for (const sourcePath of sources) {
        expect(results.get(sourcePath)).toBe("summarized");
      }
      expect(maxActive).toBe(4);

      // sources[0] received a newer observation while in flight, so it stays queued.
      clock.advance(60_000);
      const secondPass = await processor.processAllObserved();
      expect([...secondPass.entries()]).toEqual([[sources[0], "summarized"]]);
    } finally {
      db.close();
    }
  });
});

function seedSession(
  db: ReturnType<typeof openDatabase>,
  sourcePath: string,
  brainLinked = false,
): void {
  const project = db
    .prepare(
      `INSERT INTO projects (path, name, brain_linked)
       VALUES (?, 'fixture-project', ?)`,
    )
    .run(path.dirname(sourcePath), brainLinked ? 1 : 0);
  const session = db
    .prepare(
      `INSERT INTO sessions (
         project_id, tool, source_path, started_at, ended_at, git_branch
       ) VALUES (?, 'codex', ?, ?, ?, 'phase-2/daemon')`,
    )
    .run(
      Number(project.lastInsertRowid),
      sourcePath,
      "2026-07-29T01:00:00.000Z",
      "2026-07-29T01:05:00.000Z",
    );
  db.prepare(
    `INSERT INTO summaries (
       session_id, project_id, generated_at, model, state_summary,
       open_items, next_steps, decisions, key_files, blocked
     ) VALUES (?, ?, ?, 'rules-extraction', ?, '[]', '[]', '[]', ?, 0)`,
  ).run(
    Number(session.lastInsertRowid),
    Number(project.lastInsertRowid),
    "2026-07-29T01:05:00.000Z",
    JSON.stringify({
      version: 1,
      digest: "Deterministic extraction remains intact.",
      messages: [],
      git: null,
    }),
    JSON.stringify(["src/daemon.ts"]),
  );
}

function insertRulesSession(
  db: ReturnType<typeof openDatabase>,
  projectId: number,
  sourcePath: string,
  endedAt: string,
): void {
  const session = db
    .prepare(
      `INSERT INTO sessions (
         project_id, tool, source_path, started_at, ended_at
       ) VALUES (?, 'codex', ?, ?, ?)`,
    )
    .run(projectId, sourcePath, endedAt, endedAt);
  db.prepare(
    `INSERT INTO summaries (
       session_id, project_id, generated_at, model, state_summary,
       open_items, next_steps, decisions, key_files, blocked
     ) VALUES (?, ?, ?, 'rules-extraction', ?, '[]', '[]', '[]', '[]', 0)`,
  ).run(
    Number(session.lastInsertRowid),
    projectId,
    endedAt,
    JSON.stringify({
      version: 1,
      digest: `Extraction for ${path.basename(sourcePath)}`,
      messages: [],
      git: null,
    }),
  );
}

interface FinalFixture {
  id: number;
  generated_at: string;
  model: string;
  state_summary: string;
  open_items: string;
  next_steps: string;
  decisions: string;
  key_files: string;
  blocked: number;
  blocked_reason: string | null;
  acknowledged: number;
}

function insertFallback(
  db: ReturnType<typeof openDatabase>,
  sourcePath: string,
  generatedAt: string,
  acknowledged: number,
): FinalFixture {
  const session = db
    .prepare("SELECT id, project_id FROM sessions WHERE source_path = ?")
    .get(sourcePath) as { id: number; project_id: number };
  const inserted = db.prepare(
    `INSERT INTO summaries (
       session_id, project_id, generated_at, model, state_summary,
       open_items, next_steps, decisions, key_files, blocked,
       blocked_reason, acknowledged
     ) VALUES (?, ?, ?, 'rules-fallback', 'Stored fallback.',
               '["keep-open"]', '["keep-next"]', '["keep-decision"]',
               '["keep-file"]', 1, 'keep-blocker', ?)`,
  ).run(session.id, session.project_id, generatedAt, acknowledged);
  return readFinalById(db, Number(inserted.lastInsertRowid));
}

function readFinal(
  db: ReturnType<typeof openDatabase>,
  sourcePath: string,
): FinalFixture {
  const row = db.prepare(
    `SELECT summaries.id
     FROM summaries
     JOIN sessions ON sessions.id = summaries.session_id
     WHERE sessions.source_path = ?
       AND summaries.model <> 'rules-extraction'
     ORDER BY COALESCE(summaries.generated_at, '') DESC, summaries.id DESC
     LIMIT 1`,
  ).get(sourcePath) as { id: number };
  return readFinalById(db, row.id);
}

function readFinalById(
  db: ReturnType<typeof openDatabase>,
  id: number,
): FinalFixture {
  return db.prepare(
    `SELECT id, generated_at, model, state_summary, open_items, next_steps,
            decisions, key_files, blocked, blocked_reason, acknowledged
     FROM summaries WHERE id = ?`,
  ).get(id) as FinalFixture;
}

function sessionProjectId(
  db: ReturnType<typeof openDatabase>,
  sourcePath: string,
): number {
  const row = db.prepare(
    "SELECT project_id FROM sessions WHERE source_path = ?",
  ).get(sourcePath) as { project_id: number };
  return row.project_id;
}

function validSummary(stateSummary: string): SummaryResult["summary"] {
  return {
    state_summary: stateSummary,
    open_items: [],
    next_steps: [],
    decisions: [],
    key_files: [],
    blocked: false,
    blocked_reason: null,
  };
}

function successfulResult(stateSummary: string): SummaryResult {
  return {
    summary: validSummary(stateSummary),
    model: "fixture-model",
    degraded: false,
    attempts: 1,
  };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for Mem0 call");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function alwaysIdle(): LiveStatusProvider {
  return {
    poll: async () => [],
    isProjectLive: () => false,
  };
}

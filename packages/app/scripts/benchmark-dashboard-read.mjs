import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import os from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  OVERVIEW_QUERY_WITH_USAGE,
  PROJECT_DETAIL_QUERY_WITH_USAGE,
  loadDashboardOverview,
  loadDashboardProjectDetail,
} from "../src/data/dashboard-query.ts";

const PROJECT_COUNT = 1_000;
const NORMAL_SESSION_COUNT = 12;
const HOTSPOT_PROJECT_ID = PROJECT_COUNT;
const HOTSPOT_SESSION_COUNT = 3_600;
const WARMUP_COUNT = 3;
const SAMPLE_COUNT = 20;
const OVERVIEW_P95_BUDGET_MS = 300;
const command = "pnpm --filter @debrief/app test:performance";
const workspace = resolve(import.meta.dirname, "../../..");
const directory = mkdtempSync(join(tmpdir(), "debrief-dashboard-benchmark-"));
const databasePath = join(directory, "fixture.db");
let database;

try {
  database = new DatabaseSync(databasePath);
  createFixture(database);
  const fixtureHash = sha256(readFileSync(databasePath));
  const reader = {
    async select(query, bindValues = []) {
      return database.prepare(query).all(...bindValues);
    },
  };
  const messages = {
    projectMissing: "Project missing",
    summaryUnavailable: "Summary unavailable",
  };

  const overviewPlan = database
    .prepare(`EXPLAIN QUERY PLAN ${OVERVIEW_QUERY_WITH_USAGE}`)
    .all();
  const detailPlan = database
    .prepare(`EXPLAIN QUERY PLAN ${PROJECT_DETAIL_QUERY_WITH_USAGE}`)
    .all(HOTSPOT_PROJECT_ID);

  for (let index = 0; index < WARMUP_COUNT; index += 1) {
    await loadDashboardOverview(reader, messages.summaryUnavailable);
    await loadDashboardProjectDetail(reader, HOTSPOT_PROJECT_ID, messages);
  }

  const overviewSamples = [];
  const detailSamples = [];
  let overview;
  let detail;
  for (let index = 0; index < SAMPLE_COUNT; index += 1) {
    let started = process.hrtime.bigint();
    overview = await loadDashboardOverview(reader, messages.summaryUnavailable);
    overviewSamples.push(elapsedMilliseconds(started));
    started = process.hrtime.bigint();
    detail = await loadDashboardProjectDetail(
      reader,
      HOTSPOT_PROJECT_ID,
      messages,
    );
    detailSamples.push(elapsedMilliseconds(started));
  }

  const overviewIds = new Set(overview.map((project) => project.id));
  const detailScoped = detail.sessions.every(
    (session) => session.projectId === HOTSPOT_PROJECT_ID,
  );
  const overviewStats = statistics(overviewSamples);
  const detailStats = statistics(detailSamples);
  const overviewPass =
    overview.length === PROJECT_COUNT &&
    overviewIds.size === PROJECT_COUNT &&
    overviewStats.p95Milliseconds < OVERVIEW_P95_BUDGET_MS;
  const detailPass =
    detail.project.id === HOTSPOT_PROJECT_ID &&
    detail.sessions.length === HOTSPOT_SESSION_COUNT &&
    detailScoped;

  const receipt = {
    schemaVersion: 1,
    kind: "debrief-dashboard-read-benchmark",
    capturedAt: new Date().toISOString(),
    command,
    repository: {
      commit: run("git", ["rev-parse", "HEAD"]),
      branch: run("git", ["branch", "--show-current"]),
      dirty: run("git", ["status", "--porcelain"]) !== "",
      dirtyState: lines(run("git", ["status", "--porcelain"])),
    },
    host: {
      platform: os.platform(),
      architecture: os.arch(),
      cpu: os.cpus()[0]?.model ?? "unknown",
      logicalCpuCount: os.cpus().length,
      memoryBytes: os.totalmem(),
      osVersion: optionalRun("sw_vers", ["-productVersion"]),
      powerSource: optionalRun("pmset", ["-g", "batt"]).split("\n")[0],
    },
    toolchain: {
      node: process.version,
      pnpm: optionalRun("pnpm", ["--version"]),
      rustc: optionalRun("/opt/homebrew/opt/rustup/bin/rustc", ["--version"]),
      cargo: optionalRun("/opt/homebrew/opt/rustup/bin/cargo", ["--version"]),
      sqlite: database.prepare("SELECT sqlite_version() AS version").get().version,
      chrome: optionalRun(
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        ["--version"],
      ),
    },
    fixture: {
      sha256: fixtureHash,
      databaseBytes: statSync(databasePath).size,
      migrationSha256: sha256(
        readFileSync(resolve(workspace, "packages/core/migrations/001_initial.sql")),
      ),
      creationExcludedFromTiming: true,
      shape: fixtureShape(database),
    },
    measurement: {
      clock: "process.hrtime.bigint monotonic",
      warmupsPerQuery: WARMUP_COUNT,
      samplesPerQuery: SAMPLE_COUNT,
      overview: {
        definition: "exact overview SQL plus JavaScript row mapping",
        querySha256: sha256(OVERVIEW_QUERY_WITH_USAGE),
        returnedRows: overview.length,
        uniqueProjectIds: overviewIds.size,
        rawMilliseconds: overviewSamples,
        ...overviewStats,
        p95BudgetMilliseconds: OVERVIEW_P95_BUDGET_MS,
        pass: overviewPass,
        queryPlan: overviewPlan,
      },
      hotspotDetail: {
        definition: "bound hotspot detail SQL plus JavaScript row mapping",
        projectId: HOTSPOT_PROJECT_ID,
        querySha256: sha256(PROJECT_DETAIL_QUERY_WITH_USAGE),
        returnedRows: detail.sessions.length,
        unrelatedReturnedRows: detail.sessions.filter(
          (session) => session.projectId !== HOTSPOT_PROJECT_ID,
        ).length,
        rawMilliseconds: detailSamples,
        ...detailStats,
        scopedResultPass: detailPass,
        fullScansRecorded: detailPlan.some((row) => /\bSCAN\b/u.test(row.detail)),
        queryPlan: detailPlan,
      },
    },
    verdict: {
      pass: overviewPass && detailPass,
      overviewLocalRegressionBudgetPass: overviewPass,
      hotspotScopedResultContractPass: detailPass,
      claimBoundary:
        "Controlled-host local regression evidence only; query plans record physical scans.",
    },
  };

  process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
  if (!receipt.verdict.pass) process.exitCode = 1;
} finally {
  database?.close();
  rmSync(directory, { recursive: true, force: true });
}

function createFixture(db) {
  db.exec(readFileSync(resolve(workspace, "packages/core/migrations/001_initial.sql"), "utf8"));
  const insertProject = db.prepare(
    `INSERT INTO projects
       (id, path, name, client, pinned, hidden, brain_linked, last_activity_at)
     VALUES (?, ?, ?, ?, ?, 0, 0, ?)`,
  );
  const insertSession = db.prepare(
    `INSERT INTO sessions
       (id, project_id, tool, source_path, started_at, ended_at, git_branch, scan_offset)
     VALUES (?, ?, ?, ?, ?, ?, ?, 100)`,
  );
  const insertSummary = db.prepare(
    `INSERT INTO summaries
       (id, session_id, project_id, generated_at, model, state_summary,
        open_items, next_steps, decisions, key_files, blocked,
        blocked_reason, acknowledged)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
  );
  const insertUsage = db.prepare(
    `INSERT INTO session_usage
       (session_id, provider, model, input_tokens, base_input_tokens,
        cache_read_input_tokens, cache_creation_input_tokens, output_tokens,
        reasoning_output_tokens, provider_total_tokens, total_tokens,
        observed_at, coverage, covered_from_offset, covered_to_offset)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'complete', 0, 100)`,
  );
  const insertLive = db.prepare(
    `INSERT INTO live_status (project_id, pid, tool, tmux_target, detected_at)
     VALUES (?, ?, ?, ?, ?)`,
  );

  let sessionId = 0;
  let summaryId = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    for (let projectId = 1; projectId <= PROJECT_COUNT; projectId += 1) {
      const projectTimestamp = timestamp(projectId * 10_000);
      insertProject.run(
        projectId,
        `/fixture/project-${projectId}`,
        `project-${projectId}`,
        projectId % 4 === 0 ? `client-${projectId % 25}` : null,
        projectId % 11 === 0 ? 1 : 0,
        projectTimestamp,
      );
      if ((projectId - 1) % 20 < 3) {
        insertLive.run(
          projectId,
          10_000 + projectId,
          projectId % 2 === 0 ? "codex" : "claude-code",
          `fixture:${projectId}.0`,
          projectTimestamp,
        );
      }
      const count =
        projectId === HOTSPOT_PROJECT_ID
          ? HOTSPOT_SESSION_COUNT
          : NORMAL_SESSION_COUNT;
      for (let ordinal = 1; ordinal <= count; ordinal += 1) {
        sessionId += 1;
        const tool = sessionId % 2 === 0 ? "codex" : "claude-code";
        const endedAt = timestamp(projectId * 10_000);
        insertSession.run(
          sessionId,
          projectId,
          tool,
          `/fixture/sessions/${sessionId}.jsonl`,
          timestamp(projectId * 10_000 - 3_600),
          endedAt,
          `fixture/project-${projectId}`,
        );
        summaryId += 1;
        insertSummary.run(
          summaryId,
          sessionId,
          projectId,
          endedAt,
          "rules-extraction",
          `Rules summary ${sessionId}`,
          "[]",
          "[]",
          "[]",
          "[]",
          0,
          null,
        );
        summaryId += 1;
        insertSummary.run(
          summaryId,
          sessionId,
          projectId,
          endedAt,
          sessionId % 10 === 0 ? "rules-fallback" : "fixture-model",
          `Final summary ${sessionId} with deterministic fixture text.`,
          '["Verify query scope","Preserve read-only behavior"]',
          '["Run the focused gate"]',
          '["Keep the five-second fallback poll"]',
          '["packages/app/src/data/dashboard-query.ts"]',
          sessionId % 37 === 0 ? 1 : 0,
          sessionId % 37 === 0 ? "Fixture blocker" : null,
        );
        if (sessionId % 20 === 0) {
          insertUsage.run(
            sessionId,
            tool,
            "fixture-model",
            1_000 + sessionId,
            700,
            300,
            0,
            200,
            50,
            1_200 + sessionId,
            1_200 + sessionId,
            endedAt,
          );
        }
      }
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function fixtureShape(db) {
  const count = (table) => db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count;
  return {
    projects: count("projects"),
    normalProjects: PROJECT_COUNT - 1,
    sessionsPerNormalProject: NORMAL_SESSION_COUNT,
    hotspotProjectId: HOTSPOT_PROJECT_ID,
    hotspotSessions: HOTSPOT_SESSION_COUNT,
    sessions: count("sessions"),
    summaries: count("summaries"),
    summaryShapesPerSession: 2,
    usageRows: count("session_usage"),
    usagePercentTarget: 5,
    liveStatusRows: count("live_status"),
    liveStatusPercentTarget: 15,
  };
}

function timestamp(offsetSeconds) {
  return new Date(Date.UTC(2026, 0, 1) + offsetSeconds * 1_000).toISOString();
}

function elapsedMilliseconds(started) {
  return Number((Number(process.hrtime.bigint() - started) / 1_000_000).toFixed(3));
}

function statistics(samples) {
  const sorted = [...samples].sort((left, right) => left - right);
  return {
    p50Milliseconds: percentile(sorted, 0.5),
    p95Milliseconds: percentile(sorted, 0.95),
    maxMilliseconds: sorted.at(-1),
  };
}

function percentile(sorted, fraction) {
  return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)];
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function run(executable, commandArguments) {
  return execFileSync(executable, commandArguments, {
    cwd: workspace,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function optionalRun(executable, commandArguments) {
  try {
    return run(executable, commandArguments);
  } catch {
    return "unavailable";
  }
}

function lines(value) {
  return value ? value.split("\n") : [];
}

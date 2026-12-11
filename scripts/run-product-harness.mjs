#!/usr/bin/env node

import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const configPath = resolve(repoRoot, "docs/agent-harness/harness.config.json");
const artifactRoot = resolve(repoRoot, "artifacts/harness");
const currentPath = resolve(artifactRoot, "current.json");

function parseArgs(argv) {
  const [command = "status", ...rest] = argv;
  const options = {};
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    if (token === "--") continue;
    if (!token.startsWith("--")) throw new Error(`Unexpected argument: ${token}`);
    const key = token.slice(2);
    const next = rest[index + 1];
    if (!next || next.startsWith("--")) options[key] = true;
    else {
      options[key] = next;
      index += 1;
    }
  }
  return { command, options };
}

function iso(value = Date.now()) {
  return new Date(value).toISOString();
}

function cleanRunId(value) {
  const runId = value ?? iso().replaceAll(":", "-").replaceAll(".", "-");
  if (!/^[A-Za-z0-9_-]+$/.test(runId)) {
    throw new Error("Run id may contain only letters, numbers, underscores, and hyphens.");
  }
  return runId;
}

function insideRepo(value) {
  if (!value) return undefined;
  if (isAbsolute(value)) throw new Error(`Artifact must be repo-relative: ${value}`);
  const target = resolve(repoRoot, value);
  const rel = relative(repoRoot, target);
  if (rel.startsWith("..") || isAbsolute(rel)) throw new Error(`Artifact leaves repository: ${value}`);
  return rel;
}

async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

async function atomicJson(path, value) {
  await mkdir(dirname(path), { recursive: true });
  const tempPath = `${path}.tmp`;
  await writeFile(tempPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(tempPath, path);
}

function runPaths(runId) {
  const directory = resolve(artifactRoot, "runs", runId);
  return {
    directory,
    state: resolve(directory, "state.json"),
    events: resolve(directory, "events.jsonl")
  };
}

async function loadCurrent() {
  const pointer = await readJson(currentPath).catch(() => null);
  if (!pointer?.runId) throw new Error("No harness run exists. Start with `pnpm harness init`. ");
  const paths = runPaths(pointer.runId);
  return { state: await readJson(paths.state), paths };
}

async function persist(state, paths) {
  state.updatedAt = iso();
  await atomicJson(paths.state, state);
  await atomicJson(currentPath, {
    schemaVersion: state.schemaVersion,
    runId: state.runId,
    status: state.status,
    stage: state.stages[state.stageIndex]?.id ?? "complete",
    deadlineAt: state.deadlineAt,
    updatedAt: state.updatedAt,
    stateFile: relative(repoRoot, paths.state)
  });
}

async function appendEvent(paths, event) {
  await mkdir(paths.directory, { recursive: true });
  await appendFile(paths.events, `${JSON.stringify({ at: iso(), ...event })}\n`, "utf8");
}

function evidenceList(raw) {
  if (!raw) return [];
  return raw.split(",").map((item) => insideRepo(item.trim())).filter(Boolean);
}

function printState(state, json = false) {
  if (json) {
    process.stdout.write(`${JSON.stringify(state, null, 2)}\n`);
    return;
  }
  const remainingMs = Math.max(0, Date.parse(state.deadlineAt) - Date.now());
  const required = state.gates.filter((gate) => gate.required);
  const passed = required.filter((gate) => gate.status === "pass").length;
  const stage = state.stages[state.stageIndex];
  process.stdout.write([
    `Run: ${state.runId}`,
    `Status: ${state.status}`,
    `Stage: ${stage?.id ?? "complete"}`,
    `Deadline: ${state.deadlineAt}`,
    `Remaining: ${Math.ceil(remainingMs / 60000)} minutes`,
    `Required gates: ${passed}/${required.length} passed`
  ].join("\n") + "\n");
}

async function commandInit(options, config) {
  const existing = await readJson(currentPath).catch(() => null);
  if (existing?.status === "active") {
    throw new Error(`Active run ${existing.runId} already exists; resume it instead of replacing it.`);
  }

  const runId = cleanRunId(options["run-id"]);
  const durationHours = Number(options["duration-hours"] ?? config.defaultDurationMinutes / 60);
  if (!Number.isFinite(durationHours) || durationHours <= 0 || durationHours > 24) {
    throw new Error("--duration-hours must be greater than 0 and no more than 24.");
  }

  const requestedStart = options["started-at"] ? Date.parse(String(options["started-at"])) : Date.now();
  if (!Number.isFinite(requestedStart) || requestedStart > Date.now() + 5 * 60 * 1000) {
    throw new Error("--started-at must be a valid ISO timestamp that is not in the future.");
  }
  const startedAt = requestedStart;
  const state = {
    schemaVersion: config.schemaVersion,
    product: config.product,
    runId,
    status: "active",
    startedAt: iso(startedAt),
    deadlineAt: iso(startedAt + durationHours * 60 * 60 * 1000),
    durationMinutes: durationHours * 60,
    stageIndex: 0,
    stages: config.stages.map((stage, index) => ({
      ...stage,
      status: index === 0 ? "active" : "pending",
      enteredAt: index === 0 ? iso(startedAt) : null,
      completedAt: null
    })),
    gates: config.gates.map((gate) => ({
      ...gate,
      status: "pending",
      summary: null,
      evidence: [],
      attempts: 0,
      updatedAt: null
    })),
    artifacts: [],
    updatedAt: iso(startedAt)
  };
  const paths = runPaths(runId);
  await persist(state, paths);
  await appendEvent(paths, { kind: "run-started", actor: "orchestrator", message: `Started ${durationHours}-hour harness run.` });
  printState(state, Boolean(options.json));
}

async function commandEvent(options) {
  const { state, paths } = await loadCurrent();
  if (!options.message) throw new Error("event requires --message.");
  const artifact = insideRepo(options.artifact);
  const event = {
    kind: String(options.kind ?? "note"),
    actor: String(options.actor ?? "orchestrator"),
    message: String(options.message),
    ...(artifact ? { artifact } : {})
  };
  await appendEvent(paths, event);
  if (artifact && !state.artifacts.includes(artifact)) state.artifacts.push(artifact);
  await persist(state, paths);
  process.stdout.write(`Recorded ${event.kind}.\n`);
}

async function commandGate(options) {
  const { state, paths } = await loadCurrent();
  const id = String(options.id ?? "");
  const status = String(options.status ?? "");
  if (!id || !["pass", "fail", "blocked", "pending"].includes(status)) {
    throw new Error("gate requires --id and --status pass|fail|blocked|pending.");
  }
  const gate = state.gates.find((candidate) => candidate.id === id);
  if (!gate) throw new Error(`Unknown gate: ${id}`);
  const evidence = evidenceList(options.evidence);
  gate.status = status;
  gate.summary = String(options.summary ?? "");
  gate.evidence = evidence;
  gate.attempts += 1;
  gate.updatedAt = iso();
  for (const artifact of evidence) {
    if (!state.artifacts.includes(artifact)) state.artifacts.push(artifact);
  }
  await appendEvent(paths, {
    kind: "gate",
    actor: String(options.actor ?? "orchestrator"),
    message: `${id} ${status}: ${gate.summary}`,
    evidence,
    attempt: gate.attempts
  });
  await persist(state, paths);
  process.stdout.write(`${id} is ${status}.\n`);
}

async function commandAdvance() {
  const { state, paths } = await loadCurrent();
  if (state.status !== "active") throw new Error(`Run is ${state.status}; it cannot advance.`);
  const current = state.stages[state.stageIndex];
  if (!current) throw new Error("No active stage remains.");
  const gate = state.gates.find((candidate) => candidate.id === current.gate);
  if (gate?.status !== "pass") {
    throw new Error(`Cannot advance: ${current.gate} is ${gate?.status ?? "missing"}.`);
  }
  current.status = "complete";
  current.completedAt = iso();
  state.stageIndex += 1;
  const next = state.stages[state.stageIndex];
  if (next) {
    next.status = "active";
    next.enteredAt = iso();
  }
  await appendEvent(paths, {
    kind: "stage-advanced",
    actor: "orchestrator",
    message: next ? `Advanced to ${next.id}.` : "All stages completed."
  });
  await persist(state, paths);
  printState(state);
}

async function commandFinish(options) {
  const { state, paths } = await loadCurrent();
  const missing = state.gates.filter((gate) => gate.required && gate.status !== "pass");
  if (missing.length > 0) {
    throw new Error(`Cannot finish; required gates not passed: ${missing.map((gate) => `${gate.id}:${gate.status}`).join(", ")}`);
  }
  state.status = "complete";
  state.completedAt = iso();
  for (const stage of state.stages) {
    if (stage.status !== "complete") {
      stage.status = "complete";
      stage.completedAt ??= state.completedAt;
    }
  }
  state.stageIndex = state.stages.length;
  await appendEvent(paths, { kind: "run-completed", actor: String(options.actor ?? "orchestrator"), message: String(options.summary ?? "All required gates passed.") });
  await persist(state, paths);
  printState(state, Boolean(options.json));
}

async function main() {
  const config = await readJson(configPath);
  const { command, options } = parseArgs(process.argv.slice(2));
  if (command === "init") return commandInit(options, config);
  if (command === "status") {
    const { state } = await loadCurrent();
    return printState(state, Boolean(options.json));
  }
  if (command === "event") return commandEvent(options);
  if (command === "gate") return commandGate(options);
  if (command === "advance") return commandAdvance();
  if (command === "finish") return commandFinish(options);
  throw new Error(`Unknown command: ${command}`);
}

main().catch((error) => {
  process.stderr.write(`AgentHarness error: ${error.message}\n`);
  process.exitCode = 1;
});

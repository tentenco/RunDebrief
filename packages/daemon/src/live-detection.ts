import path from "node:path";
import type {
  Clock,
  CommandRunner,
  DaemonLogger,
  DebriefDatabase,
  LiveProject,
  LiveStatusProvider,
} from "./types.js";
import { systemClock } from "./types.js";
import { systemCommandRunner } from "./command-runner.js";

const LSOF_PID_BATCH_SIZE = 64;

interface ProjectRow {
  id: number;
  path: string;
}

interface ResolvedProjectRow extends ProjectRow {
  resolvedPath: string;
}

interface StoredLiveStatusRow {
  project_id: number;
  pid: number | null;
  tool: string | null;
  tmux_target: string | null;
}

interface TmuxPane {
  cwd: string;
  target: string;
  tool: "claude-code" | "codex" | "antigravity" | null;
}

export class LiveProcessDetector implements LiveStatusProvider {
  private readonly liveProjectIds = new Set<number>();

  constructor(
    private readonly db: DebriefDatabase,
    private readonly logger: DaemonLogger,
    private readonly runner: CommandRunner = systemCommandRunner,
    private readonly clock: Clock = systemClock,
  ) {}

  async poll(): Promise<LiveProject[]> {
    const projects = (
      this.db
        .prepare("SELECT id, path FROM projects ORDER BY length(path) DESC")
        .all() as ProjectRow[]
    ).map((project) => ({
      ...project,
      resolvedPath: path.resolve(project.path),
    }));
    const live = new Map<number, LiveProject>();

    const processes = await this.agentProcesses();
    const cwds =
      processes.length > 0
        ? await this.processCwds(processes.map((proc) => proc.pid))
        : new Map<number, string>();

    for (const process of processes) {
      const cwd = cwds.get(process.pid);
      if (!cwd) continue;
      const project = matchProject(cwd, projects);
      if (!project) continue;
      live.set(project.id, {
        projectId: project.id,
        projectPath: project.path,
        pid: process.pid,
        tool: process.tool,
        tmuxTarget: null,
      });
    }

    for (const pane of await this.tmuxPanes()) {
      const project = matchProject(pane.cwd, projects);
      if (!project) continue;
      const existing = live.get(project.id);
      if (existing) {
        if (!existing.tmuxTarget) existing.tmuxTarget = pane.target;
      } else if (pane.tool) {
        live.set(project.id, {
          projectId: project.id,
          projectPath: project.path,
          pid: null,
          tool: pane.tool,
          tmuxTarget: pane.target,
        });
      }
    }

    const values = [...live.values()];
    const sortedValues = [...values].sort(
      (left, right) => left.projectId - right.projectId,
    );
    const existingRows = this.db
      .prepare(
        `SELECT project_id, pid, tool, tmux_target
         FROM live_status
         ORDER BY project_id ASC`,
      )
      .all() as StoredLiveStatusRow[];

    if (!sameLiveStatus(existingRows, sortedValues)) {
      const detectedAt = this.clock.now().toISOString();
      const persist = this.db.transaction(() => {
        this.db.prepare("DELETE FROM live_status").run();
        const insert = this.db.prepare(
          `INSERT INTO live_status (
             project_id, pid, tool, tmux_target, detected_at
           ) VALUES (?, ?, ?, ?, ?)`,
        );
        for (const status of sortedValues) {
          insert.run(
            status.projectId,
            status.pid,
            status.tool,
            status.tmuxTarget,
            detectedAt,
          );
        }
      });
      persist();
    }

    this.liveProjectIds.clear();
    for (const status of values) this.liveProjectIds.add(status.projectId);
    this.logger.debug(
      { event: "live_status_polled", liveProjects: values.length },
      "Live agent status refreshed",
    );
    return values;
  }

  isProjectLive(projectId: number): boolean {
    return this.liveProjectIds.has(projectId);
  }

  private async agentProcesses(): Promise<
    Array<{ pid: number; tool: "claude-code" | "codex" | "antigravity" }>
  > {
    try {
      const result = await this.runner.run(
        "ps",
        ["-axo", "pid=,command="],
        { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 },
      );
      const processes: Array<{
        pid: number;
        tool: "claude-code" | "codex" | "antigravity";
      }> = [];
      for (const line of result.stdout.split("\n")) {
        const match = /^\s*(\d+)\s+(.+)$/.exec(line);
        if (!match?.[1] || !match[2]) continue;
        const tool = detectTool(match[2]);
        if (!tool) continue;
        processes.push({ pid: Number(match[1]), tool });
      }
      return processes;
    } catch (error) {
      this.logger.warn(
        {
          event: "process_poll_failed",
          reason: error instanceof Error ? error.message : String(error),
        },
        "Process detection failed; continuing daemon cycle",
      );
      return [];
    }
  }

  private async processCwds(pids: readonly number[]): Promise<Map<number, string>> {
    const cwds = new Map<number, string>();
    const uniquePids = [...new Set(pids)];

    for (let offset = 0; offset < uniquePids.length; offset += LSOF_PID_BATCH_SIZE) {
      const batch = uniquePids.slice(offset, offset + LSOF_PID_BATCH_SIZE);
      try {
        const result = await this.runner.run(
          "lsof",
          ["-a", "-p", batch.join(","), "-d", "cwd", "-Fn"],
          { timeout: 10_000, maxBuffer: 1024 * 1024 },
        );
        parseLsofCwdOutput(result.stdout, cwds);
      } catch (error) {
        const partialStdout =
          typeof error === "object" &&
          error !== null &&
          "stdout" in error &&
          typeof error.stdout === "string"
            ? error.stdout
            : "";
        if (partialStdout) {
          parseLsofCwdOutput(partialStdout, cwds);
        }
        this.logger.debug(
          {
            event: "process_cwd_unavailable",
            pids: batch,
            reason: error instanceof Error ? error.message : String(error),
          },
          "Could not resolve process cwd",
        );
      }
    }

    return cwds;
  }

  private async tmuxPanes(): Promise<TmuxPane[]> {
    try {
      const result = await this.runner.run(
        "tmux",
        [
          "list-panes",
          "-a",
          "-F",
          "#{pane_current_path}\t#{session_name}:#{window_index}.#{pane_index}\t#{pane_current_command}",
        ],
        { timeout: 10_000, maxBuffer: 2 * 1024 * 1024 },
      );
      return result.stdout
        .split("\n")
        .map((line) => line.split("\t"))
        .filter(
          (parts): parts is [string, string, string] =>
            parts.length === 3 && Boolean(parts[0] && parts[1]),
        )
        .map(([cwd, target, command]) => ({
          cwd,
          target,
          tool: detectTool(command),
        }));
    } catch (error) {
      this.logger.debug(
        {
          event: "tmux_poll_unavailable",
          reason: error instanceof Error ? error.message : String(error),
        },
        "No tmux panes detected",
      );
      return [];
    }
  }
}

function parseLsofCwdOutput(stdout: string, cwds: Map<number, string>): void {
  let currentPid: number | null = null;
  for (const line of stdout.split("\n")) {
    if (line.startsWith("p")) {
      const parsed = Number(line.slice(1).trim());
      currentPid = Number.isInteger(parsed) && parsed > 0 ? parsed : null;
    } else if (line.startsWith("n") && currentPid !== null) {
      const cwd = line.slice(1).trim();
      if (cwd && !cwds.has(currentPid)) {
        cwds.set(currentPid, cwd);
      }
    }
  }
}

function sameLiveStatus(
  existing: readonly StoredLiveStatusRow[],
  next: readonly LiveProject[],
): boolean {
  if (existing.length !== next.length) return false;
  for (let index = 0; index < existing.length; index += 1) {
    const prev = existing[index]!;
    const curr = next[index]!;
    if (
      prev.project_id !== curr.projectId ||
      prev.pid !== curr.pid ||
      prev.tool !== curr.tool ||
      prev.tmux_target !== curr.tmuxTarget
    ) {
      return false;
    }
  }
  return true;
}

function detectTool(command: string): "claude-code" | "codex" | "antigravity" | null {
  const normalized = command.toLowerCase();
  if (/(^|[\/\s])(?:agy|antigravity)(?:\s|$)/.test(normalized)) return "antigravity";
  if (/(^|[\/\s])claude(?:\s|$)/.test(normalized)) return "claude-code";
  if (/(^|[\/\s])codex(?:\s|$)/.test(normalized)) return "codex";
  return null;
}

function matchProject(
  cwd: string,
  projects: readonly ResolvedProjectRow[],
): ResolvedProjectRow | null {
  const resolvedCwd = path.resolve(cwd);
  for (const project of projects) {
    if (
      resolvedCwd === project.resolvedPath ||
      resolvedCwd.startsWith(`${project.resolvedPath}${path.sep}`)
    ) {
      return project;
    }
  }
  return null;
}

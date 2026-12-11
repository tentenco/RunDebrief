import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { CoreLogger, GitSnapshot } from "../types.js";

const execFileAsync = promisify(execFile);

export class GitAdapter {
  constructor(private readonly logger: CoreLogger) {}

  async inspect(projectPath: string): Promise<GitSnapshot | null> {
    const [statusResult, commitResult] = await Promise.allSettled([
      this.git(projectPath, ["status", "--porcelain=v2", "--branch"]),
      this.git(projectPath, ["log", "-1", "--format=%s%x00%cI"]),
    ]);

    if (statusResult.status !== "fulfilled") {
      this.logger.debug(
        {
          event: "non_git_project",
          projectPath,
          reason:
            statusResult.reason instanceof Error
              ? statusResult.reason.message
              : String(statusResult.reason),
        },
        "Skipping Git metadata for non-repository",
      );
      return null;
    }

    let branch: string | null = null;
    let dirty = false;
    for (const line of statusResult.value.split("\n")) {
      if (!line) continue;
      if (line.startsWith("# ")) {
        if (line.startsWith("# branch.head ")) {
          const head = line.slice("# branch.head ".length).trim();
          branch = head && head !== "(detached)" ? head : null;
        }
        continue;
      }
      dirty = true;
    }

    let lastCommitSubject: string | null = null;
    let lastCommitAt: string | null = null;
    if (commitResult.status === "fulfilled") {
      const [subject, committedAt] = commitResult.value.trim().split("\0");
      lastCommitSubject = subject || null;
      lastCommitAt = committedAt || null;
    }

    return { branch, dirty, lastCommitSubject, lastCommitAt };
  }

  private async git(cwd: string, args: string[]): Promise<string> {
    const result = await execFileAsync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: 10_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    return result.stdout;
  }
}

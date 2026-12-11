#!/usr/bin/env node
import {
  AntigravityAdapter,
  ClaudeCodeAdapter,
  CodexAdapter,
  createCoreLogger,
  GitAdapter,
  openDatabase,
  resolveRuntimePaths,
  Scanner,
} from "./index.js";

const TARGET_SOURCE_OPTION = "--target-source";
const MAX_TARGET_SOURCE_PATHS = 128;

async function main(): Promise<void> {
  const command = process.argv[2];
  if (command !== "scan") {
    process.stderr.write("Usage: debrief scan\n");
    process.exitCode = 1;
    return;
  }
  const targetSourcePaths = parseTargetSourcePaths(process.argv.slice(3));

  const paths = resolveRuntimePaths();
  const logger = createCoreLogger(paths.logDir);
  const db = openDatabase(paths.dbPath);
  const abortController = new AbortController();
  const handleInterrupt = (): void => {
    abortController.abort(new Error("Scan interrupted by SIGINT"));
  };
  process.once("SIGINT", handleInterrupt);

  try {
    const scanner = new Scanner(
      db,
      [
        new ClaudeCodeAdapter(paths.claudeProjectsRoot, logger),
        new CodexAdapter(paths.codexSessionsRoot, logger),
        new AntigravityAdapter(paths.antigravityConversationsRoot, logger),
      ],
      new GitAdapter(logger),
      logger,
    );
    const metrics = await scanner.scan({
      signal: abortController.signal,
      targetSourcePaths,
    });
    process.stdout.write(`${JSON.stringify(metrics)}\n`);
  } catch (error) {
    if (abortController.signal.aborted) {
      logger.info({ event: "scan_interrupted" }, "Debrief scan interrupted");
      process.stderr.write("debrief scan interrupted\n");
      process.exitCode = 130;
      return;
    }
    const reason = error instanceof Error ? error.message : String(error);
    logger.error(
      { event: "scan_fatal", reason },
      "Debrief scan failed unexpectedly",
    );
    process.stderr.write(`debrief scan failed: ${reason}\n`);
    process.exitCode = 1;
  } finally {
    process.removeListener("SIGINT", handleInterrupt);
    db.close();
  }
}

function parseTargetSourcePaths(args: string[]): string[] {
  const targets: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] !== TARGET_SOURCE_OPTION) continue;
    const value = args[index + 1];
    if (!value?.trim() || value.startsWith("--")) {
      throw new Error(`${TARGET_SOURCE_OPTION} requires a value`);
    }
    targets.push(value);
    if (targets.length > MAX_TARGET_SOURCE_PATHS) {
      throw new Error(
        `A scan accepts at most ${MAX_TARGET_SOURCE_PATHS} exact target sources`,
      );
    }
    index += 1;
  }
  return targets;
}

await main();

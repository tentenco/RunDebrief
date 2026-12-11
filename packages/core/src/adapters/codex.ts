import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type {
  CoreLogger,
  DiscoveredSessionSource,
  DiscoverOptions,
  ExtractedMessage,
  KnownSessionSource,
  ParseOptions,
  ParseResult,
  SessionAdapter,
  SessionDiscovery,
  SessionSource,
  TokenUsage,
  UsageBackfillResult,
} from "../types.js";
import {
  appendBoundedMessage,
  cleanMessageText,
  extractionFromParts,
  normalizeTouchedFile,
  readIncrementalJsonl,
  resolveJsonlTailStart,
  successfulParse,
} from "./incremental.js";
import {
  collectPathKeys,
  isObject,
  mapWithConcurrency,
  readBoundedHeader,
  scanBufferLines,
  throwIfAborted,
  type JsonObject,
} from "./shared.js";
import {
  codexTokenUsage,
  exactProviderIdentifier,
  preferCumulativeUsage,
} from "./usage.js";

import { patchFilePaths, staticExecPatches } from "./codex-tool-input.js";

const DISCOVERY_CONCURRENCY = 24;
const DISCOVERY_INITIAL_READ_LIMIT = 4 * 1024;
const DISCOVERY_READ_LIMIT = 64 * 1024;
const USAGE_TAIL_READ_LIMIT = 8 * 1024 * 1024;

const CWD_KEY_MARKER = Buffer.from('"cwd"');
const CODEX_TOKEN_COUNT_MARKER = Buffer.from('"token_count"');
const CODEX_TURN_CONTEXT_MARKER = Buffer.from('"turn_context"');

interface CodexUsageState {
  model: string | null;
  cumulativeUsage: TokenUsage | null;
}

export class CodexAdapter implements SessionAdapter {
  readonly tool = "codex" as const;

  constructor(
    private readonly sessionsRoot: string,
    private readonly logger: CoreLogger,
  ) {}

  async *discover(
    options?: DiscoverOptions,
  ): AsyncGenerator<SessionDiscovery> {
    throwIfAborted(options?.signal);
    const sourcePaths = await collectJsonlPaths(
      this.sessionsRoot,
      this.logger,
      options?.signal,
    );
    if (sourcePaths.length === 0) return;

    const knownSources = options?.knownSources;
    const discovered = await mapWithConcurrency(
      sourcePaths,
      DISCOVERY_CONCURRENCY,
      async (sourcePath): Promise<SessionDiscovery | null> => {
        const known = knownSources?.get(sourcePath);
        const metadata = await resolveCodexSessionMetadata(sourcePath, known);
        if (!metadata) {
          this.logger.warn(
            {
              event: "source_metadata_unavailable",
              tool: this.tool,
              sourcePath,
            },
            "Skipping session with unavailable file metadata",
          );
          return null;
        }
        const projectPath = metadata.projectPath;
        if (!projectPath || !path.isAbsolute(projectPath)) {
          this.logger.warn(
            { event: "project_path_missing", tool: this.tool, sourcePath },
            "Skipping Codex session without an absolute cwd",
          );
          return {
            sourcePath,
            projectPath: null,
            tool: this.tool,
            mtimeMs: metadata.mtimeMs,
            sourceSizeBytes: metadata.sourceSizeBytes,
            metadataBytesRead: metadata.metadataBytesRead,
          };
        }
        return {
          sourcePath,
          projectPath,
          tool: this.tool,
          mtimeMs: metadata.mtimeMs,
          sourceSizeBytes: metadata.sourceSizeBytes,
          metadataBytesRead: metadata.metadataBytesRead,
        };
      },
      options?.signal,
    );

    for (const item of discovered) {
      if (item !== null) yield item;
    }
  }

  async parseIncrement(
    source: SessionSource,
    scanOffset: number,
    options: ParseOptions = {},
  ): Promise<ParseResult> {
    const messages: ExtractedMessage[] = [];
    const touchedFiles = new Set<string>();
    const timestamps: {
      startedAt: string | null;
      endedAt: string | null;
    } = { startedAt: null, endedAt: null };
    const usageState: CodexUsageState = {
      model: null,
      cumulativeUsage: null,
    };

    const data = await readIncrementalJsonl(
      source.sourcePath,
      scanOffset,
      this.logger,
      {
        signal: options.signal,
        onRecord(unknownRecord) {
          if (!isObject(unknownRecord)) return;
          const timestamp =
            typeof unknownRecord.timestamp === "string"
              ? unknownRecord.timestamp
              : null;
          if (timestamp) {
            timestamps.startedAt =
              timestamps.startedAt === null ||
              timestamp < timestamps.startedAt
                ? timestamp
                : timestamps.startedAt;
            timestamps.endedAt =
              timestamps.endedAt === null ||
              timestamp > timestamps.endedAt
                ? timestamp
                : timestamps.endedAt;
          }

          collectCodexUsage(unknownRecord, timestamp, usageState);
          if (options.usageOnly) return;
          if (unknownRecord.type !== "response_item") return;
          const payload = isObject(unknownRecord.payload)
            ? unknownRecord.payload
            : null;
          if (!payload) return;

          if (
            payload.type === "message" &&
            (payload.role === "user" || payload.role === "assistant") &&
            Array.isArray(payload.content)
          ) {
            const textParts = payload.content
              .filter(isObject)
              .map((item) =>
                typeof item.text === "string"
                  ? item.text
                  : typeof item.input_text === "string"
                    ? item.input_text
                    : typeof item.output_text === "string"
                      ? item.output_text
                      : "",
              );
            const text = cleanMessageText(textParts.join(" "));
            if (text) {
              appendBoundedMessage(messages, {
                role: payload.role,
                text,
                timestamp,
              });
            }
          }

          if (
            payload.type === "custom_tool_call" &&
            typeof payload.input === "string"
          ) {
            if (payload.name === "exec" || payload.name === "functions.exec") {
              for (const patch of staticExecPatches(payload.input)) {
                collectPatchPaths(patch, source.projectPath, touchedFiles);
              }
            } else if (
              payload.name === "apply_patch" ||
              payload.name === "functions.apply_patch"
            ) {
              collectPatchPaths(payload.input, source.projectPath, touchedFiles);
            }
          } else if (
            (payload.type === "function_call" ||
              (payload.type === "custom_tool_call" && !("input" in payload))) &&
            typeof payload.arguments === "string"
          ) {
            // Legacy records keep their JSON-argument/path-key behavior.
            collectCodexToolPaths(
              payload.arguments,
              source.projectPath,
              touchedFiles,
            );
          }
        },
      },
    );
    if ("ok" in data) return data;

    return successfulParse(
      data,
      extractionFromParts(
        messages,
        touchedFiles,
        [timestamps.startedAt, timestamps.endedAt].filter(
          (timestamp): timestamp is string => timestamp !== null,
        ),
        null,
        {
          model: usageState.model,
          cumulativeUsage: usageState.cumulativeUsage,
          usageEvents: [],
        },
      ),
    );
  }

  async backfillUsage(
    source: DiscoveredSessionSource,
    options: ParseOptions = {},
  ): Promise<UsageBackfillResult> {
    let tail: {
      startOffset: number;
      sourceSize: number;
      alignmentBytesRead: number;
    };
    try {
      tail = await resolveJsonlTailStart(
        source.sourcePath,
        USAGE_TAIL_READ_LIMIT,
        options.signal,
      );
    } catch (error) {
      return {
        ok: false,
        bytesRead: 0,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    const usageState: CodexUsageState = {
      model: null,
      cumulativeUsage: null,
    };
    const data = await readIncrementalJsonl(
      source.sourcePath,
      tail.startOffset,
      this.logger,
      {
        signal: options.signal,
        lineFilter: isCodexUsageCandidateLine,
        onRecord(unknownRecord) {
          if (!isObject(unknownRecord)) return;
          const timestamp =
            typeof unknownRecord.timestamp === "string"
              ? unknownRecord.timestamp
              : null;
          collectCodexUsage(unknownRecord, timestamp, usageState);
        },
      },
    );
    if ("ok" in data) {
      return {
        ok: false,
        bytesRead: tail.alignmentBytesRead + data.bytesParsed,
        error: data.error,
      };
    }
    return {
      ok: true,
      bytesRead: tail.alignmentBytesRead + data.bytesParsed,
      coveredFromOffset: tail.startOffset,
      coveredToOffset: data.nextOffset,
      extraction: {
        model: usageState.model,
        cumulativeUsage: usageState.cumulativeUsage,
        usageEvents: [],
      },
    };
  }
}

function isCodexUsageCandidateLine(line: Buffer): boolean {
  return (
    line.includes(CODEX_TOKEN_COUNT_MARKER) ||
    line.includes(CODEX_TURN_CONTEXT_MARKER)
  );
}

function collectCodexUsage(
  record: JsonObject,
  timestamp: string | null,
  state: CodexUsageState,
): void {
  const payload = isObject(record.payload) ? record.payload : null;
  if (!payload) return;
  if (record.type === "turn_context") {
    const model = exactProviderIdentifier(payload.model);
    if (model !== null) state.model = model;
    return;
  }
  if (
    record.type !== "event_msg" ||
    payload.type !== "token_count" ||
    !isObject(payload.info)
  ) {
    return;
  }
  const usage = codexTokenUsage(
    payload.info.total_token_usage,
    timestamp,
  );
  if (usage !== null) {
    state.cumulativeUsage = preferCumulativeUsage(
      state.cumulativeUsage,
      usage,
    );
  }
}

async function collectJsonlPaths(
  root: string,
  logger: CoreLogger,
  signal?: AbortSignal,
): Promise<string[]> {
  const files: string[] = [];
  let pendingDirs: string[] = [root];

  while (pendingDirs.length > 0) {
    throwIfAborted(signal);
    const currentBatch = pendingDirs;
    pendingDirs = [];

    const results = await mapWithConcurrency(
      currentBatch,
      DISCOVERY_CONCURRENCY,
      async (dir) => {
        let entries: Dirent[];
        try {
          entries = await fs.readdir(dir, { withFileTypes: true });
        } catch (error) {
          logger.warn(
            {
              event: "source_root_unavailable",
              tool: "codex",
              path: dir,
              reason: error instanceof Error ? error.message : String(error),
            },
            "Codex source root unavailable",
          );
          return { subdirs: [] as string[], jsonlFiles: [] as string[] };
        }

        const subdirs: string[] = [];
        const jsonlFiles: string[] = [];
        for (const entry of entries) {
          const entryPath = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            subdirs.push(entryPath);
          } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
            jsonlFiles.push(entryPath);
          }
        }
        return { subdirs, jsonlFiles };
      },
      signal,
    );

    for (const result of results) {
      for (const subdir of result.subdirs) pendingDirs.push(subdir);
      for (const file of result.jsonlFiles) files.push(file);
    }
  }

  files.sort((left, right) => left.localeCompare(right));
  return files;
}

async function resolveCodexSessionMetadata(
  sourcePath: string,
  known: KnownSessionSource | undefined,
): Promise<{
  projectPath: string | null;
  mtimeMs: number;
  sourceSizeBytes: number;
  metadataBytesRead: number;
} | null> {
  if (known && path.isAbsolute(known.projectPath)) {
    try {
      const stat = await fs.stat(sourcePath);
      if (
        stat.size > 0 &&
        (known.sourceSizeBytes === undefined ||
          (known.sourceSizeBytes > 0 && stat.size >= known.sourceSizeBytes))
      ) {
        return {
          projectPath: known.projectPath,
          mtimeMs: stat.mtimeMs,
          sourceSizeBytes: stat.size,
          metadataBytesRead: 0,
        };
      }
    } catch {
      return null;
    }
  }
  return readCodexSessionMetadata(sourcePath);
}

async function readCodexSessionMetadata(sourcePath: string): Promise<{
  projectPath: string | null;
  mtimeMs: number;
  sourceSizeBytes: number;
  metadataBytesRead: number;
} | null> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(sourcePath, "r");
    const stat = await handle.stat();
    const { value, bytesRead } = await readBoundedHeader(
      handle,
      stat.size,
      DISCOVERY_INITIAL_READ_LIMIT,
      DISCOVERY_READ_LIMIT,
      scanCodexCwd,
    );
    return {
      projectPath: value,
      mtimeMs: stat.mtimeMs,
      sourceSizeBytes: stat.size,
      metadataBytesRead: bytesRead,
    };
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
}

function scanCodexCwd(
  buffer: Buffer,
  includeTrailingLine: boolean,
): string | null {
  return scanBufferLines(buffer, includeTrailingLine, (line) => {
    if (!line.includes(CWD_KEY_MARKER)) return null;
    const text = line.toString("utf8").trim();
    if (!text) return null;
    try {
      const record: unknown = JSON.parse(text);
      if (!isObject(record) || !isObject(record.payload)) return null;
      if (
        (record.type === "session_meta" || record.type === "turn_context") &&
        typeof record.payload.cwd === "string"
      ) {
        return record.payload.cwd;
      }
    } catch {
      return null;
    }
    return null;
  });
}

function collectCodexToolPaths(
  rawArguments: string,
  projectPath: string,
  output: Set<string>,
): void {
  let decoded: unknown;
  try {
    decoded = JSON.parse(rawArguments);
  } catch {
    decoded = rawArguments;
  }

  if (isObject(decoded)) {
    collectPathKeys(decoded, projectPath, output);
  }

  const patchText =
    typeof decoded === "string"
      ? decoded
      : isObject(decoded) && typeof decoded.input === "string"
        ? decoded.input
        : rawArguments;
  collectPatchPaths(patchText, projectPath, output);
}

function collectPatchPaths(
  patchText: string,
  projectPath: string,
  output: Set<string>,
): void {
  for (const candidate of patchFilePaths(patchText)) {
    const normalized = normalizeTouchedFile(candidate, projectPath);
    if (normalized) output.add(normalized);
  }
}

import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type {
  CoreLogger,
  DiscoveredSessionSource,
  DiscoverOptions,
  ExtractedMessage,
  ParseOptions,
  ParseResult,
  SessionAdapter,
  SessionDiscovery,
  SessionSource,
  SubagentUsageSource,
  TokenUsageEvent,
  UsageBackfillResult,
} from "../types.js";
import {
  appendBoundedMessage,
  cleanMessageText,
  extractionFromParts,
  readIncrementalJsonl,
  successfulParse,
} from "./incremental.js";
import {
  collectPathKeys,
  isObject,
  mapWithConcurrency,
  readBoundedHeader,
  scanBufferLines,
  throwIfAborted,
} from "./shared.js";
import {
  claudeTokenUsage,
  exactProviderIdentifier,
} from "./usage.js";

const DISCOVERY_CONCURRENCY = 24;
const SUBAGENT_CONCURRENCY = 8;
const MAX_SUBAGENT_FILES = 2_000;
const DISCOVERY_INITIAL_READ_LIMIT = 4 * 1024;
const DISCOVERY_READ_LIMIT = 64 * 1024;
const MAX_PATH_RESOLUTION_PROBES = 256;
const MAX_USAGE_EVENTS_PER_INCREMENT = 50_000;
const SYNTHETIC_MODEL_PLACEHOLDER = "<synthetic>";

const CWD_KEY_MARKER = Buffer.from('"cwd"');
const CLAUDE_ASSISTANT_MARKER = Buffer.from('"assistant"');
const CLAUDE_USAGE_MARKER = Buffer.from('"usage"');
const CLAUDE_MODEL_MARKER = Buffer.from('"model"');

interface DirEntryIndex {
  definiteDirs: Set<string>;
  maybeDirs: Set<string>;
  lowerNames: Set<string>;
}

interface PathResolutionCache {
  dirEntries: Map<string, Promise<DirEntryIndex | null>>;
  statDir: Map<string, Promise<boolean>>;
}

export class ClaudeCodeAdapter implements SessionAdapter {
  readonly tool = "claude-code" as const;

  constructor(
    private readonly projectsRoot: string,
    private readonly logger: CoreLogger,
  ) {}

  async *discover(
    options?: DiscoverOptions,
  ): AsyncGenerator<SessionDiscovery> {
    throwIfAborted(options?.signal);
    let projectDirectories: Dirent[];
    try {
      projectDirectories = await fs.readdir(this.projectsRoot, {
        withFileTypes: true,
      });
    } catch (error) {
      this.logger.warn(
        {
          event: "source_root_unavailable",
          tool: this.tool,
          path: this.projectsRoot,
          reason: error instanceof Error ? error.message : String(error),
        },
        "Claude Code source root unavailable",
      );
      return;
    }

    const directories = projectDirectories
      .filter((entry) => entry.isDirectory())
      .sort((left, right) => left.name.localeCompare(right.name));
    const pathCache: PathResolutionCache = {
      dirEntries: new Map(),
      statDir: new Map(),
    };
    const knownSources = options?.knownSources;

    const batches = await mapWithConcurrency(
      directories,
      DISCOVERY_CONCURRENCY,
      async (projectDirectory): Promise<SessionDiscovery[]> => {
        const encodedPath = projectDirectory.name;
        const directoryPath = path.join(this.projectsRoot, encodedPath);
        let entries: Dirent[];

        try {
          entries = await fs.readdir(directoryPath, { withFileTypes: true });
        } catch (error) {
          this.logger.warn(
            {
              event: "source_directory_unreadable",
              tool: this.tool,
              path: directoryPath,
              reason: error instanceof Error ? error.message : String(error),
            },
            "Skipping unreadable Claude Code project directory",
          );
          return [];
        }

        const subDirNames = new Set(
          entries
            .filter((entry) => entry.isDirectory())
            .map((entry) => entry.name),
        );
        const jsonlPaths = entries
          .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
          .map((entry) => path.join(directoryPath, entry.name))
          .sort((left, right) => left.localeCompare(right));
        if (jsonlPaths.length === 0) return [];

        const statResults = await mapWithConcurrency(
          jsonlPaths,
          DISCOVERY_CONCURRENCY,
          async (sourcePath) => {
            const fileMetadata = await readFileMetadata(
              sourcePath,
              this.tool,
              this.logger,
            );
            if (!fileMetadata) return null;
            const stem = path.basename(sourcePath, ".jsonl");
            const subagentUsageFiles = subDirNames.has(stem)
              ? await discoverClaudeSubagents(
                  path.join(directoryPath, stem, "subagents"),
                  options?.signal,
                )
              : undefined;
            const mtimeMs = subagentUsageFiles?.length
              ? Math.max(
                  fileMetadata.mtimeMs,
                  ...subagentUsageFiles.map((sub) => sub.mtimeMs),
                )
              : fileMetadata.mtimeMs;
            return {
              sourcePath,
              mtimeMs,
              sourceSizeBytes: fileMetadata.sourceSizeBytes,
              subagentUsageFiles,
            };
          },
          options?.signal,
        );
        const sessionFiles = statResults.filter(
          (
            item,
          ): item is {
            sourcePath: string;
            mtimeMs: number;
            sourceSizeBytes: number;
            subagentUsageFiles: SubagentUsageSource[] | undefined;
          } => item !== null,
        );
        if (sessionFiles.length === 0) return [];

        if (knownSources && knownSources.size > 0) {
          const knownCandidates = [...sessionFiles].sort(compareRecentFiles);
          for (const candidate of knownCandidates) {
            const known = knownSources.get(candidate.sourcePath);
            if (
              known &&
              path.isAbsolute(known.projectPath) &&
              candidate.sourceSizeBytes > 0 &&
              (known.sourceSizeBytes === undefined ||
                (known.sourceSizeBytes > 0 &&
                  candidate.sourceSizeBytes >= known.sourceSizeBytes))
            ) {
              return sessionFiles.map((file) => ({
                sourcePath: file.sourcePath,
                projectPath: known.projectPath,
                tool: this.tool,
                mtimeMs: file.mtimeMs,
                sourceSizeBytes: file.sourceSizeBytes,
                metadataBytesRead: 0,
                ...(file.subagentUsageFiles?.length
                  ? { subagentUsageFiles: file.subagentUsageFiles }
                  : {}),
              }));
            }
          }
        }

        const resolvedProjectPath = await resolveExistingClaudeProjectPath(
          encodedPath,
          pathCache,
        );
        const fallbackProjectPath =
          resolvedProjectPath ?? fallbackClaudeProjectPath(encodedPath);

        let headerProjectPath: string | null = null;
        const headerBytesBySource = new Map<string, number>();
        if (resolvedProjectPath === null) {
          const headerCandidates = [...sessionFiles].sort(compareRecentFiles);
          for (const candidate of headerCandidates) {
            throwIfAborted(options?.signal);
            const header = await readClaudeSessionHeader(candidate.sourcePath);
            headerBytesBySource.set(candidate.sourcePath, header.bytesRead);
            if (header.cwd) {
              headerProjectPath = header.cwd;
              break;
            }
          }
        }

        const projectPath =
          resolvedProjectPath ?? headerProjectPath ?? fallbackProjectPath;
        return sessionFiles.map((file) => ({
          sourcePath: file.sourcePath,
          projectPath,
          tool: this.tool,
          mtimeMs: file.mtimeMs,
          sourceSizeBytes: file.sourceSizeBytes,
          metadataBytesRead: headerBytesBySource.get(file.sourcePath) ?? 0,
          ...(file.subagentUsageFiles?.length
            ? { subagentUsageFiles: file.subagentUsageFiles }
            : {}),
        }));
      },
      options?.signal,
    );

    for (const batch of batches) {
      for (const item of batch) {
        yield item;
      }
    }
  }

  async parseIncrement(
    source: SessionSource,
    scanOffset: number,
    options: ParseOptions = {},
  ): Promise<ParseResult> {
    return this.parseClaudeSource(source, scanOffset, options);
  }

  async backfillUsage(
    source: DiscoveredSessionSource,
    options: ParseOptions = {},
  ): Promise<UsageBackfillResult> {
    const parsed = await this.parseClaudeSource(
      source,
      0,
      {
        ...options,
        usageOnly: true,
      },
      isClaudeUsageCandidateLine,
    );
    if (!parsed.ok) {
      return {
        ok: false,
        bytesRead: parsed.bytesParsed,
        error: parsed.error,
      };
    }
    return {
      ok: true,
      bytesRead: parsed.bytesParsed,
      coveredFromOffset: 0,
      coveredToOffset: parsed.nextOffset,
      extraction: {
        model: parsed.extraction.model,
        cumulativeUsage: null,
        usageEvents: parsed.extraction.usageEvents,
      },
    };
  }

  async parseSubagentUsage(
    source: DiscoveredSessionSource,
    subagents: readonly SubagentUsageSource[],
    options: ParseOptions = {},
  ): Promise<UsageBackfillResult> {
    if (subagents.length === 0) {
      return {
        ok: true,
        bytesRead: 0,
        coveredFromOffset: 0,
        coveredToOffset: source.sourceSizeBytes,
        extraction: { model: null, cumulativeUsage: null, usageEvents: [] },
      };
    }

    const results = await mapWithConcurrency(
      subagents,
      SUBAGENT_CONCURRENCY,
      async (subagent) => {
        const parsed = await this.parseClaudeSource(
          {
            sourcePath: subagent.sourcePath,
            projectPath: source.projectPath,
            tool: this.tool,
          },
          0,
          { ...options, usageOnly: true },
          isClaudeUsageCandidateLine,
        );
        return { subagent, parsed };
      },
      options.signal,
    );

    let bytesRead = 0;
    const usageEvents = new Map<string, TokenUsageEvent>();
    for (const { subagent, parsed } of results) {
      if (!parsed.ok) continue;
      bytesRead += parsed.bytesParsed;
      for (const event of parsed.extraction.usageEvents) {
        const providerMessageId = namespacedSubagentMessageId(
          subagent.agentId,
          event.providerMessageId,
        );
        usageEvents.set(providerMessageId, {
          ...event,
          providerMessageId,
        });
      }
    }

    return {
      ok: true,
      bytesRead,
      coveredFromOffset: 0,
      coveredToOffset: source.sourceSizeBytes,
      extraction: {
        // Keep model null so subagent models never overwrite the parent session's
        // headline model; each event in session_usage_events retains its exact model.
        model: null,
        cumulativeUsage: null,
        usageEvents: [...usageEvents.values()],
      },
    };
  }

  private async parseClaudeSource(
    source: SessionSource,
    scanOffset: number,
    options: ParseOptions,
    lineFilter?: (line: Buffer) => boolean,
  ): Promise<ParseResult> {
    const messages: ExtractedMessage[] = [];
    const touchedFiles = new Set<string>();
    const timestamps: {
      startedAt: string | null;
      endedAt: string | null;
    } = { startedAt: null, endedAt: null };
    let gitBranch: string | null = null;
    let model: string | null = null;
    const usageEvents = new Map<string, TokenUsageEvent>();

    const data = await readIncrementalJsonl(
      source.sourcePath,
      scanOffset,
      this.logger,
      {
        signal: options.signal,
        lineFilter,
        onRecord(unknownRecord) {
          if (!isObject(unknownRecord)) return;
          const record = unknownRecord;
          if (
            typeof record.gitBranch === "string" &&
            record.gitBranch.trim()
          ) {
            gitBranch = record.gitBranch;
          }
          const timestamp =
            typeof record.timestamp === "string" ? record.timestamp : null;
          if (timestamp) {
            timestamps.startedAt =
              timestamps.startedAt === null ||
              timestamp < timestamps.startedAt
                ? timestamp
                : timestamps.startedAt;
            timestamps.endedAt =
              timestamps.endedAt === null || timestamp > timestamps.endedAt
                ? timestamp
                : timestamps.endedAt;
          }

          const recordType = record.type;
          if (recordType !== "user" && recordType !== "assistant") return;
          const message = isObject(record.message) ? record.message : null;
          if (!message) return;
          if (recordType === "assistant") {
            const messageModel = exactClaudeModelIdentifier(message.model);
            if (messageModel !== null) model = messageModel;
            const providerMessageId = exactProviderIdentifier(message.id);
            const usage = claudeTokenUsage(message.usage, timestamp);
            if (providerMessageId !== null && usage !== null) {
              if (
                !usageEvents.has(providerMessageId) &&
                usageEvents.size >= MAX_USAGE_EVENTS_PER_INCREMENT
              ) {
                throw new Error(
                  `Claude usage event limit exceeded (${MAX_USAGE_EVENTS_PER_INCREMENT})`,
                );
              }
              usageEvents.set(providerMessageId, {
                ...usage,
                providerMessageId,
                model: messageModel,
              });
            }
          }

          if (options.usageOnly) return;

          const textParts: string[] = [];
          const content = message.content;
          if (typeof content === "string") {
            textParts.push(content);
          } else if (Array.isArray(content)) {
            for (const block of content) {
              if (!isObject(block)) continue;
              if (typeof block.text === "string") textParts.push(block.text);
              if (block.type === "tool_use" && isObject(block.input)) {
                collectPathKeys(block.input, source.projectPath, touchedFiles);
              }
            }
          }

          const text = cleanMessageText(textParts.join(" "));
          if (text) {
            appendBoundedMessage(messages, {
              role: recordType,
              text,
              timestamp,
            });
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
        gitBranch,
        {
          model,
          cumulativeUsage: null,
          usageEvents: [...usageEvents.values()],
        },
      ),
    );
  }
}

function isClaudeUsageCandidateLine(line: Buffer): boolean {
  return (
    line.includes(CLAUDE_ASSISTANT_MARKER) &&
    (line.includes(CLAUDE_USAGE_MARKER) || line.includes(CLAUDE_MODEL_MARKER))
  );
}

async function readClaudeSessionHeader(
  sourcePath: string,
): Promise<{ cwd: string | null; bytesRead: number }> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(sourcePath, "r");
    const stat = await handle.stat();
    const { value, bytesRead } = await readBoundedHeader(
      handle,
      stat.size,
      DISCOVERY_INITIAL_READ_LIMIT,
      DISCOVERY_READ_LIMIT,
      scanClaudeCwd,
    );
    return { cwd: value, bytesRead };
  } catch {
    return { cwd: null, bytesRead: 0 };
  } finally {
    await handle?.close();
  }
}

function scanClaudeCwd(
  buffer: Buffer,
  includeTrailingLine: boolean,
): string | null {
  return scanBufferLines(buffer, includeTrailingLine, (line) => {
    if (!line.includes(CWD_KEY_MARKER)) return null;
    const text = line.toString("utf8").trim();
    if (!text) return null;
    try {
      const record: unknown = JSON.parse(text);
      if (
        isObject(record) &&
        typeof record.cwd === "string" &&
        path.isAbsolute(record.cwd)
      ) {
        return record.cwd;
      }
    } catch {
      return null;
    }
    return null;
  });
}

async function resolveExistingClaudeProjectPath(
  encodedPath: string,
  cache: PathResolutionCache,
): Promise<string | null> {
  const tokens = encodedPath.split("-").filter(Boolean);
  if (tokens.length === 0) return path.parse(process.cwd()).root;

  return resolveExistingPath(
    path.parse(process.cwd()).root,
    tokens,
    0,
    cache,
    new Set<string>(),
    { remaining: MAX_PATH_RESOLUTION_PROBES },
  );
}

function fallbackClaudeProjectPath(encodedPath: string): string {
  const tokens = encodedPath.split("-").filter(Boolean);
  return tokens.length === 0
    ? path.parse(process.cwd()).root
    : `${path.sep}${tokens.join(path.sep)}`;
}

async function resolveExistingPath(
  currentPath: string,
  tokens: string[],
  index: number,
  cache: PathResolutionCache,
  failedStates: Set<string>,
  probeBudget: { remaining: number },
): Promise<string | null> {
  if (index >= tokens.length) return currentPath;
  const stateKey = `${index}\0${currentPath}`;
  if (failedStates.has(stateKey)) return null;

  const dirIndex = await getDirEntryIndex(currentPath, cache);
  for (let end = tokens.length; end > index; end -= 1) {
    const segment = tokens.slice(index, end).join("-");
    const candidate = path.join(currentPath, segment);
    let isDir = false;

    if (dirIndex !== null) {
      if (dirIndex.definiteDirs.has(segment)) {
        isDir = true;
      } else if (
        dirIndex.maybeDirs.has(segment) ||
        dirIndex.lowerNames.has(segment.toLowerCase())
      ) {
        if (probeBudget.remaining <= 0) break;
        probeBudget.remaining -= 1;
        isDir = await isDirectoryCached(candidate, cache);
      }
    } else {
      if (probeBudget.remaining <= 0) break;
      probeBudget.remaining -= 1;
      isDir = await isDirectoryCached(candidate, cache);
    }

    if (!isDir) continue;
    const resolved = await resolveExistingPath(
      candidate,
      tokens,
      end,
      cache,
      failedStates,
      probeBudget,
    );
    if (resolved) return resolved;
  }

  failedStates.add(stateKey);
  return null;
}

function getDirEntryIndex(
  dirPath: string,
  cache: PathResolutionCache,
): Promise<DirEntryIndex | null> {
  let pending = cache.dirEntries.get(dirPath);
  if (!pending) {
    pending = fs
      .readdir(dirPath, { withFileTypes: true })
      .then((entries): DirEntryIndex => {
        const definiteDirs = new Set<string>();
        const maybeDirs = new Set<string>();
        const lowerNames = new Set<string>();
        for (const entry of entries) {
          if (entry.isDirectory()) {
            definiteDirs.add(entry.name);
            lowerNames.add(entry.name.toLowerCase());
          } else if (
            entry.isSymbolicLink() ||
            (!entry.isFile() &&
              !entry.isFIFO() &&
              !entry.isSocket() &&
              !entry.isBlockDevice() &&
              !entry.isCharacterDevice())
          ) {
            maybeDirs.add(entry.name);
            lowerNames.add(entry.name.toLowerCase());
          }
        }
        return { definiteDirs, maybeDirs, lowerNames };
      })
      .catch(() => null);
    cache.dirEntries.set(dirPath, pending);
  }
  return pending;
}

function isDirectoryCached(
  candidatePath: string,
  cache: PathResolutionCache,
): Promise<boolean> {
  let pending = cache.statDir.get(candidatePath);
  if (!pending) {
    pending = fs
      .stat(candidatePath)
      .then((stat) => stat.isDirectory())
      .catch(() => false);
    cache.statDir.set(candidatePath, pending);
  }
  return pending;
}

async function readFileMetadata(
  sourcePath: string,
  tool: "claude-code",
  logger: CoreLogger,
): Promise<{ mtimeMs: number; sourceSizeBytes: number } | null> {
  try {
    const stat = await fs.stat(sourcePath);
    return { mtimeMs: stat.mtimeMs, sourceSizeBytes: stat.size };
  } catch (error) {
    logger.warn(
      {
        event: "source_metadata_unavailable",
        tool,
        sourcePath,
        reason: error instanceof Error ? error.message : String(error),
      },
      "Skipping session with unavailable file metadata",
    );
    return null;
  }
}

function compareRecentFiles(
  left: { sourcePath: string; mtimeMs: number },
  right: { sourcePath: string; mtimeMs: number },
): number {
  if (left.mtimeMs !== right.mtimeMs) return right.mtimeMs - left.mtimeMs;
  return right.sourcePath.localeCompare(left.sourcePath);
}

function exactClaudeModelIdentifier(value: unknown): string | null {
  const model = exactProviderIdentifier(value);
  return model !== null &&
    model.trim().toLowerCase() !== SYNTHETIC_MODEL_PLACEHOLDER
    ? model
    : null;
}

async function discoverClaudeSubagents(
  subagentsDir: string,
  signal?: AbortSignal,
): Promise<SubagentUsageSource[] | undefined> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(subagentsDir, { withFileTypes: true });
  } catch {
    return undefined;
  }

  const candidateFiles = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
    .sort((left, right) => left.name.localeCompare(right.name))
    .slice(0, MAX_SUBAGENT_FILES);
  if (candidateFiles.length === 0) return undefined;

  const stated = await mapWithConcurrency(
    candidateFiles,
    SUBAGENT_CONCURRENCY,
    async (entry): Promise<SubagentUsageSource | null> => {
      const sourcePath = path.join(subagentsDir, entry.name);
      try {
        const stat = await fs.stat(sourcePath);
        if (!stat.isFile() || stat.size <= 0) return null;
        return {
          sourcePath,
          agentId: entry.name.slice(0, -".jsonl".length),
          mtimeMs: stat.mtimeMs,
          sourceSizeBytes: stat.size,
        };
      } catch {
        return null;
      }
    },
    signal,
  );
  const files = stated.filter(
    (item): item is SubagentUsageSource => item !== null,
  );
  return files.length > 0 ? files : undefined;
}

function namespacedSubagentMessageId(
  agentId: string,
  providerMessageId: string,
): string {
  const cleanAgentId = agentId.replace(/:/g, "_").slice(0, 128);
  const full = `subagent:${cleanAgentId}:${providerMessageId}`;
  return full.length <= 512 ? full : full.slice(0, 512);
}

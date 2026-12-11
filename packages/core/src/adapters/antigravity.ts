import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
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
  TokenUsageEvent,
  UsageBackfillResult,
} from "../types.js";
import { appendBoundedMessage, cleanMessageText, extractionFromParts } from "./incremental.js";
import {
  antigravityGenModel,
  antigravityMessage,
  antigravityStepUsage,
  antigravityTimestamp,
  protoBytes,
  protoFields,
  protoText,
} from "./antigravity-protobuf.js";
import { throwIfAborted } from "./shared.js";

const MAX_STEP_BYTES = 4 * 1024 * 1024;
const MAX_USAGE_EVENTS_PER_INCREMENT = 50_000;
const TERMINAL_STEP_STATUSES = new Set([3, 5, 6, 7]);

interface Step {
  idx: number;
  step_type: number;
  status: number;
  step_format: number;
  metadata: Buffer;
  step_payload: Buffer;
}

export class AntigravityAdapter implements SessionAdapter {
  readonly tool = "antigravity" as const;
  constructor(private readonly root: string, private readonly logger: CoreLogger) {}

  async *discover(options?: DiscoverOptions): AsyncGenerator<SessionDiscovery> {
    throwIfAborted(options?.signal);
    let entries;
    let resolvedRoot: string;
    try {
      entries = await fs.readdir(this.root, { withFileTypes: true });
      resolvedRoot = await fs.realpath(this.root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.logger.warn({ event: "antigravity_discovery_failed" }, "Cannot read Antigravity CLI sources");
      }
      return;
    }
    const knownSources = options?.knownSources;
    for (const entry of entries) {
      throwIfAborted(options?.signal);
      if (!entry.isFile() || !entry.name.endsWith(".db")) continue;
      const sourcePath = path.join(this.root, entry.name);
      let db: Database.Database | undefined;
      try {
        await this.validate(sourcePath, resolvedRoot);
        const stat = await fs.stat(sourcePath);
        const wal = await fs.stat(`${sourcePath}-wal`).catch(() => null);
        const mtimeMs = Math.max(stat.mtimeMs, wal?.mtimeMs ?? 0);
        const sourceSizeBytes = stat.size + (wal?.size ?? 0);
        const known = knownSources?.get(sourcePath);
        if (known && path.isAbsolute(known.projectPath) && stat.size > 0) {
          yield {
            tool: this.tool,
            sourcePath,
            projectPath: known.projectPath,
            mtimeMs,
            sourceSizeBytes,
            metadataBytesRead: 0,
          };
          continue;
        }
        db = new Database(sourcePath, { readonly: true, fileMustExist: true, timeout: 1_000 });
        const row = db
          .prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main' AND length(data) <= ?")
          .get(MAX_STEP_BYTES) as { data: Buffer } | undefined;
        let projectPath: string | null = null;
        if (row) {
          const workspace = protoBytes(protoFields(row.data), 1);
          const uri = workspace ? protoText(protoFields(workspace), 1) : null;
          if (uri?.startsWith("file://")) {
            const decoded = fileURLToPath(uri);
            if (path.isAbsolute(decoded) && !decoded.includes("\0")) projectPath = decoded;
          }
        }
        yield {
          tool: this.tool,
          sourcePath,
          projectPath,
          mtimeMs,
          sourceSizeBytes,
          metadataBytesRead: row?.data.length ?? 0,
        };
      } catch {
        this.logger.warn({ event: "antigravity_source_skipped", sourcePath }, "Skipping unreadable Antigravity conversation");
      } finally {
        db?.close();
      }
    }
  }

  async parseIncrement(source: SessionSource, scanOffset: number, options: ParseOptions = {}): Promise<ParseResult> {
    let db: Database.Database | undefined;
    try {
      options.signal?.throwIfAborted();
      await this.validate(source.sourcePath);
      db = new Database(source.sourcePath, { readonly: true, fileMustExist: true, timeout: 1_000 });
      db.exec("BEGIN");
      const end = (db.prepare("SELECT COALESCE(MAX(idx) + 1, 0) AS end FROM steps").get() as { end: number }).end;
      let nextOffset = Number.isSafeInteger(scanOffset) && scanOffset >= 0 && scanOffset <= end ? scanOffset : 0;
      const messages: ExtractedMessage[] = [];
      const timestamps: string[] = [];
      const usageEvents = new Map<string, TokenUsageEvent>();
      let lastModel: string | null = null;
      let bytesParsed = 0;

      if (nextOffset < end) {
        const modelByEnum = readModelMap(db);
        // Inspect sizes before fetching blobs, and stop at the first mutable step.
        const rows = db
          .prepare(
            "SELECT idx, step_type, status, step_format, length(metadata) AS metadata_size, length(step_payload) AS payload_size FROM steps WHERE idx >= ? ORDER BY idx",
          )
          .iterate(nextOffset);
        const get = db.prepare(
          "SELECT idx, step_type, status, step_format, metadata, CASE WHEN step_type IN (14,15) THEN step_payload ELSE X'' END AS step_payload FROM steps WHERE idx = ?",
        );
        for (const raw of rows) {
          options.signal?.throwIfAborted();
          const row = raw as {
            idx: number;
            step_type: number;
            status: number;
            step_format: number;
            metadata_size: number;
            payload_size: number;
          };
          if (!TERMINAL_STEP_STATUSES.has(row.status)) break;
          if (row.step_format !== 0) throw new Error("Unsupported Antigravity step encoding");
          if (row.metadata_size > MAX_STEP_BYTES || ([14, 15].includes(row.step_type) && row.payload_size > MAX_STEP_BYTES)) {
            throw new Error("Antigravity step exceeds limit");
          }
          const step = get.get(row.idx) as Step;
          const timestamp = antigravityTimestamp(step.metadata);
          if (timestamp) timestamps.push(timestamp);
          const usage = antigravityStepUsage(step.metadata, step.idx, timestamp, modelByEnum);
          if (usage) {
            if (usage.model !== null) lastModel = usage.model;
            if (!usageEvents.has(usage.providerMessageId) && usageEvents.size >= MAX_USAGE_EVENTS_PER_INCREMENT) {
              throw new Error(`Antigravity usage event limit exceeded (${MAX_USAGE_EVENTS_PER_INCREMENT})`);
            }
            usageEvents.set(usage.providerMessageId, usage);
          }
          if (!options.usageOnly) {
            const message = antigravityMessage(step.step_type, step.step_payload);
            if (message) appendBoundedMessage(messages, { ...message, text: cleanMessageText(message.text), timestamp });
          }
          bytesParsed += step.metadata.length + step.step_payload.length;
          nextOffset = row.idx + 1;
        }
      }

      return {
        ok: true,
        bytesParsed,
        nextOffset,
        extraction: extractionFromParts(messages, [], timestamps, null, {
          model: lastModel,
          cumulativeUsage: null,
          usageEvents: [...usageEvents.values()],
        }),
      };
    } catch (error) {
      options.signal?.throwIfAborted();
      this.logger.warn({ event: "antigravity_parse_failed", sourcePath: source.sourcePath }, "Cannot parse Antigravity conversation");
      return { ok: false, bytesParsed: 0, nextOffset: scanOffset, error: error instanceof Error ? error.message : String(error) };
    } finally {
      db?.close();
    }
  }

  async backfillUsage(source: DiscoveredSessionSource, options: ParseOptions = {}): Promise<UsageBackfillResult> {
    let db: Database.Database | undefined;
    try {
      options.signal?.throwIfAborted();
      await this.validate(source.sourcePath);
      db = new Database(source.sourcePath, { readonly: true, fileMustExist: true, timeout: 1_000 });
      db.exec("BEGIN");
      const end = (db.prepare("SELECT COALESCE(MAX(idx) + 1, 0) AS end FROM steps").get() as { end: number }).end;
      const modelByEnum = readModelMap(db);
      const usageEvents = new Map<string, TokenUsageEvent>();
      let lastModel: string | null = null;
      let bytesRead = 0;

      // Uses Antigravity's idx_steps_step_type index to read only generation step metadata.
      const rows = db
        .prepare(
          "SELECT idx, status, step_format, length(metadata) AS metadata_size FROM steps WHERE step_type IN (15, 23) ORDER BY idx",
        )
        .iterate();
      const getMeta = db.prepare("SELECT metadata FROM steps WHERE idx = ?");
      for (const raw of rows) {
        options.signal?.throwIfAborted();
        const row = raw as { idx: number; status: number; step_format: number; metadata_size: number };
        if (!TERMINAL_STEP_STATUSES.has(row.status)) continue;
        if (row.step_format !== 0) continue;
        if (!row.metadata_size || row.metadata_size > MAX_STEP_BYTES) continue;
        const metaRow = getMeta.get(row.idx) as { metadata: Buffer } | undefined;
        if (!metaRow?.metadata) continue;
        bytesRead += metaRow.metadata.length;
        const timestamp = antigravityTimestamp(metaRow.metadata);
        const usage = antigravityStepUsage(metaRow.metadata, row.idx, timestamp, modelByEnum);
        if (!usage) continue;
        if (usage.model !== null) lastModel = usage.model;
        if (!usageEvents.has(usage.providerMessageId) && usageEvents.size >= MAX_USAGE_EVENTS_PER_INCREMENT) {
          throw new Error(`Antigravity usage event limit exceeded (${MAX_USAGE_EVENTS_PER_INCREMENT})`);
        }
        usageEvents.set(usage.providerMessageId, usage);
      }

      return {
        ok: true,
        bytesRead,
        coveredFromOffset: 0,
        coveredToOffset: end,
        extraction: {
          model: lastModel,
          cumulativeUsage: null,
          usageEvents: [...usageEvents.values()],
        },
      };
    } catch (error) {
      options.signal?.throwIfAborted();
      this.logger.warn({ event: "antigravity_usage_backfill_failed", sourcePath: source.sourcePath }, "Cannot backfill Antigravity usage");
      return { ok: false, bytesRead: 0, error: error instanceof Error ? error.message : String(error) };
    } finally {
      db?.close();
    }
  }

  private async validate(sourcePath: string, resolvedRoot?: string): Promise<void> {
    const root = resolvedRoot ?? (await fs.realpath(this.root));
    const source = await fs.realpath(sourcePath);
    if (path.dirname(source) !== root || path.extname(source) !== ".db") {
      throw new Error("Antigravity source outside allowed root");
    }
  }
}

function readModelMap(db: Database.Database): Map<number, string> {
  const map = new Map<number, string>();
  try {
    const rows = db
      .prepare("SELECT data FROM gen_metadata WHERE length(data) <= ? ORDER BY idx ASC")
      .iterate(MAX_STEP_BYTES);
    for (const raw of rows) {
      const data = (raw as { data: Buffer }).data;
      if (!Buffer.isBuffer(data) || data.length === 0) continue;
      const entry = antigravityGenModel(data);
      if (entry) map.set(entry.modelEnum, entry.modelName);
    }
  } catch {
    // Older fixtures or partial snapshots without gen_metadata still parse usage safely.
  }
  return map;
}

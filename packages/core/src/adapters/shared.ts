import type fs from "node:fs/promises";

export interface JsonObject {
  [key: string]: unknown;
}

export function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortReason(signal);
}

export function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new DOMException("The scan was aborted", "AbortError");
}

export function normalizeTouchedFile(
  value: string,
  projectPath: string,
): string | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes("\n") || trimmed.includes("\0")) return null;

  const normalizedProject = projectPath.replace(/\/+$/, "");
  if (trimmed.startsWith("/")) {
    if (!trimmed.startsWith(`${normalizedProject}/`)) return null;
    return trimmed.slice(normalizedProject.length + 1);
  }

  const relative = trimmed.replace(/^\.\//, "");
  if (
    relative === ".." ||
    relative.startsWith("../") ||
    relative.startsWith("~")
  ) {
    return null;
  }

  return relative || null;
}

export function collectPathKeys(
  value: JsonObject,
  projectPath: string,
  output: Set<string>,
): void {
  for (const [key, child] of Object.entries(value)) {
    if (
      typeof child === "string" &&
      (key === "file_path" || key === "path" || key === "notebook_path")
    ) {
      const normalized = normalizeTouchedFile(child, projectPath);
      if (normalized) output.add(normalized);
      continue;
    }

    if (isObject(child)) {
      collectPathKeys(child, projectPath, output);
    } else if (Array.isArray(child)) {
      for (const item of child) {
        if (isObject(item)) collectPathKeys(item, projectPath, output);
      }
    }
  }
}

export async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  if (items.length === 0) return;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  let nextIndex = 0;

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        throwIfAborted(signal);
        const index = nextIndex;
        nextIndex += 1;
        if (index >= items.length) return;
        await worker(items[index]!, index);
      }
    }),
  );
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  await runWithConcurrency(
    items,
    limit,
    async (item, index) => {
      results[index] = await worker(item, index);
    },
    signal,
  );
  return results;
}

export async function readBoundedHeader<T>(
  handle: fs.FileHandle,
  fileSize: number,
  initialLimit: number,
  maxLimit: number,
  scanBuffer: (buffer: Buffer, includeTrailingLine: boolean) => T | null,
): Promise<{ value: T | null; bytesRead: number }> {
  const firstLength = Math.min(fileSize, initialLimit);
  if (firstLength === 0) return { value: null, bytesRead: 0 };

  const firstBuffer = Buffer.allocUnsafe(firstLength);
  const { bytesRead: firstRead } = await handle.read(
    firstBuffer,
    0,
    firstLength,
    0,
  );
  const firstComplete = firstRead >= fileSize;
  const firstMatch = scanBuffer(
    firstBuffer.subarray(0, firstRead),
    firstComplete,
  );
  if (firstMatch !== null || firstComplete || firstRead >= maxLimit) {
    return { value: firstMatch, bytesRead: firstRead };
  }

  const maxLength = Math.min(fileSize, maxLimit);
  const remaining = maxLength - firstRead;
  if (remaining <= 0) {
    return { value: null, bytesRead: firstRead };
  }

  const fullBuffer = Buffer.allocUnsafe(firstRead + remaining);
  firstBuffer.copy(fullBuffer, 0, 0, firstRead);
  const { bytesRead: extraRead } = await handle.read(
    fullBuffer,
    firstRead,
    remaining,
    firstRead,
  );
  const totalRead = firstRead + extraRead;
  const match = scanBuffer(fullBuffer.subarray(0, totalRead), true);
  return { value: match, bytesRead: totalRead };
}

export function scanBufferLines<T>(
  buffer: Buffer,
  includeTrailingLine: boolean,
  inspectLine: (line: Buffer) => T | null,
): T | null {
  let start = 0;
  let newlineIndex: number;
  while ((newlineIndex = buffer.indexOf(0x0a, start)) !== -1) {
    const line = buffer.subarray(start, newlineIndex);
    if (line.length > 0) {
      const found = inspectLine(line);
      if (found !== null) return found;
    }
    start = newlineIndex + 1;
  }
  if (includeTrailingLine && start < buffer.length) {
    return inspectLine(buffer.subarray(start));
  }
  return null;
}

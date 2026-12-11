import { describe, expect, it } from "vitest";
import type { ScanMetrics } from "@debrief/core";
import { DebriefDaemon } from "../daemon.js";
import type { SessionEndProcessor } from "../session-end.js";
import type { DaemonLogger, LiveStatusProvider } from "../types.js";
import type { SessionFileWatcher } from "../watcher.js";

describe("DebriefDaemon lifecycle", () => {
  it("dispatches fallback recovery exactly once per daemon cycle", async () => {
    let fallbackCycles = 0;
    const processor = {
      seedLatestUnsummarized: async () => 0,
      processAllObserved: async () => new Map(),
      async processDueFallbacks() {
        fallbackCycles += 1;
        return "none";
      },
    } as unknown as SessionEndProcessor;
    const daemon = new DebriefDaemon(
      { scan: async () => emptyMetrics() },
      { poll: async () => [], isProjectLive: () => false },
      processor,
      { start() {}, async close() {} } as unknown as SessionFileWatcher,
      silentDaemonLogger(),
      60_000,
    );

    await daemon.start();
    await daemon.runCycle();
    await daemon.stop();

    expect(fallbackCycles).toBe(2);
  });

  it("aborts an in-flight scan before waiting for shutdown", async () => {
    let scanSignal: AbortSignal | undefined;
    let scanStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      scanStarted = resolve;
    });
    const scanner = {
      scan: ({ signal }: { signal?: AbortSignal } = {}) => {
        scanSignal = signal;
        scanStarted();
        return new Promise<never>((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => reject(signal.reason),
            { once: true },
          );
        });
      },
    };
    let watcherClosed = false;
    const watcher = {
      start() {},
      async close() {
        watcherClosed = true;
      },
    } as unknown as SessionFileWatcher;
    const processor = {
      seedLatestUnsummarized: async () => 0,
      processAllObserved: async () => new Map(),
      processDueFallbacks: async () => "none",
    } as unknown as SessionEndProcessor;
    const live: LiveStatusProvider = {
      poll: async () => [],
      isProjectLive: () => false,
    };
    const logger = silentDaemonLogger();
    const daemon = new DebriefDaemon(
      scanner,
      live,
      processor,
      watcher,
      logger,
      60_000,
    );

    const startPromise = daemon.start();
    await started;
    await daemon.stop();
    await startPromise;

    expect(scanSignal?.aborted).toBe(true);
    expect(watcherClosed).toBe(true);
  });

  it("keeps a same-source watcher event queued when it arrives during a child scan", async () => {
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    let scans = 0;
    const scanTargets: string[][] = [];
    const sourcePath = "/tmp/new-session.jsonl";
    const scanner = {
      async scan(options: { targetSourcePaths?: readonly string[] } = {}) {
        scans += 1;
        scanTargets.push([...(options.targetSourcePaths ?? [])]);
        if (scans !== 2) return emptyMetrics();
        firstStarted();
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        return emptyMetrics();
      },
    };
    const daemon = testDaemon(scanner);

    await daemon.start();
    daemon.noteSessionObserved(sourcePath, new Date());
    const scanning = daemon.runCycle();
    await started;
    daemon.noteSessionObserved(sourcePath, new Date(Date.now() + 1));
    releaseFirst();
    await scanning;
    await daemon.runCycle();
    await daemon.stop();

    expect(scans).toBe(3);
    expect(scanTargets).toEqual([[], [sourcePath], [sourcePath]]);
  });

  it("retains exact targets after failure and clears them after success", async () => {
    let scans = 0;
    const scanTargets: string[][] = [];
    const sourcePath = "/tmp/retry-session.jsonl";
    const scanner = {
      async scan(options: { targetSourcePaths?: readonly string[] } = {}) {
        scans += 1;
        scanTargets.push([...(options.targetSourcePaths ?? [])]);
        if (scans === 2) throw new Error("fixture child failed");
        return emptyMetrics();
      },
    };
    const daemon = testDaemon(scanner);

    await daemon.start();
    daemon.noteSessionObserved(sourcePath, new Date());
    await daemon.runCycle();
    await daemon.runCycle();
    await daemon.runCycle();
    await daemon.stop();

    expect(scanTargets).toEqual([[], [sourcePath], [sourcePath]]);
  });

  it("clears pending target intent when a source is removed", async () => {
    const scanTargets: string[][] = [];
    const forgotten: string[] = [];
    const scanner = {
      async scan(options: { targetSourcePaths?: readonly string[] } = {}) {
        scanTargets.push([...(options.targetSourcePaths ?? [])]);
        return emptyMetrics();
      },
    };
    const daemon = testDaemon(scanner, forgotten);
    const sourcePath = "/tmp/removed-session.jsonl";

    await daemon.start();
    daemon.noteSessionObserved(sourcePath, new Date());
    daemon.noteSessionRemoved(sourcePath);
    await daemon.runCycle();
    await daemon.stop();

    expect(scanTargets).toEqual([[], []]);
    expect(forgotten).toEqual([sourcePath]);
  });
});

function silentDaemonLogger(): DaemonLogger {
  return {
    debug() {},
    error() {},
    info() {},
    warn() {},
  };
}

function testDaemon(scanner: {
  scan(options?: {
    signal?: AbortSignal;
    targetSourcePaths?: readonly string[];
  }): Promise<ScanMetrics>;
}, forgotten: string[] = []): DebriefDaemon {
  const processor = {
    observe() {},
    forget(sourcePath: string) {
      forgotten.push(sourcePath);
    },
    seedLatestUnsummarized: async () => 0,
    processAllObserved: async () => new Map(),
    processDueFallbacks: async () => "none",
  } as unknown as SessionEndProcessor;
  const live: LiveStatusProvider = {
    poll: async () => [],
    isProjectLive: () => false,
  };
  const watcher = {
    start() {},
    async close() {},
  } as unknown as SessionFileWatcher;
  return new DebriefDaemon(
    scanner,
    live,
    processor,
    watcher,
    silentDaemonLogger(),
    60_000,
  );
}

function emptyMetrics(): ScanMetrics {
  return {
    discoveredFiles: 0,
    discoveredSourceBytes: 0,
    metadataBytesRead: 0,
    selectedFiles: 0,
    selectedSourceBytes: 0,
    deferredFiles: 0,
    parsedFiles: 0,
    unchangedFiles: 0,
    skippedFiles: 0,
    parsedBytes: 0,
    projectCount: 0,
  };
}

import { useCallback, useEffect, useState } from "react";

const INITIAL_VISIBLE_ITEMS = 24;
const IDLE_BATCH_ITEMS = 16;
const IDLE_TIMEOUT_MS = 120;
const FALLBACK_DELAY_MS = 32;

interface ProgressState {
  key: string;
  limit: number;
}

type IdleWindow = Window & {
  requestIdleCallback?: (
    callback: () => void,
    options?: { timeout: number },
  ) => number;
  cancelIdleCallback?: (handle: number) => void;
};

export interface ProgressiveListState {
  visibleCount: number;
  complete: boolean;
  revealThrough(index: number): void;
}

export function useProgressiveList(
  total: number,
  resetKey: string,
): ProgressiveListState {
  const initialLimit = Math.min(total, INITIAL_VISIBLE_ITEMS);
  const [progress, setProgress] = useState<ProgressState>(() => ({
    key: resetKey,
    limit: initialLimit,
  }));
  const visibleCount =
    progress.key === resetKey
      ? Math.min(total, Math.max(initialLimit, progress.limit))
      : initialLimit;

  useEffect(() => {
    if (progress.key !== resetKey) {
      setProgress({ key: resetKey, limit: initialLimit });
      return;
    }
    if (visibleCount >= total) return;

    const idleWindow = window as IdleWindow;
    const advance = () => {
      setProgress((current) => {
        const currentLimit =
          current.key === resetKey
            ? Math.min(total, Math.max(initialLimit, current.limit))
            : initialLimit;
        return {
          key: resetKey,
          limit: Math.min(total, currentLimit + IDLE_BATCH_ITEMS),
        };
      });
    };

    if (idleWindow.requestIdleCallback) {
      const handle = idleWindow.requestIdleCallback(advance, {
        timeout: IDLE_TIMEOUT_MS,
      });
      return () => idleWindow.cancelIdleCallback?.(handle);
    }

    const handle = window.setTimeout(advance, FALLBACK_DELAY_MS);
    return () => window.clearTimeout(handle);
  }, [initialLimit, progress.key, resetKey, total, visibleCount]);

  const revealThrough = useCallback(
    (index: number) => {
      const requestedLimit = Math.min(
        total,
        Math.max(initialLimit, index + 1),
      );
      setProgress((current) => {
        const currentLimit =
          current.key === resetKey
            ? Math.min(total, Math.max(initialLimit, current.limit))
            : initialLimit;
        if (current.key === resetKey && currentLimit >= requestedLimit) {
          return current;
        }
        return {
          key: resetKey,
          limit: Math.max(currentLimit, requestedLimit),
        };
      });
    },
    [initialLimit, resetKey, total],
  );

  return {
    visibleCount,
    complete: visibleCount >= total,
    revealThrough,
  };
}

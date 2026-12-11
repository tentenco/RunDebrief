import { useCallback, useEffect, useRef, useState } from "react";
import { reportRuntimeError } from "../data/runtime-diagnostics";
import i18n from "../i18n";
import { withTimeout } from "../lib/timeout";
import type { DashboardRepository } from "../types";

export interface LazySnapshotOptions<TSnapshot> {
  repository: DashboardRepository | null;
  enabled: boolean;
  timeoutMs: number;
  timeoutKey: "errors.accountOverviewTimeout" | "errors.usageDashboardTimeout";
  load(repository: DashboardRepository): Promise<TSnapshot>;
}

const REVISIT_REFRESH_COOLDOWN_MS = 30_000;

export function useLazySnapshot<TSnapshot>({
  repository,
  enabled,
  timeoutMs,
  timeoutKey,
  load,
}: LazySnapshotOptions<TSnapshot>) {
  const [snapshot, setSnapshot] = useState<TSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const requestRef = useRef<Promise<boolean> | null>(null);
  const mountedRef = useRef(true);
  const lifecycleRef = useRef(0);
  const repositoryRef = useRef(repository);
  const loadRef = useRef(load);
  const snapshotRef = useRef<TSnapshot | null>(null);
  const wasEnabledRef = useRef(false);
  const lastLoadedAtRef = useRef(0);
  repositoryRef.current = repository;
  loadRef.current = load;

  useEffect(() => {
    mountedRef.current = true;
    lifecycleRef.current += 1;
    requestRef.current = null;
    snapshotRef.current = null;
    wasEnabledRef.current = false;
    lastLoadedAtRef.current = 0;
    setSnapshot(null);
    setError(null);
    setRefreshing(false);
    return () => {
      mountedRef.current = false;
      lifecycleRef.current += 1;
      requestRef.current = null;
    };
  }, [repository]);

  const refresh = useCallback((): Promise<boolean> => {
    if (!repository || !mountedRef.current || repositoryRef.current !== repository) {
      return Promise.resolve(false);
    }
    if (requestRef.current) return requestRef.current;

    const lifecycle = lifecycleRef.current;
    const isCurrent = () =>
      mountedRef.current &&
      lifecycleRef.current === lifecycle &&
      repositoryRef.current === repository;

    setRefreshing(true);
    let pending!: Promise<boolean>;
    pending = (async () => {
      try {
        const next = await withTimeout(
          loadRef.current(repository),
          timeoutMs,
          i18n.t(timeoutKey),
        );
        if (!isCurrent()) return false;
        snapshotRef.current = next;
        lastLoadedAtRef.current = Date.now();
        setSnapshot(next);
        setError(null);
        return true;
      } catch (caught) {
        reportRuntimeError(caught);
        if (!isCurrent()) return false;
        setError(caught instanceof Error ? caught.message : String(caught));
        return false;
      } finally {
        if (requestRef.current === pending) requestRef.current = null;
        if (isCurrent()) setRefreshing(false);
      }
    })();
    requestRef.current = pending;
    return pending;
  }, [repository, timeoutKey, timeoutMs]);

  useEffect(() => {
    const justEnabled = enabled && !wasEnabledRef.current;
    wasEnabledRef.current = enabled;
    if (!justEnabled) return;
    if (
      snapshotRef.current === null ||
      Date.now() - lastLoadedAtRef.current >= REVISIT_REFRESH_COOLDOWN_MS
    ) {
      void refresh();
    }
  }, [enabled, refresh, repository]);

  return { snapshot, error, refreshing, refresh };
}

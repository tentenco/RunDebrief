import { useCallback, useEffect, useRef, useState } from "react";
import { reportRuntimeError } from "../data/runtime-diagnostics";
import {
  countPendingRecoveryItems,
  dismissRebootBanner,
  isRebootBannerDismissed,
  readRecoveryTriage,
  writeRecoveryTriage,
  type RecoveryTriageMap,
} from "../lib/recovery";
import type {
  DashboardRepository,
  RecoverySnapshot,
  RecoveryTriageStatus,
  RecoveryWindowMinutes,
} from "../types";

export interface RecoveryState {
  snapshot: RecoverySnapshot | null;
  loading: boolean;
  refreshing: boolean;
  error: string | null;
  windowMinutes: RecoveryWindowMinutes;
  triage: RecoveryTriageMap;
  bannerDismissed: boolean;
  counts: {
    pending: number;
    preRebootPending: number;
    restarted: number;
    resolved: number;
  };
  setWindowMinutes(next: RecoveryWindowMinutes): void;
  refresh(): Promise<boolean>;
  setItemTriage(sessionId: number, status: RecoveryTriageStatus | null): void;
  clearTriage(): void;
  dismissBanner(): void;
}

const DEFAULT_WINDOW: RecoveryWindowMinutes = 120;

export function useRecovery(
  repository: DashboardRepository | null,
): RecoveryState {
  const [windowMinutes, setWindowMinutesState] =
    useState<RecoveryWindowMinutes>(DEFAULT_WINDOW);
  const [snapshot, setSnapshot] = useState<RecoverySnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [triage, setTriage] = useState<RecoveryTriageMap>({});
  const [bannerDismissed, setBannerDismissed] = useState(false);
  const requestIdRef = useRef(0);
  const snapshotRef = useRef<RecoverySnapshot | null>(null);
  snapshotRef.current = snapshot;

  const load = useCallback(
    async (minutes: RecoveryWindowMinutes, isManual: boolean): Promise<boolean> => {
      if (!repository?.loadRecoverySnapshot) {
        setSnapshot(null);
        setLoading(false);
        setRefreshing(false);
        return false;
      }
      const reqId = ++requestIdRef.current;
      if (snapshotRef.current === null && !isManual) {
        setLoading(true);
      } else {
        setRefreshing(true);
      }
      setError(null);
      try {
        const next = await repository.loadRecoverySnapshot(minutes);
        if (requestIdRef.current !== reqId) return false;
        setSnapshot(next);
        setTriage(readRecoveryTriage(window.localStorage, next.bootTimeEpochSeconds));
        setBannerDismissed(
          isRebootBannerDismissed(window.localStorage, next.bootTimeEpochSeconds),
        );
        return true;
      } catch (err) {
        if (requestIdRef.current !== reqId) return false;
        reportRuntimeError(err);
        setError(err instanceof Error ? err.message : String(err));
        return false;
      } finally {
        if (requestIdRef.current === reqId) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [repository],
  );

  useEffect(() => {
    void load(windowMinutes, false);
    return () => {
      requestIdRef.current += 1;
    };
  }, [load, windowMinutes]);

  const setWindowMinutes = useCallback((next: RecoveryWindowMinutes) => {
    setWindowMinutesState(next);
  }, []);

  const refresh = useCallback(
    () => load(windowMinutes, true),
    [load, windowMinutes],
  );

  const setItemTriage = useCallback(
    (sessionId: number, status: RecoveryTriageStatus | null) => {
      const bootEpoch = snapshotRef.current?.bootTimeEpochSeconds ?? null;
      setTriage((current) => {
        const next: Record<string, RecoveryTriageStatus> = { ...current };
        if (status === null) {
          delete next[String(sessionId)];
        } else {
          next[String(sessionId)] = status;
        }
        writeRecoveryTriage(window.localStorage, bootEpoch, next);
        return next;
      });
    },
    [],
  );

  const clearTriage = useCallback(() => {
    const bootEpoch = snapshotRef.current?.bootTimeEpochSeconds ?? null;
    writeRecoveryTriage(window.localStorage, bootEpoch, {});
    setTriage({});
  }, []);

  const dismissBanner = useCallback(() => {
    const bootEpoch = snapshotRef.current?.bootTimeEpochSeconds ?? null;
    dismissRebootBanner(window.localStorage, bootEpoch);
    setBannerDismissed(true);
  }, []);

  const counts = countPendingRecoveryItems(snapshot, triage);

  return {
    snapshot,
    loading,
    refreshing,
    error,
    windowMinutes,
    triage,
    bannerDismissed,
    counts,
    setWindowMinutes,
    refresh,
    setItemTriage,
    clearTriage,
    dismissBanner,
  };
}

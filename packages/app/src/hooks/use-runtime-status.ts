import { useCallback, useEffect, useRef, useState } from "react";
import { reportRuntimeError } from "../data/runtime-diagnostics";
import i18n from "../i18n";
import type { DashboardRepository, RuntimeStatus } from "../types";

const STATUS_POLL_INTERVAL_MS = 10_000;
const STATUS_TIMEOUT_MS = 10_000;
const PRIVACY_TIMEOUT_MS = 5_000;
const INSTALL_TIMEOUT_MS = 75_000;

export function useRuntimeStatus(repository: DashboardRepository | null) {
  const [status, setStatus] = useState<RuntimeStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [installError, setInstallError] = useState<string | null>(null);
  const [privacyError, setPrivacyError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"status" | "install" | "settings" | null>(null);
  const statusPromiseRef = useRef<Promise<RuntimeStatus | null> | null>(null);
  const statusSilentRef = useRef(false);
  const statusJsonRef = useRef<string | null>(null);
  const installPromiseRef = useRef<Promise<boolean> | null>(null);
  const privacyPromiseRef = useRef<Promise<boolean> | null>(null);
  const activeRef = useRef(false);
  const lifecycleRef = useRef(0);
  const serviceGenerationRef = useRef(0);
  const repositoryRef = useRef(repository);
  repositoryRef.current = repository;

  const commitStatus = useCallback((next: RuntimeStatus) => {
    const serialized = JSON.stringify(next);
    if (statusJsonRef.current === serialized) return;
    statusJsonRef.current = serialized;
    setStatus(next);
  }, []);

  const syncBusy = useCallback(() => {
    setBusy(
      installPromiseRef.current
        ? "install"
        : privacyPromiseRef.current
          ? "settings"
          : statusPromiseRef.current && !statusSilentRef.current
            ? "status"
            : null,
    );
  }, []);

  const refresh = useCallback((options?: { silent?: boolean }): Promise<RuntimeStatus | null> => {
    if (!repository || !activeRef.current || repositoryRef.current !== repository) return Promise.resolve(null);
    // Explicit commands own their channels; skipped polls never accumulate.
    if (installPromiseRef.current || privacyPromiseRef.current) return Promise.resolve(null);
    if (statusPromiseRef.current) {
      if (!options?.silent && statusSilentRef.current) {
        statusSilentRef.current = false;
        syncBusy();
      }
      return statusPromiseRef.current;
    }
    const silent = Boolean(options?.silent);
    const lifecycle = lifecycleRef.current;
    const generation = serviceGenerationRef.current;
    let pending!: Promise<RuntimeStatus | null>;
    const valid = () => activeRef.current && lifecycleRef.current === lifecycle && repositoryRef.current === repository && serviceGenerationRef.current === generation && statusPromiseRef.current === pending;
    statusSilentRef.current = silent;
    pending = Promise.resolve().then(async () => {
      if (!valid()) return null;
      try {
        const next = await withRuntimeTimeout(() => repository.loadRuntimeStatus(), STATUS_TIMEOUT_MS);
        if (!valid()) return null;
        commitStatus(next);
        setStatusError(null);
        if (next.daemon.running) setInstallError(null);
        return next;
      } catch (caught) {
        reportRuntimeError(caught);
        if (valid()) setStatusError(i18n.t(caught instanceof RuntimeTimeout ? "errors.runtimeStatusTimeout" : "errors.runtimeStatusFailed"));
        return null;
      } finally {
        if (valid()) {
          statusPromiseRef.current = null;
          statusSilentRef.current = false;
          syncBusy();
        }
      }
    });
    statusPromiseRef.current = pending;
    syncBusy();
    return pending;
  }, [commitStatus, repository, syncBusy]);

  const install = useCallback((): Promise<boolean> => {
    if (!repository || !activeRef.current || repositoryRef.current !== repository) return Promise.resolve(false);
    if (installPromiseRef.current) return installPromiseRef.current;
    // Invalidate reads begun before this explicit recovery, including their busy ownership.
    serviceGenerationRef.current += 1;
    statusPromiseRef.current = null;
    statusSilentRef.current = false;
    const lifecycle = lifecycleRef.current;
    let pending!: Promise<boolean>;
    const valid = () => activeRef.current && lifecycleRef.current === lifecycle && repositoryRef.current === repository && installPromiseRef.current === pending;
    pending = Promise.resolve().then(async () => {
      if (!valid()) return false;
      try {
        const next = await withRuntimeTimeout(() => repository.installDaemon(), INSTALL_TIMEOUT_MS);
        if (!valid()) return false;
        commitStatus(next);
        setStatusError(null);
        if (!next.daemon.running) {
          setInstallError(i18n.t(next.daemon.installed ? "errors.daemonNotRunning" : "errors.daemonStartFailed"));
          return false;
        }
        setInstallError(null);
        return true;
      } catch (caught) {
        reportRuntimeError(caught);
        if (valid()) setInstallError(i18n.t(caught instanceof RuntimeTimeout ? "errors.daemonStartTimeout" : "errors.daemonStartFailed"));
        return false;
      } finally {
        if (valid()) {
          installPromiseRef.current = null;
          syncBusy();
        }
      }
    });
    installPromiseRef.current = pending;
    syncBusy();
    return pending;
  }, [commitStatus, repository, syncBusy]);

  const openPrivacySecurity = useCallback((): Promise<boolean> => {
    if (!repository || !activeRef.current || repositoryRef.current !== repository) return Promise.resolve(false);
    if (privacyPromiseRef.current) return privacyPromiseRef.current;
    const lifecycle = lifecycleRef.current;
    let pending!: Promise<boolean>;
    const valid = () => activeRef.current && lifecycleRef.current === lifecycle && repositoryRef.current === repository && privacyPromiseRef.current === pending;
    pending = Promise.resolve().then(async () => {
      if (!valid()) return false;
      try {
        await withRuntimeTimeout(() => repository.openPrivacySecurity(), PRIVACY_TIMEOUT_MS);
        if (!valid()) return false;
        setPrivacyError(null);
        return true;
      } catch (caught) {
        reportRuntimeError(caught);
        if (valid()) setPrivacyError(i18n.t(caught instanceof RuntimeTimeout ? "errors.privacyTimeout" : "errors.privacyOpenFailed"));
        return false;
      } finally {
        if (valid()) {
          privacyPromiseRef.current = null;
          syncBusy();
        }
      }
    });
    privacyPromiseRef.current = pending;
    syncBusy();
    return pending;
  }, [repository, syncBusy]);

  useEffect(() => {
    activeRef.current = true;
    lifecycleRef.current += 1;
    serviceGenerationRef.current += 1;
    statusPromiseRef.current = null;
    statusSilentRef.current = false;
    statusJsonRef.current = null;
    installPromiseRef.current = null;
    privacyPromiseRef.current = null;
    setStatus(null);
    setStatusError(null);
    setInstallError(null);
    setPrivacyError(null);
    setBusy(null);
    void refresh({ silent: true });
    const timer = window.setInterval(() => void refresh({ silent: true }), STATUS_POLL_INTERVAL_MS);
    return () => {
      activeRef.current = false;
      lifecycleRef.current += 1;
      serviceGenerationRef.current += 1;
      statusPromiseRef.current = null;
      statusSilentRef.current = false;
      installPromiseRef.current = null;
      privacyPromiseRef.current = null;
      window.clearInterval(timer);
    };
  }, [refresh]);

  const actionBusy = busy === "install" || busy === "settings";

  return { status, serviceError: installError ?? statusError, privacyError, busy, actionBusy, refresh, install, openPrivacySecurity };
}

class RuntimeTimeout extends Error {}

async function withRuntimeTimeout<T>(operation: () => Promise<T>, timeoutMs: number): Promise<T> {
  let timer: number | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = window.setTimeout(() => reject(new RuntimeTimeout("Local runtime operation timed out")), timeoutMs);
  });
  try {
    return await Promise.race([Promise.resolve().then(operation), timeout]);
  } finally {
    if (timer !== undefined) window.clearTimeout(timer);
  }
}

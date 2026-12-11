// @vitest-environment jsdom

import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import type { RuntimeStatus } from "../types";
import { FixtureRepository } from "../test/fixtures";
import { useRuntimeStatus } from "./use-runtime-status";

afterEach(() => vi.useRealTimers());

describe("useRuntimeStatus error channels", () => {
  it("keeps service and privacy failures isolated and clears only the successful channel", async () => {
    const repository = new FixtureRepository();
    const originalStatus = repository.loadRuntimeStatus.bind(repository);
    const originalPrivacy = repository.openPrivacySecurity.bind(repository);
    const { result } = renderHook(() => useRuntimeStatus(repository));

    await waitFor(() => expect(result.current.status).not.toBeNull());
    await waitFor(() => expect(result.current.busy).toBeNull());

    repository.loadRuntimeStatus = async () => {
      throw new Error("service unavailable");
    };
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.serviceError).toBe(i18n.t("errors.runtimeStatusFailed"));
    expect(result.current.privacyError).toBeNull();
    expect(result.current.status?.daemon.running).toBe(true);

    repository.openPrivacySecurity = async () => {
      throw new Error("privacy unavailable");
    };
    await act(async () => {
      await result.current.openPrivacySecurity();
    });
    expect(result.current.serviceError).toBe(i18n.t("errors.runtimeStatusFailed"));
    expect(result.current.privacyError).toBe(i18n.t("errors.privacyOpenFailed"));

    repository.loadRuntimeStatus = originalStatus;
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.serviceError).toBeNull();
    expect(result.current.privacyError).toBe(i18n.t("errors.privacyOpenFailed"));

    repository.openPrivacySecurity = originalPrivacy;
    await act(async () => {
      await result.current.openPrivacySecurity();
    });
    expect(result.current.serviceError).toBeNull();
    expect(result.current.privacyError).toBeNull();
  });

  it("routes daemon install failures to the service channel only", async () => {
    const repository = new FixtureRepository();
    repository.installDaemon = async () => {
      throw new Error("install unavailable");
    };
    const { result } = renderHook(() => useRuntimeStatus(repository));

    await waitFor(() => expect(result.current.status).not.toBeNull());
    await act(async () => {
      await result.current.install();
    });

    expect(result.current.serviceError).toBe(i18n.t("errors.daemonStartFailed"));
    expect(result.current.privacyError).toBeNull();
  });
});


describe("runtime operation ownership", () => {
  it("does not let a pre-install status read overwrite explicit recovery success", async () => {
    const repository = new FixtureRepository();
    const { result } = renderHook(() => useRuntimeStatus(repository));
    await waitFor(() => expect(result.current.status).not.toBeNull());
    const stopped = { ...result.current.status!, daemon: { ...result.current.status!.daemon, running: false } };
    const older = deferred<RuntimeStatus>();
    repository.loadRuntimeStatus = vi.fn(() => older.promise);
    let read!: Promise<RuntimeStatus | null>; act(() => { read = result.current.refresh(); });
    await act(async () => { expect(await result.current.install()).toBe(true); });
    await act(async () => { older.resolve(stopped); await read; });
    expect(result.current.status?.daemon.running).toBe(true);
    expect(result.current.busy).toBeNull();
  });
  it("preserves failed recovery guidance across successful stopped reads", async () => {
    const repository = new FixtureRepository();
    repository.installDaemon = vi.fn(async () => { throw new Error("PRIVATE_INSTALL_FAILURE"); });
    const { result } = renderHook(() => useRuntimeStatus(repository));
    await waitFor(() => expect(result.current.status).not.toBeNull());
    await act(async () => { expect(await result.current.install()).toBe(false); });
    const error = result.current.serviceError;
    const stopped = { ...result.current.status!, daemon: { ...result.current.status!.daemon, running: false } };
    repository.loadRuntimeStatus = vi.fn(async () => stopped);
    await act(async () => { await result.current.refresh(); });
    expect(result.current.serviceError).toBe(error);
    expect(result.current.serviceError).not.toBeNull();
    expect(result.current.serviceError).not.toContain("PRIVATE");
    repository.loadRuntimeStatus = vi.fn(async () => ({ ...stopped, daemon: { ...stopped.daemon, running: true } }));
    await act(async () => { await result.current.refresh(); });
    expect(result.current.serviceError).toBeNull();
  });
  it.each([true, false])("does not claim recovery or installation from a stopped operation result (installed=%s)", async (installed) => {
    const repository = new FixtureRepository();
    const { result } = renderHook(() => useRuntimeStatus(repository));
    await waitFor(() => expect(result.current.status).not.toBeNull());
    const stopped = { ...result.current.status!, daemon: { ...result.current.status!.daemon, running: false, installed } };
    repository.installDaemon = vi.fn(async () => stopped);
    await act(async () => { expect(await result.current.install()).toBe(false); });
    expect(result.current.status).toBe(stopped);
    expect(result.current.serviceError).toBe(i18n.t(installed ? "errors.daemonNotRunning" : "errors.daemonStartFailed"));
    expect(result.current.busy).toBeNull();
  });
  it("discards a pre-install running read after recovery failure", async () => {
    const repository = new FixtureRepository();
    const { result } = renderHook(() => useRuntimeStatus(repository));
    await waitFor(() => expect(result.current.status).not.toBeNull());
    const running = result.current.status!;
    const pending = deferred<RuntimeStatus>();
    repository.loadRuntimeStatus = vi.fn(() => pending.promise);
    repository.installDaemon = vi.fn(async () => { throw new Error("PRIVATE_RECOVERY_ERROR"); });
    let read!: Promise<RuntimeStatus | null>; act(() => { read = result.current.refresh(); });
    await act(async () => { await result.current.install(); });
    await act(async () => { pending.resolve(running); expect(await read).toBeNull(); });
    expect(result.current.serviceError).toBe(i18n.t("errors.daemonStartFailed"));
  });
  it.each(["install-first", "privacy-first"])("deduplicates each operation and preserves overlapping busy ownership: %s", async (order) => {
    const repository = new FixtureRepository();
    const { result } = renderHook(() => useRuntimeStatus(repository));
    await waitFor(() => expect(result.current.status).not.toBeNull());
    const status = result.current.status!;
    const install = deferred<RuntimeStatus>();
    const privacy = deferred<void>();
    repository.installDaemon = vi.fn(() => install.promise);
    repository.openPrivacySecurity = vi.fn(() => privacy.promise);
    const statusReads = repository.runtimeStatusLoads;
    let installCall!: Promise<boolean>; let privacyCall!: Promise<boolean>;
    act(() => {
      installCall = result.current.install(); expect(result.current.install()).toBe(installCall);
      privacyCall = result.current.openPrivacySecurity(); expect(result.current.openPrivacySecurity()).toBe(privacyCall);
    });
    await flush();
    expect(result.current.busy).toBe("install");
    await act(async () => { expect(await result.current.refresh()).toBeNull(); });
    expect(repository.runtimeStatusLoads).toBe(statusReads);
    expect(repository.installDaemon).toHaveBeenCalledOnce();
    expect(repository.openPrivacySecurity).toHaveBeenCalledOnce();
    if (order === "install-first") {
      await act(async () => { install.resolve(status); expect(await installCall).toBe(true); });
      expect(result.current.busy).toBe("settings");
      await act(async () => { privacy.resolve(); expect(await privacyCall).toBe(true); });
    } else {
      await act(async () => { privacy.resolve(); expect(await privacyCall).toBe(true); });
      expect(result.current.busy).toBe("install");
      await act(async () => { install.resolve(status); expect(await installCall).toBe(true); });
    }
    expect(result.current.busy).toBeNull();
  });
  it("loads a replacement repository immediately while old status is pending and rejects old callbacks", async () => {
    const original = new FixtureRepository();
    const pending = deferred<RuntimeStatus>();
    original.loadRuntimeStatus = vi.fn(() => pending.promise);
    const { result, rerender } = renderHook(({ repository }) => useRuntimeStatus(repository), { initialProps: { repository: original } });
    await flush();
    const oldInstall = result.current.install;
    const oldPrivacy = result.current.openPrivacySecurity;
    const oldRead = result.current.refresh();
    const replacement = new FixtureRepository(); replacement.runtimeStatus.daemon.running = false;
    rerender({ repository: replacement });
    await waitFor(() => expect(result.current.status?.daemon.running).toBe(false));
    await act(async () => {
      pending.resolve(original.runtimeStatus);
      expect(await oldRead).toBeNull();
      expect(await oldInstall()).toBe(false);
      expect(await oldPrivacy()).toBe(false);
    });
    expect(result.current.status?.daemon.running).toBe(false);
    expect(result.current.busy).toBeNull();
    expect(replacement.runtimeStatusLoads).toBe(1);
    expect(original.daemonInstalls).toBe(0);
    expect(original.privacySecurityOpens).toBe(0);
  });
  it("returns false for old operation callers after unmount or repository replacement", async () => {
    for (const replace of [false, true]) {
      const original = new FixtureRepository();
      const install = deferred<RuntimeStatus>(); const privacy = deferred<void>();
      original.installDaemon = vi.fn(() => install.promise); original.openPrivacySecurity = vi.fn(() => privacy.promise);
      const { result, rerender, unmount } = renderHook(({ repository }) => useRuntimeStatus(repository), { initialProps: { repository: original } });
      await waitFor(() => expect(result.current.status).not.toBeNull());
      let installing!: Promise<boolean>; let opening!: Promise<boolean>;
      act(() => { installing = result.current.install(); opening = result.current.openPrivacySecurity(); });
      await flush();
      if (replace) { const replacement = new FixtureRepository(); replacement.runtimeStatus.daemon.running = false; rerender({ repository: replacement }); await waitFor(() => expect(result.current.status?.daemon.running).toBe(false)); }
      else unmount();
      await act(async () => { install.resolve(original.runtimeStatus); privacy.resolve(); expect(await installing).toBe(false); expect(await opening).toBe(false); });
      if (replace) { expect(result.current.status?.daemon.running).toBe(false); expect(result.current.busy).toBeNull(); unmount(); }
    }
  });
  it("uses typed local timeouts, pauses polls during install, and rejects late timeout completion", async () => {
    vi.useFakeTimers();
    const repository = new FixtureRepository();
    const { result, unmount } = renderHook(() => useRuntimeStatus(repository));
    await flush();
    const before = result.current.status;
    const pending = deferred<RuntimeStatus>();
    repository.installDaemon = vi.fn(() => pending.promise);
    let operation!: Promise<boolean>; act(() => { operation = result.current.install(); });
    await flush();
    await act(async () => { await vi.advanceTimersByTimeAsync(75_000); expect(await operation).toBe(false); });
    expect(repository.runtimeStatusLoads).toBe(1);
    expect(result.current.serviceError).toBe(i18n.t("errors.daemonStartTimeout"));
    expect(result.current.status).toBe(before);
    expect(result.current.busy).toBeNull();
    await act(async () => { pending.resolve(repository.runtimeStatus); });
    expect(result.current.serviceError).toBe(i18n.t("errors.daemonStartTimeout"));
    unmount();
  });
  it("times out privacy at five seconds and status at ten seconds without cross-channel clearing", async () => {
    vi.useFakeTimers();
    const repository = new FixtureRepository();
    repository.loadRuntimeStatus = vi.fn(() => new Promise<RuntimeStatus>(() => {}));
    repository.openPrivacySecurity = vi.fn(() => new Promise<void>(() => {}));
    const { result, unmount } = renderHook(() => useRuntimeStatus(repository));
    await flush();
    let privacy!: Promise<boolean>; act(() => { privacy = result.current.openPrivacySecurity(); });
    await flush();
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); expect(await privacy).toBe(false); });
    expect(result.current.privacyError).toBe(i18n.t("errors.privacyTimeout"));
    expect(result.current.serviceError).toBeNull();
    expect(result.current.actionBusy).toBe(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(result.current.serviceError).toBe(i18n.t("errors.runtimeStatusTimeout"));
    expect(result.current.privacyError).toBe(i18n.t("errors.privacyTimeout"));
    expect(result.current.busy).toBeNull();
    unmount();
  });
  it("does not interpret arbitrary native text as a local timeout or leak raw errors", async () => {
    const repository = new FixtureRepository();
    const { result } = renderHook(() => useRuntimeStatus(repository));
    await waitFor(() => expect(result.current.status).not.toBeNull());
    repository.loadRuntimeStatus = vi.fn(async () => { throw new Error(i18n.t("errors.runtimeStatusTimeout")); });
    repository.installDaemon = vi.fn(async () => { throw new Error(i18n.t("errors.daemonStartTimeout")); });
    repository.openPrivacySecurity = vi.fn(async () => { throw new Error("PRIVATE_SETTINGS_PATH_SQL"); });
    await act(async () => { await result.current.refresh(); });
    expect(result.current.serviceError).toBe(i18n.t("errors.runtimeStatusFailed"));
    await act(async () => { await result.current.install(); await result.current.openPrivacySecurity(); });
    expect(result.current.serviceError).toBe(i18n.t("errors.daemonStartFailed"));
    expect(result.current.privacyError).toBe(i18n.t("errors.privacyOpenFailed"));
    expect(result.current.privacyError).not.toContain("PRIVATE");
  });

  it("keeps actionBusy false and preserves status identity on silent unchanged background polls", async () => {
    vi.useFakeTimers();
    const repository = new FixtureRepository();
    const pendingPoll = deferred<RuntimeStatus>();
    const originalStatus = repository.loadRuntimeStatus.bind(repository);
    let calls = 0;
    repository.loadRuntimeStatus = vi.fn(() => {
      calls += 1;
      if (calls === 1) return originalStatus();
      return pendingPoll.promise;
    });
    const { result, unmount } = renderHook(() => useRuntimeStatus(repository));
    await flush();
    const initialStatus = result.current.status;
    expect(initialStatus).not.toBeNull();
    expect(result.current.actionBusy).toBe(false);
    expect(result.current.busy).toBeNull();

    // Trigger 10s silent background poll
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(calls).toBe(2);
    expect(result.current.actionBusy).toBe(false);
    expect(result.current.busy).toBeNull();

    // Resolve with a structurally equal cloned RuntimeStatus -> must NOT emit a new object reference
    await act(async () => {
      pendingPoll.resolve(structuredClone(initialStatus!));
      await Promise.resolve();
    });
    expect(result.current.status).toBe(initialStatus);
    expect(result.current.actionBusy).toBe(false);

    // Explicit install MUST set actionBusy = true while in flight
    const pendingInstall = deferred<RuntimeStatus>();
    repository.installDaemon = vi.fn(() => pendingInstall.promise);
    let installing!: Promise<boolean>;
    act(() => {
      installing = result.current.install();
    });
    await flush();
    expect(result.current.actionBusy).toBe(true);
    expect(result.current.busy).toBe("install");
    await act(async () => {
      pendingInstall.resolve(structuredClone(initialStatus!));
      expect(await installing).toBe(true);
    });
    expect(result.current.actionBusy).toBe(false);
    expect(result.current.busy).toBeNull();
    unmount();
  });

});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(settle => { resolve = settle; });
  return { promise, resolve };
}

async function flush() {
  await act(async () => { for (let index = 0; index < 15; index++) await Promise.resolve(); });
}

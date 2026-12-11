// @vitest-environment jsdom
import { act, fireEvent, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionNotice } from "../components/ActionNotice";
import { useActionNotice, type NoticeOperation } from "./use-action-notice";

function Harness({ action, scope = "project:1", showOrigin = true, operation = "recap" }: {
  action: () => Promise<void>; scope?: string; showOrigin?: boolean; operation?: NoticeOperation;
}) {
  const fallback = useRef<HTMLButtonElement>(null);
  const notices = useActionNotice(scope, () => fallback.current);
  return <>
    <button ref={fallback}>Workspace</button>
    {showOrigin && <button onClick={() => void notices.run(operation, `${operation}:1`, action)}>Start</button>}
    <button onClick={() => void notices.run("terminal", "terminal:2", async () => undefined)}>Other</button>
    {notices.notice && <ActionNotice notice={notices.notice} onDismiss={notices.dismiss} surfaceRef={notices.surfaceRef} />}
  </>;
}
const raw = "/private/raw-path SELECT secret FROM provider https://secret.invalid RAW_REQUEST_ID";
function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
async function start() {
  const button = screen.getByRole("button", { name: "Start" });
  button.focus();
  await act(async () => fireEvent.click(button));
  return button;
}
describe("recoverable action notices", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.spyOn(console, "error").mockImplementation(() => undefined); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it.each(["recap", "sessionRecap", "terminal", "editor", "visualStudioCode", "warp", "externalLink"] as const)("keeps %s errors safe and persistent, with explicit dismiss", async (operation) => {
    render(<Harness operation={operation} action={async () => { throw new Error(raw); }} />);
    const origin = await start();
    expect(screen.getByRole("alert")).not.toHaveTextContent(raw);
    expect(document.body).not.toHaveTextContent(raw);
    expect(console.error).toHaveBeenCalledWith(raw);
    act(() => vi.advanceTimersByTime(10_000));
    expect(screen.getByRole("alert")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "關閉通知" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(origin).toHaveFocus();
  });

  it("preserves the same retry control through pending, failure, and success; ignores duplicates", async () => {
    const pending = deferred();
    const action = vi.fn().mockRejectedValueOnce(new Error(raw)).mockImplementationOnce(() => pending.promise).mockResolvedValue(undefined);
    render(<Harness action={action} />);
    const origin = await start();
    const retry = screen.getByRole("button", { name: "再試一次" });
    retry.focus();
    fireEvent.click(retry);
    expect(retry).toHaveAttribute("aria-disabled", "true");
    expect(retry).toHaveAttribute("aria-busy", "true");
    fireEvent.click(retry);
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    expect(action).toHaveBeenCalledTimes(2);
    await act(async () => pending.reject(new Error(raw)));
    expect(retry).toHaveFocus();
    expect(retry).toHaveAttribute("aria-disabled", "false");
    await act(async () => fireEvent.click(retry));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("交接摘要已複製");
    expect(retry).toHaveFocus();
    expect(retry).toHaveTextContent("完成");
    act(() => vi.advanceTimersByTime(2_500));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(origin).toHaveFocus();
  });

  it("uses only the typed clipboard permission cause", async () => {
    render(<Harness action={async () => { throw new DOMException(raw, "NotAllowedError"); }} />);
    await start();
    expect(screen.getByRole("alert")).toHaveTextContent("剪貼簿存取未獲允許");
    expect(document.body).not.toHaveTextContent(raw);
  });

  it("falls back to the workspace after the original action disconnects", async () => {
    const action = async () => { throw new Error(raw); };
    const { rerender } = render(<Harness action={action} />);
    await start();
    rerender(<Harness action={action} showOrigin={false} />);
    fireEvent.click(screen.getByRole("button", { name: "關閉通知" }));
    expect(screen.getByRole("button", { name: "Workspace" })).toHaveFocus();
  });

  it("invalidates retries and late completions when the scope changes", async () => {
    const pending = deferred();
    const action = vi.fn().mockRejectedValueOnce(new Error(raw)).mockImplementationOnce(() => pending.promise);
    const { rerender } = render(<Harness action={action} />);
    await start();
    const retry = screen.getByRole("button", { name: "再試一次" });
    retry.focus();
    fireEvent.click(retry);
    rerender(<Harness action={action} scope="project:2" />);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await act(async () => pending.reject(new Error(raw)));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(document.activeElement).not.toBe(document.body);
  });

  it("never lets a late action replace a newer result, even for a different external URL", async () => {
    const pending = deferred();
    render(<Harness action={() => pending.promise} operation="externalLink" />);
    await start();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Other" })));
    expect(screen.getByRole("status")).toHaveTextContent("Terminal 已開啟");
    await act(async () => pending.reject(new Error(raw)));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Terminal 已開啟");
  });

  it("dismiss during retry invalidates its completion without blocking workspace actions", async () => {
    const pending = deferred();
    const action = vi.fn().mockRejectedValueOnce(new Error(raw)).mockImplementationOnce(() => pending.promise);
    render(<Harness action={action} />);
    await start();
    fireEvent.click(screen.getByRole("button", { name: "再試一次" }));
    fireEvent.click(screen.getByRole("button", { name: "關閉通知" }));
    await act(async () => pending.resolve());
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});

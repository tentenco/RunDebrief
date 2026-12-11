import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { reportRuntimeError } from "../data/runtime-diagnostics";

export type NoticeOperation =
  | "recap"
  | "sessionRecap"
  | "terminal"
  | "resumeAgent"
  | "recoveryCopy"
  | "editor"
  | "visualStudioCode"
  | "warp"
  | "externalLink"
  | "daemon";
export interface ActionNotice {
  id: number;
  severity: "success" | "error";
  operation: NoticeOperation;
  pending: boolean;
  cause?: "clipboardPermission";
  retried: boolean;
  retry: () => Promise<boolean>;
  origin: HTMLElement | null;
}

/** One local action at a time per identity; stale completions only reach diagnostics. */
export function useActionNotice(scope: string, fallback: () => HTMLElement | null) {
  const [notice, setNotice] = useState<ActionNotice | null>(null);
  const generation = useRef(0);
  const scopeRef = useRef(scope);
  const mounted = useRef(true);
  const fallbackRef = useRef(fallback);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const pending = useRef(new Set<string>());
  fallbackRef.current = fallback;
  // Invalidate synchronously so a promise settling before effects cannot win.
  if (scopeRef.current !== scope) {
    scopeRef.current = scope;
    generation.current += 1;
  }
  const restoreFocus = useCallback((value: ActionNotice) => {
    const target = value.origin?.isConnected ? value.origin : fallbackRef.current();
    target?.focus();
    if (document.activeElement !== target) fallbackRef.current()?.focus();
  }, []);
  const dismiss = useCallback(() => {
    generation.current += 1;
    setNotice((value) => {
      if (value) restoreFocus(value);
      return null;
    });
  }, [restoreFocus]);
  useLayoutEffect(() => {
    setNotice((value) => {
      if (value && surfaceRef.current?.contains(document.activeElement)) restoreFocus(value);
      return null;
    });
  }, [scope, restoreFocus]);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; generation.current += 1; };
  }, []);
  useEffect(() => {
    if (notice?.severity !== "success") return;
    const timer = window.setTimeout(() => {
      if (surfaceRef.current?.contains(document.activeElement)) restoreFocus(notice);
      setNotice((current) => current?.id === notice.id ? null : current);
    }, 2_500);
    return () => window.clearTimeout(timer);
  }, [notice, restoreFocus]);

  const run = useCallback(async (
    operation: NoticeOperation,
    identity: string,
    action: (isCurrent: () => boolean) => Promise<void>,
  ): Promise<boolean> => {
    if (pending.current.has(identity)) return false;
    const id = ++generation.current;
    const actionScope = scopeRef.current;
    const origin = document.activeElement instanceof HTMLElement && document.activeElement !== document.body
      ? document.activeElement : null;
    const valid = () => mounted.current && generation.current === id && scopeRef.current === actionScope;
    const attempt = async (retried: boolean): Promise<boolean> => {
      if (!valid() || pending.current.has(identity)) return false;
      pending.current.add(identity);
      if (retried) setNotice((value) => value?.id === id ? { ...value, pending: true } : value);
      try {
        await action(valid);
        if (valid()) setNotice({ id, operation, severity: "success", pending: false, retried, retry, origin });
        return true;
      } catch (error) {
        reportRuntimeError(error);
        if (valid()) setNotice({ id, operation, severity: "error", pending: false, retried, retry, origin,
          cause: (operation === "recap" || operation === "sessionRecap") && error instanceof DOMException && error.name === "NotAllowedError"
            ? "clipboardPermission" : undefined,
        });
        return false;
      } finally {
        pending.current.delete(identity);
      }
    };
    const retry = () => attempt(true);
    setNotice((value) => {
      if (value && surfaceRef.current?.contains(document.activeElement)) restoreFocus(value);
      return null;
    });
    return attempt(false);
  }, [restoreFocus]);
  return { notice, run, dismiss, surfaceRef };
}

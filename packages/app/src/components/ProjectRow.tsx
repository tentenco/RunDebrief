import type { TFunction } from "i18next";
import {
  Check,
  Code2,
  Copy,
  Eye,
  EyeOff,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  TerminalSquare,
  X,
} from "lucide-react";
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import type {
  ProjectMatch,
  ProjectMatchField,
} from "../lib/project-search";
import { projectStatus } from "../lib/project-status";
import { sessionUsageDescription } from "../lib/session-usage";
import { presentSummaryState } from "../lib/summary-presentation";
import { formatRelative } from "../lib/time";
import type {
  ApplicationCapabilities,
  Project,
  ProjectPatch,
} from "../types";
import { AgentUsageCell } from "./AgentUsage";
import { StatusBadge, statusLabel } from "./StatusBadge";

export interface ProjectRowActions {
  onOpen(projectId: number, rowIndex: number): void;
  onFocus(rowIndex: number): void;
  onNavigate(rowIndex: number, direction: "up" | "down" | "first" | "last"): void;
  onTerminal(project: Project): void;
  onEditor(project: Project): void;
  onVisualStudioCode(project: Project): void;
  onWarp(project: Project): void;
  onCopyRecap(project: Project): void;
  onAcknowledge(project: Project): Promise<boolean>;
  onUpdate(projectId: number, patch: ProjectPatch): Promise<boolean>;
  onMenuOpenChange?(projectId: number, open: boolean): void;
}

interface ProjectRowBaseProps {
  project: Project;
  match: ProjectMatch | null;
  busy: boolean;
  acknowledgeBusy: boolean;
  rowIndex: number;
  setSize?: number;
  active: boolean;
  selected: boolean;
  menuOpen?: boolean;
  applications: ApplicationCapabilities | null;
}

interface ProjectRowProps extends ProjectRowBaseProps {
  onOpen(): void;
  onFocus(): void;
  onNavigate(direction: "up" | "down" | "first" | "last"): void;
  onTerminal(): void;
  onEditor(): void;
  onVisualStudioCode(): void;
  onWarp(): void;
  onCopyRecap(): void;
  onAcknowledge(): Promise<boolean>;
  onUpdate(patch: ProjectPatch): Promise<boolean>;
  onMenuOpenChange?(open: boolean): void;
}

interface BoundProjectRowProps extends ProjectRowBaseProps {
  actions: ProjectRowActions;
}

interface ProjectRowInternalProps extends ProjectRowBaseProps {
  actions?: ProjectRowActions;
  onOpen?(): void;
  onFocus?(): void;
  onNavigate?(direction: "up" | "down" | "first" | "last"): void;
  onTerminal?(): void;
  onEditor?(): void;
  onVisualStudioCode?(): void;
  onWarp?(): void;
  onCopyRecap?(): void;
  onAcknowledge?(): Promise<boolean>;
  onUpdate?(patch: ProjectPatch): Promise<boolean>;
  onMenuOpenChange?(open: boolean): void;
}

export const ProjectRow = memo(function ProjectRow(props: ProjectRowProps) {
  return <ProjectRowView {...props} />;
});

export const BoundProjectRow = memo(function BoundProjectRow(
  props: BoundProjectRowProps,
) {
  return <ProjectRowView {...props} />;
});

function ProjectRowView({
  project,
  match,
  busy,
  acknowledgeBusy,
  rowIndex,
  setSize,
  active,
  selected,
  menuOpen: controlledMenuOpen,
  applications,
  actions,
  onOpen,
  onFocus,
  onNavigate,
  onTerminal,
  onEditor,
  onVisualStudioCode,
  onWarp,
  onCopyRecap,
  onAcknowledge,
  onUpdate,
  onMenuOpenChange,
}: ProjectRowInternalProps) {
  const { t, i18n } = useTranslation();
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [name, setName] = useState(project.name);
  const [client, setClient] = useState(project.client ?? "");
  const [menuPlacement, setMenuPlacement] = useState<"bottom" | "top">(
    "bottom",
  );
  const [localMenuOpen, setLocalMenuOpen] = useState(false);
  const isMenuOpen = controlledMenuOpen ?? localMenuOpen;
  const menuRef = useRef<HTMLDetailsElement>(null);
  const menuSummaryRef = useRef<HTMLElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const rowMainRef = useRef<HTMLButtonElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const saveButtonRef = useRef<HTMLButtonElement>(null);
  const submitPendingRef = useRef(false);
  const focusAfterSubmitRef = useRef<"row" | "save" | "menu" | null>(null);
  const wasEditingRef = useRef(false);

  const setIsMenuOpen = useCallback(
    (open: boolean) => {
      if (actions?.onMenuOpenChange) {
        actions.onMenuOpenChange(project.id, open);
      } else if (onMenuOpenChange) {
        onMenuOpenChange(open);
      } else {
        setLocalMenuOpen(open);
      }
    },
    [actions, onMenuOpenChange, project.id],
  );
  const status = projectStatus(project);
  const session = project.latestSession;
  const summary = session?.summary;
  const presentedState = summary
    ? presentSummaryState(summary)?.trim() || null
    : null;
  const currentState =
    project.summaryState === "awaiting-summary"
      ? t("project.summaryPending")
      : presentedState ?? t("project.currentStateUnavailable");
  const currentStateLabel =
    project.summaryState === "degraded"
      ? t("project.rulesBasedRecap")
      : t("project.currentState");
  const summaryConfidence =
    project.summaryState === "awaiting-summary"
      ? t("project.summaryConfidencePending")
      : project.summaryState === "degraded"
        ? t("project.summaryConfidenceRules")
        : presentedState
          ? t("project.summaryConfidenceReady")
          : t("project.summaryConfidenceUnavailable");
  const handoff = summary?.blocked
    ? summary.blockedReason?.trim() || t("app.unknownReason")
    : summary?.nextSteps[0] ?? null;
  const running = project.liveStatus !== null;
  const liveToolLabel =
    project.liveStatus && project.liveStatus.tool !== session?.tool
      ? project.liveStatus.tool
        ? t(project.liveStatus.tool === "antigravity" ? "common.antigravity" : project.liveStatus.tool === "codex" ? "common.codex" : "common.claude")
        : t("usage.unavailable")
      : null;
  const namedEditor =
    applications?.editor?.kind === "visual-studio-code"
      ? !applications.visualStudioCode && applications.editor.available
        ? applications.editor
        : null
      : applications?.editor ?? null;
  const useConfiguredVisualStudioCode =
    namedEditor?.kind === "visual-studio-code";
  const usageDescription =
    liveToolLabel ??
    sessionUsageDescription(
      session,
      running,
      t,
      i18n.resolvedLanguage ?? i18n.language,
    );
  const matchDescriptionId = match
    ? `project-${project.id}-search-match`
    : undefined;

  useLayoutEffect(() => {
    if (editing && !wasEditingRef.current) {
      nameInputRef.current?.focus();
    }
    wasEditingRef.current = editing;
  }, [editing]);

  useLayoutEffect(() => {
    if (saving || !focusAfterSubmitRef.current) return;
    const target = focusAfterSubmitRef.current;
    focusAfterSubmitRef.current = null;
    if (target === "row") rowMainRef.current?.focus();
    else if (target === "menu") (menuSummaryRef.current ?? rowMainRef.current)?.focus();
    else saveButtonRef.current?.focus();
  }, [editing, saving]);

  useLayoutEffect(() => {
    if (!isMenuOpen) return;
    const menuBox = menuRef.current?.getBoundingClientRect();
    const popover = popoverRef.current;
    if (!menuBox || !popover) return;
    const stickyHeader = menuRef.current
      ?.closest(".handoff-workspace")
      ?.querySelector<HTMLElement>(".handoff-content-header");
    const topBoundary = stickyHeader
      ? Math.max(0, stickyHeader.getBoundingClientRect().bottom)
      : 0;
    const spaceBelow = window.innerHeight - menuBox.bottom;
    const spaceAbove = menuBox.top - topBoundary;
    setMenuPlacement(
      spaceBelow < popover.scrollHeight && spaceAbove > spaceBelow
        ? "top"
        : "bottom",
    );
  }, [isMenuOpen]);

  useEffect(() => {
    if (!isMenuOpen) return;
    const dismissOutside = (event: Event) => {
      const target = event.target as Node | null;
      if (target && menuRef.current?.contains(target)) return;
      setIsMenuOpen(false);
    };
    const onDocumentKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setIsMenuOpen(false);
      menuSummaryRef.current?.focus();
    };
    document.addEventListener("pointerdown", dismissOutside, true);
    document.addEventListener("mousedown", dismissOutside, true);
    document.addEventListener("keydown", onDocumentKeyDown);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside, true);
      document.removeEventListener("mousedown", dismissOutside, true);
      document.removeEventListener("keydown", onDocumentKeyDown);
    };
  }, [isMenuOpen, setIsMenuOpen]);

  const cancelEdit = () => {
    if (submitPendingRef.current) return;
    focusAfterSubmitRef.current = "menu";
    setEditing(false);
    setName(project.name);
    setClient(project.client ?? "");
  };

  const submitEdit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (submitPendingRef.current) return;
    const trimmedName = name.trim();
    if (!trimmedName) {
      nameInputRef.current?.focus();
      return;
    }

    submitPendingRef.current = true;
    setSaving(true);
    let updated = false;
    try {
      const patch = {
        name: trimmedName,
        client: client.trim() || null,
      };
      updated = actions
        ? await actions.onUpdate(project.id, patch)
        : onUpdate
          ? await onUpdate(patch)
          : false;
    } catch {
      updated = false;
    } finally {
      submitPendingRef.current = false;
    }

    focusAfterSubmitRef.current = updated ? "row" : "save";
    if (updated) setEditing(false);
    setSaving(false);
  };

  const acknowledge = async () => {
    try {
      if (actions) await actions.onAcknowledge(project);
      else await onAcknowledge?.();
    } catch {
      // The hook reports safe failure guidance; this control only restores focus.
    }
    rowMainRef.current?.focus();
  };

  const handleOpen = () => {
    if (actions) actions.onOpen(project.id, rowIndex);
    else onOpen?.();
  };
  const handleFocus = () => {
    if (actions) actions.onFocus(rowIndex);
    else onFocus?.();
  };
  const handleNavigate = (direction: "up" | "down" | "first" | "last") => {
    if (actions) actions.onNavigate(rowIndex, direction);
    else onNavigate?.(direction);
  };
  const handleTerminal = () => {
    if (actions) actions.onTerminal(project);
    else onTerminal?.();
  };
  const handleEditor = () => {
    if (actions) actions.onEditor(project);
    else onEditor?.();
  };
  const handleVisualStudioCode = () => {
    if (actions) actions.onVisualStudioCode(project);
    else onVisualStudioCode?.();
  };
  const handleWarp = () => {
    if (actions) actions.onWarp(project);
    else onWarp?.();
  };
  const handleCopyRecap = () => {
    if (actions) actions.onCopyRecap(project);
    else onCopyRecap?.();
  };
  const handleUpdate = (patch: ProjectPatch) => {
    if (actions) return actions.onUpdate(project.id, patch);
    return onUpdate ? onUpdate(patch) : Promise.resolve(false);
  };

  return (
    <li
      className="handoff-project-row"
      data-selected={selected}
      data-status={status}
      data-menu-open={isMenuOpen || undefined}
      data-testid={`project-card-${project.id}`}
      aria-posinset={setSize === undefined ? undefined : rowIndex + 1}
      aria-setsize={setSize}
    >
      <button
        ref={rowMainRef}
        className="handoff-row-main"
        type="button"
        data-project-index={rowIndex}
        tabIndex={active ? 0 : -1}
        aria-current={selected ? "true" : undefined}
        aria-describedby={matchDescriptionId}
        aria-label={t("project.rowAria", {
          project: project.name,
          status: statusLabel(status),
          summary: summaryConfidence,
          time: formatRelative(project.lastActivityAt),
          usage: usageDescription,
        })}
        onClick={handleOpen}
        onFocus={handleFocus}
        onKeyDown={(event) => {
          if (event.metaKey && event.key === "Enter") {
            event.preventDefault();
            event.stopPropagation();
            handleCopyRecap();
            return;
          }
          if (event.key === "ArrowUp" || event.key === "ArrowDown") {
            event.preventDefault();
            handleNavigate(event.key === "ArrowUp" ? "up" : "down");
            return;
          }
          if (event.key === "Home" || event.key === "End") {
            event.preventDefault();
            handleNavigate(event.key === "Home" ? "first" : "last");
          }
        }}
      >
        <span className="handoff-row-status">
          <StatusBadge status={status} />
        </span>
        <span className="handoff-row-project">
          <span className="handoff-row-title">
            <strong>{project.name}</strong>
            {project.pinned && <Pin aria-label={t("project.pinned")} />}
          </span>
          <span className="handoff-row-meta">
            {match ? (
              <span
                className="handoff-row-search-match"
                id={matchDescriptionId}
              >
                <span>{searchMatchLabel(match.field, t)}</span>
                <span>·</span>
                <span className="handoff-row-search-snippet">
                  {match.segments ? (
                    match.segments.map((segment, index) =>
                      segment.matched ? (
                        <mark key={index}>{segment.text}</mark>
                      ) : (
                        <Fragment key={index}>{segment.text}</Fragment>
                      ),
                    )
                  ) : (
                    <>
                      {match.before}
                      <mark>{match.matched}</mark>
                      {match.after}
                    </>
                  )}
                </span>
              </span>
            ) : (
              <>
                <span>{project.client ?? t("common.internal")}</span>
                <span aria-hidden="true">·</span>
                <code>{session?.gitBranch ?? t("common.noBranch")}</code>
              </>
            )}
          </span>
        </span>
        {liveToolLabel ? (
          <span
            className="agent-usage agent-usage-row"
            data-usage-state="missing"
            aria-label={liveToolLabel}
          >
            <span className="agent-usage-identity">
              <span>{liveToolLabel}</span>
            </span>
          </span>
        ) : (
          <AgentUsageCell
            session={session}
            running={running}
            variant="row"
          />
        )}
        <span
          className="handoff-row-brief"
          data-summary-state={project.summaryState}
        >
          <span className="handoff-row-state">
            <small>{currentStateLabel}</small>
            <span>{currentState}</span>
          </span>
          <span
            className="handoff-row-next"
            data-blocked={summary?.blocked || undefined}
          >
            <small>
              {summary?.blocked ? t("project.blocked") : t("project.nextStep")}
            </small>
            <span>
              {handoff ??
                (project.summaryState === "awaiting-summary"
                  ? t("project.waitingSummary")
                  : t("project.noNextStep"))}
            </span>
          </span>
        </span>
        <span
          className="handoff-row-activity"
          aria-label={`${t("project.lastActivity")}：${formatRelative(project.lastActivityAt)}`}
          title={`${t("project.lastActivity")} · ${formatRelative(project.lastActivityAt)}`}
        >
          <time dateTime={project.lastActivityAt ?? undefined}>
            {formatRelative(project.lastActivityAt)}
          </time>
        </span>
      </button>

      <div className="handoff-row-action">
        <details
          className="handoff-row-menu"
          ref={menuRef}
          open={isMenuOpen}
          data-placement={menuPlacement}
          onKeyDown={(event) => {
            if (event.key !== "Escape" || !isMenuOpen) {
              return;
            }
            event.preventDefault();
            event.stopPropagation();
            setIsMenuOpen(false);
            menuSummaryRef.current?.focus();
          }}
        >
          <summary
            ref={menuSummaryRef}
            aria-label={t("project.moreActions", { project: project.name })}
            onClick={(event) => {
              event.preventDefault();
              setIsMenuOpen(!isMenuOpen);
            }}
          >
            <MoreHorizontal aria-hidden="true" />
          </summary>
          {isMenuOpen && (
            <div
              className="handoff-row-menu-popover"
              ref={popoverRef}
              onClick={(event) => {
                const target = event.target as HTMLElement;
                const button = target.closest<HTMLButtonElement>(
                  "button:not(:disabled)",
                );
                if (button) {
                  setIsMenuOpen(false);
                  if (button.dataset.menuFocus !== "editor") {
                    menuSummaryRef.current?.focus();
                  }
                }
              }}
            >
              <button type="button" disabled={busy} onClick={handleTerminal}>
                <TerminalSquare aria-hidden="true" />
                <span>{t("project.terminal")}</span>
              </button>
              {namedEditor && (
                <button
                  type="button"
                  disabled={busy || !namedEditor.available}
                  title={
                    namedEditor.available
                      ? undefined
                      : t("project.namedEditorUnavailable", {
                          editor: namedEditor.name,
                        })
                  }
                  onClick={handleEditor}
                >
                  <Code2 aria-hidden="true" />
                  <span>
                    {namedEditor.available
                      ? t("project.namedEditor", {
                          editor: namedEditor.name,
                        })
                      : t("project.namedEditorUnavailable", {
                          editor: namedEditor.name,
                        })}
                  </span>
                </button>
              )}
              {!useConfiguredVisualStudioCode && (
                <button
                  type="button"
                  disabled={busy || !applications?.visualStudioCode}
                  title={
                    applications && !applications.visualStudioCode
                      ? t("project.visualStudioCodeUnavailable")
                      : undefined
                  }
                  onClick={handleVisualStudioCode}
                >
                  <Code2 aria-hidden="true" />
                  <span>
                    {!applications
                      ? t("project.visualStudioCodeChecking")
                      : applications.visualStudioCode
                        ? t("project.visualStudioCode")
                        : t("project.visualStudioCodeUnavailable")}
                  </span>
                </button>
              )}
              <button
                type="button"
                disabled={busy || !applications?.warp}
                title={
                  applications && !applications.warp
                    ? t("project.warpUnavailable")
                    : undefined
                }
                onClick={handleWarp}
              >
                <TerminalSquare aria-hidden="true" />
                <span>
                  {!applications
                    ? t("project.warpChecking")
                    : applications.warp
                      ? t("project.warp")
                      : t("project.warpUnavailable")}
                </span>
              </button>
              <hr className="handoff-row-menu-divider" aria-hidden="true" />
              <button type="button" disabled={busy} onClick={handleCopyRecap}>
                <Copy aria-hidden="true" />
                <span>{t("project.copyRecap")}</span>
              </button>
              <button
                type="button"
                disabled={
                  busy ||
                  acknowledgeBusy ||
                  !summary ||
                  summary.acknowledged
                }
                aria-busy={acknowledgeBusy || undefined}
                onClick={() => void acknowledge()}
              >
                <Check aria-hidden="true" />
                <span>
                  {summary?.acknowledged
                    ? t("project.acknowledged")
                    : t("project.acknowledge")}
                </span>
              </button>
              <hr className="handoff-row-menu-divider" aria-hidden="true" />
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleUpdate({ pinned: !project.pinned })}
              >
                {project.pinned ? (
                  <PinOff aria-hidden="true" />
                ) : (
                  <Pin aria-hidden="true" />
                )}
                <span>
                  {project.pinned ? t("project.unpin") : t("project.pin")}
                </span>
              </button>
              <button
                type="button"
                data-menu-focus="editor"
                disabled={busy || saving}
                onClick={() => {
                  if (submitPendingRef.current) return;
                  setEditing((current) => {
                    if (!current) {
                      setName(project.name);
                      setClient(project.client ?? "");
                    }
                    return !current;
                  });
                }}
              >
                {editing ? (
                  <X aria-hidden="true" />
                ) : (
                  <Pencil aria-hidden="true" />
                )}
                <span>{t("project.edit")}</span>
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleUpdate({ hidden: !project.hidden })}
              >
                {project.hidden ? (
                  <Eye aria-hidden="true" />
                ) : (
                  <EyeOff aria-hidden="true" />
                )}
                <span>
                  {project.hidden ? t("project.show") : t("project.hide")}
                </span>
              </button>
            </div>
          )}
        </details>
      </div>

      {editing && (
        <form
          className="handoff-row-editor"
          aria-busy={saving}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              cancelEdit();
            }
          }}
          onSubmit={(event) => void submitEdit(event)}
        >
          <label>
            <span>{t("project.name")}</span>
            <input
              ref={nameInputRef}
              value={name}
              required
              disabled={saving}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <label>
            <span>{t("project.client")}</span>
            <input
              value={client}
              placeholder={t("common.internal")}
              disabled={saving}
              onChange={(event) => setClient(event.target.value)}
            />
          </label>
          <div className="handoff-row-editor-actions">
            <button
              ref={saveButtonRef}
              type="submit"
              disabled={busy || saving || !name.trim()}
            >
              {t("common.save")}
            </button>
            <button
              type="button"
              className="secondary-button"
              disabled={saving}
              onClick={cancelEdit}
            >
              {t("common.cancel")}
            </button>
          </div>
        </form>
      )}
    </li>
  );
}

function searchMatchLabel(
  field: ProjectMatchField,
  t: TFunction,
): string {
  switch (field) {
    case "name":
      return t("project.searchMatch.name");
    case "folder":
      return t("project.searchMatch.folder");
    case "path":
      return t("project.searchMatch.path");
    case "client":
      return t("project.searchMatch.client");
    case "tool":
      return t("project.searchMatch.tool");
    case "branch":
      return t("project.searchMatch.branch");
    case "state":
      return t("project.searchMatch.state");
    case "open-item":
      return t("project.searchMatch.openItem");
    case "next-step":
      return t("project.searchMatch.nextStep");
    case "decision":
      return t("project.searchMatch.decision");
    case "key-file":
      return t("project.searchMatch.keyFile");
    case "blocker":
      return t("project.searchMatch.blocker");
    case "multiple-fields":
      return t("project.searchMatch.multiple");
  }
}

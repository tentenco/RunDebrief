import {
  Activity,
  Archive,
  BarChart3,
  CircleAlert,
  Clock3,
  Database,
  LayoutDashboard,
  LifeBuoy,
  Pin,
  Search,
  Settings,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { currentLocale } from "../i18n";
import {
  collectProjectMatches,
  highlightOccurrences,
  tokenizeSearchQuery,
  type ProjectFieldMatch,
  type ProjectMatchField,
} from "../lib/project-search";
import type { Project, SidebarSelection } from "../types";

interface CommandPaletteProps {
  projects: Project[];
  onClose(): void;
  onPage(selection: SidebarSelection): void;
  onProject(project: Project): void;
}

interface PageCommand {
  kind: "page";
  id: string;
  label: string;
  detail: string;
  icon: LucideIcon;
  selection: SidebarSelection;
}

interface ProjectCommand {
  kind: "project";
  id: string;
  label: string;
  detail: string;
  project: Project;
  matches: ProjectFieldMatch[];
}

type PaletteCommand = PageCommand | ProjectCommand;

const FOCUSABLE_SELECTOR = [
  "input:not([disabled])",
  "button:not([disabled])",
  "a[href]",
  '[tabindex]:not([tabindex="-1"])',
  '[contenteditable="true"]',
].join(",");

export function CommandPalette({
  projects,
  onClose,
  onPage,
  onProject,
}: CommandPaletteProps) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const keyboardNavRef = useRef(false);
  const listboxId = useId();
  const previewId = useId();
  const normalizedQuery = query
    .trim()
    .toLocaleLowerCase(currentLocale());
  const pageCommands = useMemo<PageCommand[]>(
    () => [
      {
        kind: "page",
        id: "overview",
        label: t("command.pages.overview"),
        detail: t("command.pages.overviewDetail"),
        icon: LayoutDashboard,
        selection: { kind: "all" },
      },
      {
        kind: "page",
        id: "usage",
        label: t("command.pages.usage"),
        detail: t("command.pages.usageDetail"),
        icon: BarChart3,
        selection: { kind: "usage" },
      },
      {
        kind: "page",
        id: "attention",
        label: t("command.pages.attention"),
        detail: t("command.pages.attentionDetail"),
        icon: CircleAlert,
        selection: { kind: "attention" },
      },
      {
        kind: "page",
        id: "running",
        label: t("command.pages.running"),
        detail: t("command.pages.runningDetail"),
        icon: Activity,
        selection: { kind: "running" },
      },
      {
        kind: "page",
        id: "recovery",
        label: t("command.pages.recovery"),
        detail: t("command.pages.recoveryDetail"),
        icon: LifeBuoy,
        selection: { kind: "recovery" },
      },
      {
        kind: "page",
        id: "recent",
        label: t("command.pages.recent"),
        detail: t("command.pages.recentDetail"),
        icon: Clock3,
        selection: { kind: "recent" },
      },
      {
        kind: "page",
        id: "pinned",
        label: t("command.pages.pinned"),
        detail: t("command.pages.pinnedDetail"),
        icon: Pin,
        selection: { kind: "pinned" },
      },
      {
        kind: "page",
        id: "hidden",
        label: t("command.pages.hidden"),
        detail: t("command.pages.hiddenDetail"),
        icon: Archive,
        selection: { kind: "hidden" },
      },
      {
        kind: "page",
        id: "sources",
        label: t("command.pages.sources"),
        detail: t("command.pages.sourcesDetail"),
        icon: Database,
        selection: { kind: "sources" },
      },
      {
        kind: "page",
        id: "settings",
        label: t("command.pages.settings"),
        detail: t("command.pages.settingsDetail"),
        icon: Settings,
        selection: { kind: "settings" },
      },
    ],
    [t],
  );
  const internalLabel = t("common.internal");
  const commands = useMemo<PaletteCommand[]>(() => {
    // Pages follow the same any-order token rule as projects, so a two-token
    // query keeps finding a page.
    const queryTokens = tokenizeSearchQuery(query, currentLocale());
    const matchesIn = (value: string) => {
      const haystack = value.toLocaleLowerCase(currentLocale());
      return queryTokens.every((token) => haystack.includes(token));
    };
    // A page whose label matches is a navigation intent and stays first. A page
    // that matches only in its description is weaker evidence than a real
    // content hit, so it ranks after the project matches.
    const labelPages = pageCommands.filter((command) =>
      matchesIn(command.label),
    );
    const detailPages = pageCommands.filter(
      (command) => !matchesIn(command.label) && matchesIn(command.detail),
    );
    const pages = [...labelPages, ...detailPages];

    if (!normalizedQuery) {
      const recent = projects
        .filter((project) => !project.hidden)
        .slice(0, 5)
        .map((project) => projectCommand(project, []));
      return [...pages, ...recent];
    }

    // Match the whole in-memory overview corpus, not just the row labels, so a
    // decision or blocker phrase is findable. Empty-query behavior is unchanged.
    const matched: ProjectCommand[] = [];
    for (const project of projects) {
      const matches = collectProjectMatches(
        project,
        query,
        currentLocale(),
        internalLabel,
      );
      if (!matches.length) continue;
      matched.push(projectCommand(project, matches));
      if (matched.length >= 20) break;
    }
    return [...labelPages, ...matched, ...detailPages];

    function projectCommand(
      project: Project,
      matches: ProjectFieldMatch[],
    ): ProjectCommand {
      return {
        kind: "project",
        id: String(project.id),
        label: project.name,
        detail: t("command.projectDetail", {
          client: project.client ?? internalLabel,
          tool: project.latestSession?.tool ?? t("common.noSession"),
        }),
        project,
        matches,
      };
    }
  }, [internalLabel, normalizedQuery, pageCommands, projects, query, t]);

  useEffect(() => {
    setActiveIndex((current) =>
      Math.max(0, Math.min(current, commands.length - 1)),
    );
  }, [commands.length]);

  useEffect(() => {
    if (!keyboardNavRef.current) return;
    keyboardNavRef.current = false;
    const active = commands[activeIndex];
    if (!active) return;
    const element = document.getElementById(
      `command-${active.kind}-${active.id}`,
    );
    element?.scrollIntoView?.({ block: "nearest" });
  }, [activeIndex, commands]);

  const run = (command: PaletteCommand | undefined) => {
    if (!command) return;
    if (command.kind === "page") onPage(command.selection);
    else onProject(command.project);
  };

  const containTabFocus = (
    event: React.KeyboardEvent<HTMLElement>,
  ) => {
    if (event.key !== "Tab") return;
    const focusable = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>(
        FOCUSABLE_SELECTOR,
      ),
    ).filter(
      (element) =>
        element.tabIndex >= 0 &&
        !element.hasAttribute("hidden") &&
        element.getAttribute("aria-hidden") !== "true",
    );
    const first = focusable[0];
    const last = focusable.at(-1);
    if (!first || !last) {
      event.preventDefault();
      return;
    }

    const active = document.activeElement;
    if (first === last) {
      event.preventDefault();
      first.focus();
      return;
    }
    if (
      event.shiftKey &&
      (active === first || !event.currentTarget.contains(active))
    ) {
      event.preventDefault();
      last.focus();
      return;
    }
    if (
      !event.shiftKey &&
      (active === last || !event.currentTarget.contains(active))
    ) {
      event.preventDefault();
      first.focus();
    }
  };

  return (
    <div
      className="command-backdrop"
      role="presentation"
      onMouseDown={onClose}
    >
      <section
        className="command-palette"
        role="dialog"
        aria-modal="true"
        aria-label={t("command.ariaLabel")}
        onMouseDown={(event) => event.stopPropagation()}
        onKeyDown={containTabFocus}
      >
        <label className="command-search">
          <Search aria-hidden="true" />
          <span className="sr-only">{t("command.search")}</span>
          <input
            autoFocus
            role="combobox"
            aria-label={t("command.search")}
            aria-expanded={commands.length > 0}
            aria-controls={listboxId}
            aria-activedescendant={
              commands[activeIndex]
                ? `command-${commands[activeIndex].kind}-${commands[activeIndex].id}`
                : undefined
            }
            value={query}
            placeholder={t("command.placeholder")}
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                onClose();
                return;
              }
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                if (!commands.length) return;
                keyboardNavRef.current = true;
                const direction = event.key === "ArrowDown" ? 1 : -1;
                setActiveIndex(
                  (current) =>
                    (current + direction + commands.length) %
                    commands.length,
                );
                return;
              }
              if (event.key === "Home" || event.key === "End") {
                event.preventDefault();
                if (!commands.length) return;
                keyboardNavRef.current = true;
                setActiveIndex(event.key === "Home" ? 0 : commands.length - 1);
                return;
              }
              if (event.key === "Enter") {
                event.preventDefault();
                run(commands[activeIndex]);
              }
            }}
          />
          <kbd>ESC</kbd>
        </label>

        <div className="command-body">
        <div
          className="command-results"
          id={listboxId}
          role={commands.length ? "listbox" : undefined}
          aria-label={commands.length ? t("command.resultsLabel") : undefined}
        >
          {commands.map((command, index) => {
            const Icon = command.kind === "page" ? command.icon : null;
            return (
              <button
                key={`${command.kind}-${command.id}`}
                id={`command-${command.kind}-${command.id}`}
                type="button"
                role="option"
                aria-selected={index === activeIndex}
                aria-describedby={
                  index === activeIndex ? previewId : undefined
                }
                data-active={index === activeIndex}
                onMouseEnter={() => {
                  keyboardNavRef.current = false;
                  setActiveIndex(index);
                }}
                onClick={() => run(command)}
              >
                <span className="command-result-icon" aria-hidden="true">
                  {Icon ? (
                    <Icon />
                  ) : (
                    command.label.slice(0, 1).toLocaleUpperCase()
                  )}
                </span>
                <span>
                  <strong>{command.label}</strong>
                  <small>{command.detail}</small>
                  {command.kind === "project" && command.matches[0] ? (
                    <small className="command-result-snippet">
                      <span className="command-result-field">
                        {matchFieldLabel(command.matches[0].field, t)}
                      </span>
                      <span>
                        {command.matches[0].match.segments ? (
                          command.matches[0].match.segments.map(
                            (segment, segmentIndex) =>
                              segment.matched ? (
                                <mark key={segmentIndex}>{segment.text}</mark>
                              ) : (
                                <span key={segmentIndex}>{segment.text}</span>
                              ),
                          )
                        ) : (
                          <>
                            {command.matches[0].match.before}
                            <mark>{command.matches[0].match.matched}</mark>
                            {command.matches[0].match.after}
                          </>
                        )}
                      </span>
                    </small>
                  ) : null}
                </span>
                <kbd>↩</kbd>
              </button>
            );
          })}
          {commands.length === 0 && (
            <p className="command-empty" role="status">
              {normalizedQuery
                ? t("command.emptyScoped", { query: query.trim() })
                : t("command.empty")}
            </p>
          )}
        </div>

        <CommandPreview
          command={commands[activeIndex]}
          query={query}
          hasQuery={Boolean(normalizedQuery)}
          previewId={previewId}
        />
        </div>

        <footer className="command-footer">
          <span>
            <kbd>↑↓</kbd> {t("command.select")}
          </span>
          <span>
            <kbd>↩</kbd> {t("command.open")}
          </span>
          <span>
            <kbd>ESC</kbd> {t("command.close")}
          </span>
          <span className="command-coverage">{t("command.coverage")}</span>
        </footer>
      </section>
    </div>
  );
}

interface CommandPreviewProps {
  command: PaletteCommand | undefined;
  query: string;
  hasQuery: boolean;
  previewId: string;
}

/**
 * Renders the block that contains the match so a result can be recognised
 * without navigating. Presentation only — it performs no read and never
 * changes selection.
 */
function CommandPreview({
  command,
  query,
  hasQuery,
  previewId,
}: CommandPreviewProps) {
  const { t } = useTranslation();

  if (!command || command.kind !== "project" || !command.matches.length) {
    return (
      <aside className="command-preview" id={previewId}>
        <p className="command-preview-hint">
          {hasQuery ? t("command.previewEmpty") : t("command.previewHint")}
        </p>
      </aside>
    );
  }

  const primary = command.matches[0]!;
  const others = command.matches.slice(1);
  const session = command.project.latestSession;
  const meta = [
    command.project.path,
    session?.tool ?? t("common.noSession"),
    session?.gitBranch,
  ].filter((value): value is string => Boolean(value));

  return (
    <aside className="command-preview" id={previewId}>
      <header className="command-preview-header">
        <strong>{command.project.name}</strong>
        <small>{meta.join(" · ")}</small>
      </header>

      <p className="command-preview-field">
        {t("command.matchedIn", {
          field: matchFieldLabel(primary.field, t),
        })}
      </p>

      <div className="command-preview-block">
        {highlightOccurrences(primary.value, query, currentLocale()).map(
          (segment, index) =>
            segment.matched ? (
              <mark key={index}>{segment.text}</mark>
            ) : (
              <span key={index}>{segment.text}</span>
            ),
        )}
      </div>

      {others.length > 0 && (
        <footer className="command-preview-more">
          <p>{t("command.otherMatches", { count: others.length })}</p>
          <ul>
            {others.map((entry, index) => (
              <li key={`${entry.field}-${index}`}>
                <span className="command-result-field">
                  {matchFieldLabel(entry.field, t)}
                </span>
                <span>
                  {entry.match.segments ? (
                    entry.match.segments.map((segment, segmentIndex) =>
                      segment.matched ? (
                        <mark key={segmentIndex}>{segment.text}</mark>
                      ) : (
                        <span key={segmentIndex}>{segment.text}</span>
                      ),
                    )
                  ) : (
                    <>
                      {entry.match.before}
                      <mark>{entry.match.matched}</mark>
                      {entry.match.after}
                    </>
                  )}
                </span>
              </li>
            ))}
          </ul>
        </footer>
      )}
    </aside>
  );
}

function matchFieldLabel(
  field: ProjectMatchField,
  t: TFunction<"translation">,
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

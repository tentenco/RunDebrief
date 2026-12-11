import type { Components } from "react-markdown";
import {
  Children,
  isValidElement,
  memo,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { useTranslation } from "react-i18next";
import { rehypeCodeHighlight } from "../lib/code-highlight";

const REMARK_PLUGINS = [remarkGfm];
const REHYPE_PLUGINS = [rehypeCodeHighlight];

type CopyState = "idle" | "copying" | "copied" | "failed";

interface MarkdownContentProps {
  markdown: string;
  className?: string;
  codeActionsEnabled?: boolean;
  onOpenExternalLink?(url: string): void;
}

export const MarkdownContent = memo(function MarkdownContent({
  markdown,
  className,
  codeActionsEnabled = true,
  onOpenExternalLink,
}: MarkdownContentProps) {
  const { t } = useTranslation();
  const safeComponents = useMemo<Components>(
    () => ({
      a({ children, href }) {
        const externalUrl = safeExternalUrl(href);
        if (externalUrl && onOpenExternalLink) {
          return (
            <a
              className="markdown-link"
              href={externalUrl}
              target="_blank"
              rel="noopener noreferrer"
              title={t("markdown.externalLinkHelp")}
              onClick={(event) => {
                event.preventDefault();
                onOpenExternalLink(externalUrl);
              }}
            >
              {children}
              <span aria-hidden="true"> ↗</span>
            </a>
          );
        }
        return (
          <span
            className="markdown-link"
            role="note"
            aria-label={t("markdown.externalLinkDisabled")}
            title={t("markdown.externalLinkHelp")}
          >
            {children}
            <span aria-hidden="true"> ↗</span>
          </span>
        );
      },
      img({ alt }) {
        const description =
          alt?.trim() || t("markdown.missingImageDescription");
        return (
          <span
            className="markdown-image-placeholder"
            role="note"
            aria-label={t("markdown.remoteImageBlocked", { description })}
          >
            {t("markdown.imageBlocked", { description })}
          </span>
        );
      },
      pre({ children }) {
        const codeElement = Children.toArray(children).find(isValidElement);
        if (!codeElement) return <pre>{children}</pre>;
        const codeProps = codeElement.props as {
          children?: ReactNode;
          className?: string;
        };
        return (
          <MarkdownCodeBlock
            actionsEnabled={codeActionsEnabled}
            code={textContent(codeProps.children).replace(/\n$/, "")}
            language={normalizedLanguage(codeProps.className)}
          >
            {codeElement}
          </MarkdownCodeBlock>
        );
      },
    }),
    [codeActionsEnabled, onOpenExternalLink, t],
  );
  const classes = ["markdown-content", className].filter(Boolean).join(" ");
  return (
    <div className={classes}>
      <ReactMarkdown
        components={safeComponents}
        rehypePlugins={REHYPE_PLUGINS}
        remarkPlugins={REMARK_PLUGINS}
        skipHtml
      >
        {markdown}
      </ReactMarkdown>
    </div>
  );
});

function safeExternalUrl(href: string | undefined): string | null {
  if (!href || href.length > 8_192) return null;
  try {
    const url = new URL(href);
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      !url.hostname ||
      url.username ||
      url.password
    ) {
      return null;
    }
    return href;
  } catch {
    return null;
  }
}

function MarkdownCodeBlock({
  actionsEnabled,
  children,
  code,
  language,
}: {
  actionsEnabled: boolean;
  children: ReactNode;
  code: string;
  language: "ts" | "json" | "bash" | null;
}) {
  const { t } = useTranslation();
  const [result, setResult] = useState<{ status: CopyState; code: string; generation: number }>({ status: "idle", code, generation: 0 });
  const [pending, setPending] = useState(false);
  const resetTimer = useRef<number | null>(null);
  const mounted = useRef(true);
  const source = useRef(code);
  const generation = useRef(0);
  const inFlight = useRef<number | null>(null);
  if (source.current !== code) {
    source.current = code;
    generation.current += 1;
  }
  const copyState: CopyState = pending ? "copying" : result.code === code && result.generation === generation.current ? result.status : "idle";

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      generation.current += 1;
      inFlight.current = null;
      if (resetTimer.current !== null) window.clearTimeout(resetTimer.current);
    };
  }, []);
  useEffect(() => () => {
    if (resetTimer.current !== null) {
      window.clearTimeout(resetTimer.current);
      resetTimer.current = null;
    }
  }, [code]);

  const handleCopy = async () => {
    if (!actionsEnabled || inFlight.current !== null || !mounted.current) return;
    const token = ++generation.current;
    const current = () => mounted.current && generation.current === token && source.current === code;
    inFlight.current = token;
    if (resetTimer.current !== null) {
      window.clearTimeout(resetTimer.current);
      resetTimer.current = null;
    }
    setPending(true);
    setResult({ status: "copying", code, generation: token });
    try {
      await navigator.clipboard.writeText(code);
      if (!current()) return;
      setResult({ status: "copied", code, generation: token });
      resetTimer.current = window.setTimeout(() => {
        if (current()) setResult({ status: "idle", code, generation: token });
        resetTimer.current = null;
      }, 1_600);
    } catch {
      if (current()) setResult({ status: "failed", code, generation: token });
    } finally {
      if (inFlight.current === token) {
        inFlight.current = null;
        if (mounted.current) setPending(false);
      }
    }
  };

  const copyLabel =
    copyState === "copied"
      ? t("markdown.copiedCode")
      : copyState === "failed"
        ? t("markdown.copyCodeFailed")
        : t("markdown.copyCode");

  return (
    <div className="markdown-code-block">
      <div className="markdown-code-toolbar">
        <span data-language={language ?? "code"}>
          {language ?? t("markdown.codeLabel")}
        </span>
        {actionsEnabled && (
          <button
            type="button"
            aria-live="polite"
            aria-disabled={copyState === "copying"}
            aria-busy={copyState === "copying"}
            onClick={handleCopy}
          >
            {copyLabel}
          </button>
        )}
      </div>
      <pre>{children}</pre>
    </div>
  );
}

function normalizedLanguage(
  className: string | undefined,
): "ts" | "json" | "bash" | null {
  const language = className
    ?.split(/\s+/)
    .find((value) => value.startsWith("language-"))
    ?.slice("language-".length)
    .toLocaleLowerCase();
  if (language === "ts" || language === "typescript") return "ts";
  if (language === "json") return "json";
  if (
    language === "bash" ||
    language === "sh" ||
    language === "shell" ||
    language === "zsh"
  ) {
    return "bash";
  }
  return null;
}

function textContent(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (Array.isArray(node)) return node.map(textContent).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return textContent(node.props.children);
  }
  return "";
}

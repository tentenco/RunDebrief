interface HastText {
  type: "text";
  value: string;
}

interface HastElement {
  type: "element";
  tagName: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

interface HastRoot {
  type: "root";
  children?: HastNode[];
}

type HastNode = HastText | HastElement | HastRoot | { type: string; children?: HastNode[] };

type TokenClass =
  | "hljs-comment"
  | "hljs-quote"
  | "hljs-keyword"
  | "hljs-selector-tag"
  | "hljs-literal"
  | "hljs-string"
  | "hljs-regexp"
  | "hljs-addition"
  | "hljs-number"
  | "hljs-symbol"
  | "hljs-bullet"
  | "hljs-title"
  | "hljs-section"
  | "hljs-function"
  | "hljs-variable"
  | "hljs-attribute"
  | "hljs-deletion";

interface TokenRule {
  pattern: RegExp;
  className: TokenClass | null;
}

type CanonicalLanguage =
  | "ts"
  | "json"
  | "bash"
  | "rust"
  | "python"
  | "sql"
  | "css"
  | "yaml"
  | "diff"
  | "xml"
  | "markdown";

const LANGUAGE_ALIASES: Readonly<Record<string, CanonicalLanguage>> = {
  ts: "ts",
  typescript: "ts",
  tsx: "ts",
  js: "ts",
  javascript: "ts",
  jsx: "ts",
  mjs: "ts",
  cjs: "ts",
  json: "json",
  jsonc: "json",
  bash: "bash",
  sh: "bash",
  shell: "bash",
  zsh: "bash",
  rust: "rust",
  rs: "rust",
  python: "python",
  py: "python",
  sql: "sql",
  css: "css",
  scss: "css",
  yaml: "yaml",
  yml: "yaml",
  diff: "diff",
  patch: "diff",
  xml: "xml",
  html: "xml",
  svg: "xml",
  markdown: "markdown",
  md: "markdown",
};

const LANGUAGE_RULES: Readonly<Record<CanonicalLanguage, readonly TokenRule[]>> = {
  ts: [
    { pattern: /^\/\/[^\n]*/, className: "hljs-comment" },
    { pattern: /^\/\*[\s\S]*?(?:\*\/|$)/, className: "hljs-comment" },
    { pattern: /^`(?:\\[\s\S]|[^`\\])*`/, className: "hljs-string" },
    { pattern: /^"(?:\\.|[^"\\\n])*"/, className: "hljs-string" },
    { pattern: /^'(?:\\.|[^'\\\n])*'/, className: "hljs-string" },
    {
      pattern:
        /^\b(?:abstract|as|async|await|break|case|catch|class|const|continue|debugger|declare|default|delete|do|else|enum|export|extends|finally|for|from|function|get|if|implements|import|in|infer|instanceof|interface|is|keyof|let|module|namespace|new|of|override|private|protected|public|readonly|return|satisfies|set|static|super|switch|this|throw|try|type|typeof|var|void|while|with|yield)\b/,
      className: "hljs-keyword",
    },
    {
      pattern: /^\b(?:true|false|null|undefined|NaN|Infinity)\b/,
      className: "hljs-literal",
    },
    {
      pattern: /^\b(?:0x[\da-fA-F_]+|0b[01_]+|0o[0-7_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?n?)\b/,
      className: "hljs-number",
    },
    {
      pattern: /^\b[A-Za-z_$][\w$]*(?=\s*\()/,
      className: "hljs-title",
    },
  ],
  json: [
    { pattern: /^\/\/[^\n]*/, className: "hljs-comment" },
    { pattern: /^"(?:\\.|[^"\\\n])*"(?=\s*:)/, className: "hljs-attribute" },
    { pattern: /^"(?:\\.|[^"\\\n])*"/, className: "hljs-string" },
    { pattern: /^\b(?:true|false|null)\b/, className: "hljs-literal" },
    { pattern: /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b/, className: "hljs-number" },
  ],
  bash: [
    { pattern: /^#[^\n]*/, className: "hljs-comment" },
    { pattern: /^"(?:\\.|[^"\\])*"/, className: "hljs-string" },
    { pattern: /^'[^']*'/, className: "hljs-string" },
    { pattern: /^(?:\$\{[^}]+\}|\$[A-Za-z_]\w*|\$[0-9?@#*$!-])/, className: "hljs-variable" },
    {
      pattern:
        /^\b(?:if|then|else|elif|fi|for|while|until|do|done|case|esac|in|function|select|local|export|readonly|declare|unset|return|exit|shift|trap|source)\b/,
      className: "hljs-keyword",
    },
    { pattern: /^\b(?:true|false)\b/, className: "hljs-literal" },
    { pattern: /^--?[A-Za-z0-9][\w-]*/, className: "hljs-attribute" },
    { pattern: /^\b\d+\b/, className: "hljs-number" },
  ],
  rust: [
    { pattern: /^\/\/[^\n]*/, className: "hljs-comment" },
    { pattern: /^\/\*[\s\S]*?(?:\*\/|$)/, className: "hljs-comment" },
    { pattern: /^b?"(?:\\.|[^"\\])*"/, className: "hljs-string" },
    { pattern: /^'(?:\\.|[^'\\\n])'/, className: "hljs-string" },
    { pattern: /^'[A-Za-z_]\w*/, className: "hljs-symbol" },
    { pattern: /^#!?\[[^\]]*\]/, className: "hljs-attribute" },
    {
      pattern:
        /^\b(?:as|async|await|break|const|continue|crate|dyn|else|enum|extern|fn|for|if|impl|in|let|loop|match|mod|move|mut|pub|ref|return|self|Self|static|struct|super|trait|type|unsafe|use|where|while)\b/,
      className: "hljs-keyword",
    },
    { pattern: /^\b(?:true|false|Some|None|Ok|Err)\b/, className: "hljs-literal" },
    {
      pattern: /^\b(?:0x[\da-fA-F_]+|0b[01_]+|0o[0-7_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?(?:[iu](?:8|16|32|64|128|size)|f(?:32|64))?)\b/,
      className: "hljs-number",
    },
    { pattern: /^\b[A-Za-z_]\w*!/, className: "hljs-function" },
    { pattern: /^\b[A-Za-z_]\w*(?=\s*\()/, className: "hljs-title" },
  ],
  python: [
    { pattern: /^#[^\n]*/, className: "hljs-comment" },
    { pattern: /^(?:[furbFURB]{0,2})(?:"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$))/, className: "hljs-string" },
    { pattern: /^(?:[furbFURB]{0,2})(?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')/, className: "hljs-string" },
    { pattern: /^@[A-Za-z_][\w.]*/, className: "hljs-attribute" },
    {
      pattern:
        /^\b(?:and|as|assert|async|await|break|class|continue|def|del|elif|else|except|finally|for|from|global|if|import|in|is|lambda|nonlocal|not|or|pass|raise|return|try|while|with|yield|match|case)\b/,
      className: "hljs-keyword",
    },
    { pattern: /^\b(?:True|False|None)\b/, className: "hljs-literal" },
    {
      pattern: /^\b(?:0x[\da-fA-F_]+|0b[01_]+|0o[0-7_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)\b/,
      className: "hljs-number",
    },
    { pattern: /^\b[A-Za-z_]\w*(?=\s*\()/, className: "hljs-title" },
  ],
  sql: [
    { pattern: /^--[^\n]*/, className: "hljs-comment" },
    { pattern: /^\/\*[\s\S]*?(?:\*\/|$)/, className: "hljs-comment" },
    { pattern: /^'(?:''|[^'])*'/, className: "hljs-string" },
    {
      pattern:
        /^\b(?:SELECT|FROM|WHERE|JOIN|LEFT|RIGHT|INNER|OUTER|CROSS|ON|AS|WITH|MATERIALIZED|NOT|AND|OR|IN|IS|NULL|CASE|WHEN|THEN|ELSE|END|GROUP|BY|ORDER|ASC|DESC|LIMIT|OFFSET|HAVING|UNION|ALL|DISTINCT|OVER|PARTITION|BETWEEN|EXISTS|INSERT|INTO|VALUES|UPDATE|SET|DELETE|CREATE|TABLE|INDEX|DROP|ALTER|PRAGMA|COALESCE|COUNT|SUM|MIN|MAX|AVG|ROW_NUMBER)\b/i,
      className: "hljs-keyword",
    },
    { pattern: /^\b(?:TRUE|FALSE)\b/i, className: "hljs-literal" },
    { pattern: /^\b\d+(?:\.\d+)?\b/, className: "hljs-number" },
  ],
  css: [
    { pattern: /^\/\*[\s\S]*?(?:\*\/|$)/, className: "hljs-comment" },
    { pattern: /^(?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')/, className: "hljs-string" },
    { pattern: /^@[a-zA-Z-]+/, className: "hljs-keyword" },
    { pattern: /^--[a-zA-Z0-9-]+/, className: "hljs-variable" },
    { pattern: /^[a-zA-Z-]+(?=\s*:)/, className: "hljs-attribute" },
    { pattern: /^#[\da-fA-F]{3,8}\b/, className: "hljs-number" },
    { pattern: /^-?\d+(?:\.\d+)?(?:px|rem|em|%|vh|vw|ms|s|deg|fr)?\b/, className: "hljs-number" },
  ],
  yaml: [
    { pattern: /^#[^\n]*/, className: "hljs-comment" },
    { pattern: /^(?:"(?:\\.|[^"\\\n])*"|'(?:''|[^'\n])*')/, className: "hljs-string" },
    { pattern: /^[A-Za-z0-9_.-]+(?=\s*:)/, className: "hljs-attribute" },
    { pattern: /^\b(?:true|false|null|yes|no)\b/i, className: "hljs-literal" },
    { pattern: /^-?\d+(?:\.\d+)?\b/, className: "hljs-number" },
  ],
  diff: [
    { pattern: /^@@[^\n]*/, className: "hljs-section" },
    { pattern: /^\+[^\n]*/, className: "hljs-addition" },
    { pattern: /^-[^\n]*/, className: "hljs-deletion" },
  ],
  xml: [
    { pattern: /^<!--[\s\S]*?(?:-->|$)/, className: "hljs-comment" },
    { pattern: /^<\/?[A-Za-z][\w:-]*/, className: "hljs-selector-tag" },
    { pattern: /^\/?>/, className: "hljs-selector-tag" },
    { pattern: /^(?:"[^"]*"|'[^']*')/, className: "hljs-string" },
    { pattern: /^[A-Za-z_:][\w:.-]*(?=\s*=)/, className: "hljs-attribute" },
  ],
  markdown: [
    { pattern: /^#{1,6}[ \t]+[^\n]*/, className: "hljs-section" },
    { pattern: /^>[ \t]?[^\n]*/, className: "hljs-quote" },
    { pattern: /^`[^`\n]+`/, className: "hljs-string" },
    { pattern: /^(?:[-*+]|\d+\.)(?=[ \t])/, className: "hljs-bullet" },
  ],
};

function resolveLanguage(classNames: unknown): CanonicalLanguage | null {
  const list = Array.isArray(classNames)
    ? classNames
    : typeof classNames === "string"
      ? classNames.split(/\s+/)
      : [];
  for (const entry of list) {
    if (typeof entry !== "string") continue;
    if (entry.startsWith("language-")) {
      const raw = entry.slice("language-".length).toLowerCase();
      if (raw in LANGUAGE_ALIASES) return LANGUAGE_ALIASES[raw]!;
    }
  }
  return null;
}

function extractText(nodes: readonly HastNode[] | undefined): string {
  if (!nodes) return "";
  let result = "";
  for (const node of nodes) {
    if (node.type === "text" && "value" in node && typeof node.value === "string") {
      result += node.value;
    } else if ("children" in node && Array.isArray(node.children)) {
      result += extractText(node.children);
    }
  }
  return result;
}

export function tokenizeCode(
  code: string,
  language: CanonicalLanguage,
): HastNode[] {
  const rules = LANGUAGE_RULES[language];
  const nodes: HastNode[] = [];
  let plain = "";
  let pos = 0;

  const flushPlain = () => {
    if (!plain) return;
    nodes.push({ type: "text", value: plain });
    plain = "";
  };

  while (pos < code.length) {
    const ch = code.charCodeAt(pos);
    // Fast-forward whitespace spans without running rule regexes.
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13) {
      let end = pos + 1;
      while (end < code.length) {
        const next = code.charCodeAt(end);
        if (next !== 32 && next !== 9 && next !== 10 && next !== 13) break;
        end += 1;
      }
      plain += code.slice(pos, end);
      pos = end;
      continue;
    }

    const slice = code.slice(pos);
    let matched = false;

    for (let i = 0; i < rules.length; i += 1) {
      const rule = rules[i]!;
      // Line-anchored languages (diff, markdown headings/quotes/bullets) only match at line start.
      if (
        (language === "diff" || language === "markdown") &&
        rule.className !== "hljs-string" &&
        pos > 0 &&
        code.charCodeAt(pos - 1) !== 10
      ) {
        continue;
      }
      const match = rule.pattern.exec(slice);
      if (!match || match[0].length === 0) continue;
      const text = match[0];
      if (rule.className) {
        flushPlain();
        nodes.push({
          type: "element",
          tagName: "span",
          properties: { className: [rule.className] },
          children: [{ type: "text", value: text }],
        });
      } else {
        plain += text;
      }
      pos += text.length;
      matched = true;
      break;
    }

    if (!matched) {
      // Advance by whole identifier or single punctuation character to avoid O(N) regex work inside plain identifiers.
      const ident = /^[A-Za-z_$][\w$]*/.exec(slice);
      if (ident) {
        plain += ident[0];
        pos += ident[0].length;
      } else {
        plain += code[pos]!;
        pos += 1;
      }
    }
  }

  flushPlain();
  return nodes;
}

function visitPreCode(node: HastNode): void {
  if (!("children" in node) || !Array.isArray(node.children)) return;

  if (node.type === "element" && (node as HastElement).tagName === "pre") {
    for (const child of node.children) {
      if (child.type === "element" && (child as HastElement).tagName === "code") {
        const codeEl = child as HastElement;
        const props = (codeEl.properties ??= {});
        const language = resolveLanguage(props.className);
        if (!language) continue;
        const source = extractText(codeEl.children);
        if (!source) continue;

        const existingClasses = Array.isArray(props.className)
          ? props.className
          : typeof props.className === "string"
            ? props.className.split(/\s+/).filter(Boolean)
            : [];
        if (!existingClasses.includes("hljs")) {
          props.className = ["hljs", ...existingClasses];
        }
        codeEl.children = tokenizeCode(source, language);
      }
    }
    return;
  }

  for (const child of node.children) {
    visitPreCode(child);
  }
}

export function rehypeCodeHighlight() {
  return (tree: HastNode): void => {
    visitPreCode(tree);
  };
}

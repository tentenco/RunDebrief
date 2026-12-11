import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// All findings contain rule + relative file + line only; never matched content.
export const finding = (rule, file = ".", line = 1) => `${rule} ${file}:${line}`;

function git(root, args, input) {
  const result = spawnSync("git", args, {
    cwd: root, input, encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, GIT_ATTR_NOSYSTEM: "1" },
  });
  if (result.status !== 0) throw new Error(finding("git.failed"));
  return result.stdout;
}

export function repositoryRoot() {
  // Suppress Git diagnostics, which can contain private absolute paths.
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch { throw new Error(finding("git.root-unavailable")); }
}

export function validateRelative(file) {
  if (!file || path.isAbsolute(file) || file.split("/").some((part) => part === ".." || part === "." || !part) || /[\\\x00-\x1f\x7f]/.test(file)) {
    throw new Error(finding("file.invalid-relative-path"));
  }
}

export function intendedPublicFiles(root) {
  const files = [...new Set(git(root, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"])
    .split("\0").filter(Boolean))].sort();
  const paths = new Set();
  for (const file of files) {
    validateRelative(file);
    const parts = file.split("/");
    for (let end = 1; end <= parts.length; end++) paths.add(parts.slice(0, end).join("/"));
  }
  if (!paths.size) return [];
  // Check ancestors too: a directory export-ignore excludes its entire archive tree.
  const tokens = git(root, ["-c", "core.attributesFile=/dev/null", "check-attr", "-z", "--stdin", "export-ignore"],
    `${[...paths].join("\0")}\0`).split("\0");
  const excluded = new Set();
  for (let i = 0; i + 2 < tokens.length; i += 3) if (tokens[i + 2] === "set") excluded.add(tokens[i]);
  return files.filter((file) => ![...excluded].some((prefix) => file === prefix || file.startsWith(`${prefix}/`)));
}

const internalRoots = [
  ".git", ".agents", ".claude", ".codex", "artifacts", "report", "reports",
  "competitor-profiles", "docs/brand", "docs/research", "docs/design-references", "docs/agent-harness",
];
const internalFiles = new Set([
  "AGENTS.md", "CLAUDE.md", "CODEX.md", "PLANS.md", "DESIGN.md",
  "docs/launch/LAUNCH_STRATEGY.md", "docs/launch/MESSAGING.md", "scripts/build-naming-ledger.mjs", "packages/app/scripts/capture-public-screenshots.py",
]);

export function sourceExclusion(file) {
  if (internalFiles.has(file) || internalRoots.some((root) => file === root || file.startsWith(`${root}/`))) return "source.internal";
  const parts = file.split("/");
  if (parts.some((part) => [".git", ".debrief", ".ssh", ".aws", "node_modules", "dist", "runtime-dist", "target", "logs", "test-results", "playwright-report"].includes(part))) return "source.local-state";
  const name = parts.at(-1);
  if ((/^\.env(?:\.|$)/i.test(name) && name !== ".env.example") || /^(?:config\.json|credentials(?:\..*)?|secrets?(?:\..*)?|\.npmrc|\.netrc|\.DS_Store)$/i.test(name)) return "source.configuration";
  if (/\.(?:p12|pfx|pem|key|cer|crt|mobileprovision|provisionprofile|db(?:-.+)?|sqlite(?:3)?(?:-.+)?|wal|shm|log|tsbuildinfo|dmg|pkg|zip|tar|gz)$/i.test(name) || parts.some((part) => /\.app$/i.test(part))) return "source.credential-data-or-build";
  return null;
}

export function sourceFile(root, file, { allowDeleted = false, maxBytes = 32 * 1024 * 1024 } = {}) {
  validateRelative(file);
  let current = root;
  const parts = file.split("/");
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]);
    let stat;
    try { stat = fs.lstatSync(current); } catch (error) {
      if (allowDeleted && error.code === "ENOENT") return null;
      throw new Error(finding("file.unreadable", file));
    }
    if (stat.isSymbolicLink()) throw new Error(finding("file.symlink", file));
    if (i < parts.length - 1 && !stat.isDirectory()) throw new Error(finding("file.non-directory", file));
    if (i === parts.length - 1) {
      if (!stat.isFile()) throw new Error(finding("file.non-regular", file));
      if (stat.size > maxBytes) throw new Error(finding("file.too-large", file));
    }
  }
  try {
    const fd = fs.openSync(current, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try { return { bytes: fs.readFileSync(fd), mode: fs.fstatSync(fd).mode & 0o111 ? 0o755 : 0o644 }; }
    finally { fs.closeSync(fd); }
  } catch { throw new Error(finding("file.unreadable", file)); }
}

const escapeRegExp = (value) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function loadIdentifierRules(denylistFile = process.env.DEBRIEF_RELEASE_DENYLIST_FILE) {
  const rules = [];
  const literalRule = (name, term) => ({
    name,
    pattern: new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(term)}(?![A-Za-z0-9])`, "i"),
  });
  try {
    const username = os.userInfo().username;
    // Generic service/test accounts do not identify a person. Absolute home
    // paths still receive the generic home-path check below.
    if (!new Set(["root", "admin", "runner", "demo", "example", "user", "nobody", "node", "build", "builder", "test"]).has(username)) {
      rules.push(literalRule("personal.current-host", username));
    }
    const home = os.homedir();
    if (home.length > 1) rules.push(literalRule("personal.current-home", home));
  } catch { throw new Error(finding("host.identity-unavailable")); }
  if (!denylistFile) return rules;
  try {
    const fd = fs.openSync(denylistFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    let bytes;
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > 64 * 1024) throw new Error();
      bytes = fs.readFileSync(fd);
    } finally { fs.closeSync(fd); }
    const privateList = JSON.parse(bytes.toString("utf8"));
    if (!privateList || typeof privateList !== "object" || Array.isArray(privateList) ||
      Object.keys(privateList).some((key) => !["identifiers", "patterns"].includes(key))) throw new Error();
    for (const key of ["identifiers", "patterns"]) {
      const values = privateList[key] ?? [];
      if (!Array.isArray(values) || values.length > 256 || values.some((value) => typeof value !== "string" || value.length < 2 || value.length > 512 || value.trim() !== value)) throw new Error();
      for (const value of values) rules.push(key === "identifiers"
        ? literalRule("personal.configured-identifier", value)
        : { name: "personal.configured-pattern", pattern: new RegExp(value, "i") });
    }
  } catch {
    // JSON/regex/OS errors can quote private input or its filesystem location.
    throw new Error(finding("denylist.invalid"));
  }
  return rules;
}

const sensitivePatterns = [
  { name: "personal.home-path", pattern: /\/(?:Users|home)\/(?!demo(?:\/|\b)|runner(?:\/|\b)|example(?:\/|\b))[A-Za-z0-9._-]+/i },
  { name: "personal.windows-home", pattern: /[A-Za-z]:[\\/]+Users[\\/]+(?!demo(?:[\\/]|\b)|runner(?:[\\/]|\b)|example(?:[\\/]|\b))[A-Za-z0-9._-]+/i },
  { name: "credential.private-key", pattern: /-----BEGIN (?:RSA |EC |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/ },
  { name: "credential.github", pattern: /(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{30,}/ },
  { name: "credential.openai", pattern: /\bsk-[A-Za-z0-9_-]{20,}/ },
  { name: "credential.slack", pattern: /\bxox[baprs]-[A-Za-z0-9-]{20,}/ },
  { name: "credential.aws", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: "credential.google", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: "credential.jwt", pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
];

const placeholder = (value) => /^(?:YOUR[_-][A-Z0-9_-]+|<[A-Za-z0-9_-]+>|(?:test|demo|example|fixture|fake|dummy|mock|not-a-real)[A-Za-z0-9_-]*|\$\{[^}]+\}|\$\([^\n)]+\)|secret-access-token|must-not-leak|restored-key|redacted|change-?me)$/i.test(value);
const fictionalDomain = (domain) => /^(?:example\.(?:com|org|net)|(?:[^.]+\.)*(?:example|invalid|test)|users\.noreply\.github\.com)$/i.test(domain);
const lineNumberAt = (content, offset) => content.slice(0, offset).split("\n").length;

export function scanBytes(file, bytes, identifierRules = loadIdentifierRules()) {
  // Scan every file type, including binary strings and image metadata. UTF-16LE
  // is also inspected so NUL-interleaved strings cannot bypass the text rules.
  const errors = new Set();
  for (const content of [bytes.toString("utf8"), ...(bytes.includes(0) ? [bytes.toString("utf16le")] : [])]) {
    for (const { name, pattern } of identifierRules) {
      const match = pattern.exec(content);
      if (match) errors.add(finding(name, file, lineNumberAt(content, match.index)));
    }
    for (const { name, pattern } of sensitivePatterns) {
      const match = pattern.exec(content);
      if (match) errors.add(finding(name, file, lineNumberAt(content, match.index)));
    }
    const assignments = /(?:gatewayKey|apiKey|api_key|accessToken|access_token|password|client_secret|secret)["']?\s*[:=]\s*["']([^"'\n]{5,})["']/gi;
    for (const match of content.matchAll(assignments)) {
      if (!placeholder(match[1])) errors.add(finding("credential.literal", file, lineNumberAt(content, match.index)));
    }
    for (const match of content.matchAll(/https?:\/\/[^\s/:'"<>]+:[^\s/@'"<>]+@([^\s/:'"<>]+)/gi)) {
      if (!fictionalDomain(match[1])) errors.add(finding("credential.url-userinfo", file, lineNumberAt(content, match.index)));
    }
    for (const match of content.matchAll(/\b[A-Z0-9._%+-]+@([A-Z0-9.-]+\.[A-Z]{2,})\b/gi)) {
      const retinaAssetPath = content[match.index - 1] === "/" && /^2x\.(?:png|jpe?g|webp|gif|tiff)$/i.test(match[1]);
      if (!fictionalDomain(match[1]) && !retinaAssetPath) errors.add(finding("personal.email", file, lineNumberAt(content, match.index)));
    }
  }
  return [...errors];
}

export function scanTree(root) {
  const identifierRules = loadIdentifierRules();
  const errors = [];
  let files = 0;
  const walk = (relative = "") => {
    for (const entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
      const file = relative ? `${relative}/${entry.name}` : entry.name;
      validateRelative(file);
      if (entry.isSymbolicLink()) errors.push(finding("file.symlink", file));
      else if (entry.isDirectory()) walk(file);
      else {
        try {
          const source = sourceFile(root, file, { maxBytes: 512 * 1024 * 1024 });
          errors.push(...scanBytes(file, source.bytes, identifierRules));
          files++;
        } catch (error) { errors.push(error.message); }
      }
    }
  };
  walk();
  return { errors, files };
}

function checkPublicRelease(root) {
  const identifierRules = loadIdentifierRules();
  const publicFiles = intendedPublicFiles(root);
  const publicFileSet = new Set(publicFiles);
  const errors = [];
const requiredFiles = [
  "README.md",
  "README.zh-TW.md",
  "README.zh-CN.md",
  "LICENSE",
  "NOTICE",
  "TRADEMARKS.md",
  "CONTRIBUTING.md",
  "CODE_OF_CONDUCT.md",
  "SECURITY.md",
  "CHANGELOG.md",
  ".github/PULL_REQUEST_TEMPLATE.md",
  ".github/CODEOWNERS",
  ".github/dependabot.yml",
  ".github/ISSUE_TEMPLATE/config.yml",
  ".github/ISSUE_TEMPLATE/bug.yml",
  ".github/ISSUE_TEMPLATE/feature.yml",
  ".github/ISSUE_TEMPLATE/adapter.yml",
  ".github/workflows/ci.yml",
  ".github/workflows/release.yml",
  "docs/ANNOUNCEMENT.md",
  "docs/RELEASE_NOTES_v0.1.0-alpha.md",
  "docs/APPLE_SIGNING_HANDOFF.md",
  "docs/PUBLIC_EXPORT.md",
  "scripts/check-public-release.mjs",
  "scripts/export-clean-candidate.mjs",
  "scripts/CLEAN_SOURCE.md",
];

  for (const file of requiredFiles) {
    if (!publicFileSet.has(file) || !fs.existsSync(path.join(root, file))) errors.push(finding("public.required-file", file));
  }
  for (const file of publicFiles) {
    const exclusion = sourceExclusion(file);
    if (exclusion) errors.push(finding(exclusion, file));
    else {
      try {
        const source = sourceFile(root, file, { allowDeleted: true });
        if (source) errors.push(...scanBytes(file, source.bytes, identifierRules));
      } catch (error) { errors.push(error.message); }
    }
  }
  const repoRoot = root;
const expectedNavigation =
  "[English](./README.md) | [繁體中文](./README.zh-TW.md) | [简体中文](./README.zh-CN.md)";
const readmeFiles = ["README.md", "README.zh-TW.md", "README.zh-CN.md"];
const readmes = readmeFiles.map((file) => ({
  file,
  content: fs.existsSync(path.join(repoRoot, file)) ? sourceFile(repoRoot, file).bytes.toString("utf8") : "",
}));

for (const { file, content } of readmes) {
  if (content.split(/\r?\n/, 1)[0] !== expectedNavigation) {
    errors.push(`${file} must start with the exact three-language navigation`);
  }
}

const parityMarkers = readmes.map(({ file, content }) => {
  const match = content.match(
    /<!--\s*README_PARITY_VERSION:\s*([^\s]+)\s*-->/,
  );
  if (!match) errors.push(`${file} is missing README_PARITY_VERSION`);
  return match?.[1] ?? null;
});
if (new Set(parityMarkers).size !== 1) {
  errors.push("README parity markers do not match");
}

const fencedBlocks = ({ content }) =>
  [...content.matchAll(/```[^\n]*\n[\s\S]*?```/g)].map((match) => match[0]);
const referenceBlocks = JSON.stringify(fencedBlocks(readmes[0]));
for (const readme of readmes.slice(1)) {
  if (JSON.stringify(fencedBlocks(readme)) !== referenceBlocks) {
    errors.push(`${readme.file} fenced commands/configuration are not in parity`);
  }
}

const requiredRepositoryLinks = [
  "https://github.com/tentenco/RunDebrief",
  "https://github.com/tentenco/RunDebrief/issues",
  "https://github.com/tentenco/RunDebrief/security",
  "https://github.com/tentenco/RunDebrief/releases",
];
for (const { file, content } of readmes) {
  for (const link of requiredRepositoryLinks) {
    if (!content.includes(link)) {
      errors.push(`${file} is missing required repository link: ${link}`);
    }
  }
}

  return { errors, files: publicFiles.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    let result;
    if (args.length === 2 && args[0] === "--scan-tree") result = scanTree(path.resolve(args[1]));
    else if (!args.length) result = checkPublicRelease(repositoryRoot());
    else throw new Error(finding("arguments.invalid"));
    if (result.errors.length) {
      console.error("Public release check failed:");
      for (const error of [...new Set(result.errors)].sort()) console.error(error);
      process.exitCode = 1;
    } else console.log(`Public release check passed: ${result.files} files; ${args.length ? "binary-inclusive pattern scan" : "source hygiene and README parity verified"}.`);
  } catch (error) {
    // Do not print native error stacks or external-tool diagnostics.
    console.error(/^[a-z][a-z.-]+ [^\n]+:\d+$/.test(error.message) ? error.message : finding("check.failed"));
    process.exitCode = 1;
  }
}

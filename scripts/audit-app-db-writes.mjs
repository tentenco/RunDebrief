import { readFileSync, readdirSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";

const workspace = resolve(import.meta.dirname, "..");
const appSource = resolve(workspace, "packages/app/src");
const nativeSource = resolve(workspace, "packages/app/src-tauri/src");
const allowedUpdates = new Set([
  "UPDATE projects SET hidden = ? WHERE id = ?",
  "UPDATE projects SET name = ?, client = ? WHERE id = ?",
  "UPDATE projects SET pinned = ? WHERE id = ?",
  "UPDATE summaries SET acknowledged = ? WHERE id = ?",
]);
const mutationPattern =
  /\b(?:INSERT\s+INTO|DELETE\s+FROM|CREATE\s+(?:TABLE|INDEX|TRIGGER)|ALTER\s+TABLE|DROP\s+(?:TABLE|INDEX|TRIGGER)|REPLACE\s+INTO|UPDATE\s+[A-Za-z_][A-Za-z0-9_]*\s+SET\s+[^"'`\n]+)/giu;
const failures = [];
const scannedFiles = [];
const observedUpdates = new Set();

for (const path of walk(nativeSource, new Set([".rs"]))) {
  scanMutations(path, rustProductionSource(readFileSync(path, "utf8")));
}

for (const path of walk(appSource, new Set([".ts", ".tsx"]))) {
  if (!/[.]tsx?$/u.test(path) || /[.]test[.]tsx?$/u.test(path) || path.includes("/test/")) {
    continue;
  }
  const source = readFileSync(path, "utf8");
  scannedFiles.push(relative(workspace, path));
  if (/\.(?:execute|executeBatch)\s*\(/u.test(source)) {
    failures.push(`${relative(workspace, path)} exposes frontend SQL execution`);
  }
  scanMutations(path, source);
}

for (const expected of allowedUpdates) {
  if (!observedUpdates.has(expected)) {
    failures.push(`approved statement missing from production source: ${expected}`);
  }
}

const receipt = {
  schemaVersion: 1,
  command: "node scripts/audit-app-db-writes.mjs",
  scannedFiles: [...new Set(scannedFiles)].sort(),
  allowedUpdates: [...allowedUpdates].sort(),
  observedUpdates: [...observedUpdates].sort(),
  forbiddenMutationCount: failures.length,
  failures,
  pass: failures.length === 0,
};

process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
if (!receipt.pass) process.exitCode = 1;

function scanMutations(path, source) {
  scannedFiles.push(relative(workspace, path));
  for (const match of source.matchAll(mutationPattern)) {
    const statement = normalize(match[0]);
    if (statement.startsWith("UPDATE ")) {
      const approved = [...allowedUpdates].find(
        (candidate) => statement === candidate,
      );
      if (approved) {
        observedUpdates.add(approved);
        continue;
      }
    }
    failures.push(`${relative(workspace, path)} contains forbidden mutation: ${statement}`);
  }
}

function walk(directory, extensions) {
  const result = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) result.push(...walk(path, extensions));
    else if (extensions.has(extname(path))) result.push(path);
  }
  return result;
}

function rustProductionSource(source) {
  const testModule = /^[ \t]*#\s*\[\s*cfg\s*\(\s*test\s*\)\s*\][ \t]*\r?\n[ \t]*mod\s+[A-Za-z_][A-Za-z0-9_]*\s*\{/mu.exec(
    source,
  );

  return testModule ? source.slice(0, testModule.index) : source;
}

function normalize(value) {
  return value.replace(/\s+/gu, " ").trim();
}

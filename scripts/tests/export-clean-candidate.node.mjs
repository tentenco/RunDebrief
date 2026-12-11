import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const exporter = fileURLToPath(new URL("../export-clean-candidate.mjs", import.meta.url));
const checker = fileURLToPath(new URL("../check-public-release.mjs", import.meta.url));

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clean-candidate-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "--quiet", root]);
  function write(file, content) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  }
  write(".gitattributes", "/internal export-ignore\n/reports/** export-ignore\n");
  write("package.json", '{"name":"fixture"}\n');
  execFileSync("git", ["add", "."], { cwd: root });
  return { root, write, output: path.join(root, "reports", "clean-source") };
}

function run(root, output, extraEnv = {}) {
  return spawnSync(process.execPath, [exporter, "--output", output], {
    cwd: root, encoding: "utf8", env: { ...process.env, DEBRIEF_RELEASE_DENYLIST_FILE: "", ...extraEnv },
  });
}

function mustReject(result, output, rule, hiddenValue) {
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, new RegExp(rule));
  if (hiddenValue) assert.ok(!`${result.stdout}${result.stderr}`.includes(hiddenValue));
  assert.equal(fs.existsSync(output), false, "failed scan must not create a candidate");
}

test("exports dirty and untracked source without internal files or Git history; hashes match", (t) => {
  const { root, write, output } = fixture(t);
  write("package.json", '{"name":"modified-working-tree"}\n');
  write("src/new.ts", "export const current = true;\n");
  write("assets/icon_128x128@2x.png", Buffer.from([0, 1, 2]));
  write("internal/nested/secret.txt", "private note");
  write("CODEX.md", "internal context");
  write(".codex/config.toml", "private context");
  write(".env", "opaque credential");
  write("config.json", "private runtime settings");
  write("data/private.db", "private database");
  write("logs/private.log", "private log");
  write("reports/local.txt", "private report");
  write("node_modules/private/index.js", "private dependency cache");
  const result = run(root, output);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(path.join(output, "package.json"), "utf8"), '{"name":"modified-working-tree"}\n');
  assert.equal(fs.existsSync(path.join(output, "src/new.ts")), true);
  for (const file of [".git", "internal", "CODEX.md", ".codex", ".env", "config.json", "data", "logs", "reports", "node_modules"]) {
    assert.equal(fs.existsSync(path.join(output, file)), false, file);
  }
  const manifestText = fs.readFileSync(path.join(output, "CLEAN_SOURCE_MANIFEST.json"), "utf8");
  const manifest = JSON.parse(manifestText);
  assert.equal(manifest.commitIdentity, null);
  assert.equal(manifest.macAppStoreReady, false);
  assert.equal(manifest.source, "current-worktree-including-untracked-files");
  assert.ok(!manifestText.includes(root));
  const readBack = spawnSync(process.execPath, [checker, "--scan-tree", output], { cwd: root, encoding: "utf8", env: { ...process.env, DEBRIEF_RELEASE_DENYLIST_FILE: "" } });
  assert.equal(readBack.status, 0, readBack.stderr);
  for (const file of manifest.files) {
    assert.ok(!path.isAbsolute(file.path));
    assert.equal(file.sha256, createHash("sha256").update(fs.readFileSync(path.join(output, file.path))).digest("hex"));
  }
});

test("rejects a credential in an unfamiliar binary extension without echoing the value", (t) => {
  const { root, write, output } = fixture(t);
  const credential = ["sk", "a".repeat(35)].join("-");
  write("assets/image.dat", Buffer.concat([Buffer.from([0, 255, 0]), Buffer.from(`\n${credential}\n`)]));
  mustReject(run(root, output), output, "credential.openai", credential);
});

test("rejects non-placeholder credential assignments and private email addresses", (t) => {
  const { root, write, output } = fixture(t);
  const credential = "opaque-long-credential-783645";
  const email = ["person", "private-mail.net"].join("@");
  write("src/settings.ts", `export const gatewayKey = "${credential}";\n// ${email}\n`);
  const result = run(root, output);
  mustReject(result, output, "credential.literal", credential);
  assert.match(result.stderr, /personal.email/);
  assert.ok(!result.stderr.includes(email));
});

test("rejects personal paths while allowing documented fictional fixtures", (t) => {
  const { root, write, output } = fixture(t);
  const privatePath = ["", "Users", "private-owner", "secret-project"].join("/");
  write("src/path.ts", `export const cwd = "${privatePath}";\n`);
  mustReject(run(root, output), output, "personal.home-path", privatePath);
  write("src/path.ts", 'export const cwd = "/Users/demo/project";\n// person@example.com\nconst apiKey = "YOUR_API_KEY";\n');
  assert.equal(run(root, output).status, 0);
});

test("rejects a symlink file without reading or exposing its target", (t) => {
  const { root, output } = fixture(t);
  const target = path.join(path.dirname(root), "outside-secret-target");
  fs.symlinkSync(target, path.join(root, "external.txt"));
  const result = run(root, output);
  mustReject(result, output, "file.symlink", target);
});

test("rejects a tracked directory replaced with an escaping symlink", (t) => {
  const { root, write, output } = fixture(t);
  write("src/file.ts", "safe\n");
  execFileSync("git", ["add", "src/file.ts"], { cwd: root });
  fs.rmSync(path.join(root, "src"), { recursive: true });
  fs.symlinkSync(os.tmpdir(), path.join(root, "src"));
  mustReject(run(root, output), output, "file.symlink");
});

test("omits tracked files deleted from the current working tree", (t) => {
  const { root, write, output } = fixture(t);
  write("deleted.ts", "gone\n");
  execFileSync("git", ["add", "deleted.ts"], { cwd: root });
  fs.unlinkSync(path.join(root, "deleted.ts"));
  const result = run(root, output);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(path.join(output, "deleted.ts")), false);
});

test("never overwrites or populates an existing destination", (t) => {
  const { root, write, output } = fixture(t);
  write("reports/clean-source/owner.txt", "preserve");
  const result = run(root, output);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /output.exists/);
  assert.deepEqual(fs.readdirSync(output), ["owner.txt"]);
  assert.equal(fs.readFileSync(path.join(output, "owner.txt"), "utf8"), "preserve");
});

test("binary audit reads binary bytes and reports only relative findings", (t) => {
  const { root, write } = fixture(t);
  const privatePath = ["", "Users", "upstream-builder", "build"].join("/");
  write("bundle/binary", Buffer.concat([Buffer.from([0, 255]), Buffer.from(privatePath)]));
  const result = spawnSync(process.execPath, [checker, "--scan-tree", "bundle"], { cwd: root, encoding: "utf8", env: { ...process.env, DEBRIEF_RELEASE_DENYLIST_FILE: "" } });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /personal.home-path binary:1/);
  assert.ok(!`${result.stdout}${result.stderr}`.includes(privatePath));
  assert.ok(!`${result.stdout}${result.stderr}`.includes(root));
});


test("private denylist detects configured names without embedding them in public code or export", (t) => {
  const { root, write, output } = fixture(t);
  const privateName = `PrivateClient.${Date.now()}+${Math.random().toString(36).slice(2)}`;
  const listFile = path.join(root, "internal", "private-identifiers.json");
  write("internal/private-identifiers.json", JSON.stringify({ identifiers: [privateName] }));
  const checkerSource = fs.readFileSync(checker, "utf8");
  assert.equal(/const assembledTerms/.test(checkerSource), false);
  assert.ok(!checkerSource.includes(privateName));
  write("scripts/check-public-release.mjs", checkerSource);
  write("src/notes.txt", `A confidential client is ${privateName}.\n`);
  const env = { DEBRIEF_RELEASE_DENYLIST_FILE: listFile };
  mustReject(run(root, output, env), output, "personal.configured-identifier", privateName);
  write("src/notes.txt", "Only public notes.\n");
  const result = run(root, output, env);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(path.join(output, "internal")), false);
  assert.ok(!fs.readFileSync(path.join(output, "scripts/check-public-release.mjs"), "utf8").includes(privateName));
  const readBack = spawnSync(process.execPath, [checker, "--scan-tree", output], { cwd: root, encoding: "utf8", env: { ...process.env, ...env } });
  assert.equal(readBack.status, 0, readBack.stderr);
});

test("configured private regex catches contextual identifiers and invalid denylist fails closed", (t) => {
  const { root, write, output } = fixture(t);
  const listFile = path.join(root, "internal", "private-identifiers.json");
  write("internal/private-identifiers.json", JSON.stringify({ patterns: ["tenant\\s*[:=]\\s*private-fixture"] }));
  write("src/settings.txt", "tenant = private-fixture\n");
  const env = { DEBRIEF_RELEASE_DENYLIST_FILE: listFile };
  mustReject(run(root, output, env), output, "personal.configured-pattern");
  write("internal/private-identifiers.json", "invalid private content");
  mustReject(run(root, output, env), output, "denylist.invalid", "invalid private content");
});


test("current host identity is detected dynamically without being embedded in scanner source", (t) => {
  const { root, write, output } = fixture(t);
  const home = os.homedir();
  const checkerSource = fs.readFileSync(checker, "utf8");
  assert.equal(checkerSource.includes(home), false);
  write("src/host.txt", `Private location: ${home}/project\n`);
  mustReject(run(root, output), output, "personal.current-home", home);
});

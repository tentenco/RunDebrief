import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import {
  finding, intendedPublicFiles, loadIdentifierRules, repositoryRoot, scanBytes, sourceExclusion, sourceFile,
} from "./check-public-release.mjs";

const manifestName = "CLEAN_SOURCE_MANIFEST.json";
let createdOutput = false;
let output;
try {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== "--output") throw new Error(finding("arguments.expected-output"));
  const root = repositoryRoot();
  const identifierRules = loadIdentifierRules();
  output = path.resolve(args[1]);
  if (output === root) throw new Error(finding("output.invalid"));
  // Refuse existing destinations, including dangling symlinks. Parent symlinks
  // are rejected so a reports directory cannot redirect writes into user data.
  let ancestor = output;
  while (ancestor !== path.dirname(ancestor)) {
    try {
      const stat = fs.lstatSync(ancestor);
      if (ancestor === output) throw new Error(finding("output.exists"));
      if (stat.isSymbolicLink()) throw new Error(finding("output.symlink"));
      if (!stat.isDirectory()) throw new Error(finding("output.non-directory"));
    } catch (error) { if (error.code !== "ENOENT") throw error; }
    ancestor = path.dirname(ancestor);
  }

  const entries = [];
  const errors = [];
  let totalBytes = 0;
  for (const file of intendedPublicFiles(root)) {
    if (sourceExclusion(file)) continue;
    if (file === manifestName) { errors.push(finding("source.reserved-manifest", file)); continue; }
    try {
      const source = sourceFile(root, file, { allowDeleted: true });
      if (!source) continue;
      errors.push(...scanBytes(file, source.bytes, identifierRules));
      totalBytes += source.bytes.length;
      if (totalBytes > 256 * 1024 * 1024) throw new Error(finding("source.too-large"));
      entries.push({ path: file, ...source, sha256: createHash("sha256").update(source.bytes).digest("hex") });
    } catch (error) { errors.push(error.message); }
  }
  if (!entries.length) errors.push(finding("source.empty"));
  if (errors.length) {
    for (const error of [...new Set(errors)].sort()) console.error(error);
    throw new Error(finding("export.scan-rejected"));
  }

  // The manifest is deliberately not a Git identity: files were read from the
  // live working tree, including untracked source and uncommitted modifications.
  const manifest = {
    schemaVersion: 1,
    candidateStatus: "uncommitted-worktree-candidate",
    source: "current-worktree-including-untracked-files",
    commitIdentity: null,
    macAppStoreReady: false,
    distributionReadiness: "not-assessed; source-only candidate",
    scan: "credential and personal identifier patterns; binary content included",
    files: entries.map(({ path: file, sha256, mode, bytes }) => ({ path: file, sha256, bytes: bytes.length, mode })),
  };
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  const manifestErrors = scanBytes(manifestName, manifestBytes, identifierRules);
  if (manifestErrors.length) {
    for (const error of manifestErrors) console.error(error);
    throw new Error(finding("export.manifest-rejected"));
  }
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.mkdirSync(output); // Exclusive creation; never merge with existing content.
  createdOutput = true;
  for (const entry of entries) {
    const target = path.join(output, entry.path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, entry.bytes, { flag: "wx", mode: entry.mode });
  }
  fs.writeFileSync(path.join(output, manifestName), manifestBytes, { flag: "wx", mode: 0o644 });
  console.log(`Clean source candidate created: ${entries.length} files, ${totalBytes} bytes; no Git history or commit identity; not Mac App Store ready.`);
} catch (error) {
  if (createdOutput) fs.rmSync(output, { recursive: true, force: true });
  console.error(/^[a-z][a-z.-]+ [^\n]+:\d+$/.test(error.message) ? error.message : finding("export.failed"));
  process.exitCode = 1;
}

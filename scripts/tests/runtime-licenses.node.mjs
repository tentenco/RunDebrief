import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { copyBundledLicenses } from "../../packages/daemon/scripts/runtime-licenses.mjs";

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "runtime-license-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const packageRoot = path.join(root, "node_modules", "@fixture", "dependency");
  await fs.mkdir(packageRoot, { recursive: true });
  await fs.writeFile(path.join(packageRoot, "package.json"), JSON.stringify({ name: "@fixture/dependency", version: "1.2.3", license: "MIT" }));
  await fs.writeFile(path.join(packageRoot, "index.js"), "export const value = 1;\n");
  const inputs = { "node_modules/@fixture/dependency/index.js": {}, "packages/daemon/src/cli.ts": {} };
  return { root, packageRoot, metafile: { inputs }, output: path.join(root, "output") };
}

test("copies exact bundled dependency license and notice, deduplicating modules", async (t) => {
  const { root, packageRoot, metafile, output } = await fixture(t);
  await fs.writeFile(path.join(packageRoot, "LICENSE"), "Synthetic license\n");
  await fs.writeFile(path.join(packageRoot, "NOTICE.txt"), "Synthetic attribution\n");
  metafile.inputs["node_modules/@fixture/dependency/another.js"] = {};
  const entries = await copyBundledLicenses(metafile, root, output);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].name, "@fixture/dependency");
  assert.equal(entries[0].version, "1.2.3");
  assert.equal(entries[0].files.length, 2);
  assert.equal(await fs.readFile(path.join(output, entries[0].files[0]), "utf8"), "Synthetic license\n");
  assert.ok(!JSON.stringify(entries).includes(root));
  assert.ok(entries[0].files.every((file) => !path.isAbsolute(file)));
});

test("fails a bundled dependency with no license even if package.json declares SPDX", async (t) => {
  const { root, metafile, output } = await fixture(t);
  await assert.rejects(copyBundledLicenses(metafile, root, output), /Bundled dependency license missing: @fixture\/dependency/);
});

test("does not accept NOTICE alone as the dependency license", async (t) => {
  const { root, packageRoot, metafile, output } = await fixture(t);
  await fs.writeFile(path.join(packageRoot, "NOTICE"), "Attribution only\n");
  await assert.rejects(copyBundledLicenses(metafile, root, output), /Bundled dependency license missing/);
});

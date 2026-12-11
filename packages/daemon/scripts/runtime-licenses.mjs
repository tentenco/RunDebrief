import fs from "node:fs/promises";
import path from "node:path";

// Metafile inputs enumerate the actual dependency code bundled into cli.mjs,
// including transitive packages that are no longer visible as external modules.
export async function copyBundledLicenses(metafile, repoRoot, outputDirectory) {
  const packages = new Map();
  for (const input of Object.keys(metafile.inputs)) {
    const absoluteInput = path.resolve(repoRoot, input);
    if (!absoluteInput.split(path.sep).includes("node_modules")) continue;
    let directory = path.dirname(absoluteInput);
    let found = false;
    while (directory !== path.dirname(directory)) {
      try {
        const metadata = JSON.parse(await fs.readFile(path.join(directory, "package.json"), "utf8"));
        if (metadata.name && metadata.version) {
          if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(metadata.name) || !/^[a-z0-9.+_-]+$/i.test(metadata.version)) {
            throw new Error("Bundled dependency metadata is invalid");
          }
          packages.set(directory, metadata);
          found = true;
          break;
        }
      } catch (error) { if (error.code !== "ENOENT") throw error; }
      directory = path.dirname(directory);
    }
    if (!found) throw new Error("Bundled dependency package metadata is missing");
  }

  const entries = [];
  for (const [packageRoot, metadata] of packages) {
    const notices = (await fs.readdir(packageRoot, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && /^(?:licen[sc]e|copying|notice)(?:[._-]|$)/i.test(entry.name))
      .map((entry) => entry.name).sort();
    if (!notices.some((name) => /^(?:licen[sc]e|copying)(?:[._-]|$)/i.test(name))) {
      throw new Error(`Bundled dependency license missing: ${metadata.name}`);
    }
    const relativeRoot = `licenses/bundled/${metadata.name.replace("/", "__")}@${metadata.version}`;
    const files = [];
    await fs.mkdir(path.join(outputDirectory, relativeRoot), { recursive: true });
    for (const notice of notices) {
      const relativePath = `${relativeRoot}/${notice}`;
      await fs.copyFile(path.join(packageRoot, notice), path.join(outputDirectory, relativePath));
      files.push(relativePath);
    }
    entries.push({ name: metadata.name, version: metadata.version, license: metadata.license ?? null, files });
  }
  entries.sort((left, right) => left.name.localeCompare(right.name) || left.version.localeCompare(right.version));
  await fs.mkdir(path.join(outputDirectory, "licenses"), { recursive: true });
  await fs.writeFile(path.join(outputDirectory, "licenses", "bundled-dependencies.json"), `${JSON.stringify(entries, null, 2)}\n`);
  return entries;
}

import { describe, expect, it } from "vitest";
import { MAX_TOOL_INPUT_BYTES, patchFilePaths, staticExecPatches } from "../adapters/codex-tool-input.js";

const patch = (file: string) => `*** Begin Patch\n*** Update File: ${file}\n@@\n-old\n+new\n*** End Patch`;
const call = (file: string) => `tools.apply_patch(${JSON.stringify(patch(file))})`;

describe("Codex static exec patch literals", () => {
  it("reads multiple exact calls with trivia and ordinary escapes", () => {
    const source = `text(await ${call("src/one.ts")});\nawait tools /* safe */ . apply_patch /* safe */ (${JSON.stringify(patch("src/two.ts"))} /* safe */);`;
    expect(staticExecPatches(source)).toEqual([patch("src/one.ts"), patch("src/two.ts")]);
  });

  it("reads single-quoted literals and static multiline templates", () => {
    const first = patch("src/it's.ts");
    const quoted = `'${first.replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/\n/g, "\\n")}'`;
    expect(staticExecPatches(`await tools.apply_patch(${quoted}); await tools.apply_patch(\`${patch("src/template.ts")}\`);`)).toEqual([first, patch("src/template.ts")]);
  });

  it("decodes Unicode, hexadecimal, escaped delimiters, and line continuation without eval", () => {
    const source = String.raw`tools.apply_patch("*** Begin Patch\n*** Update File: src/\u4f60\u597d\u{1F4C4}\x2ets\n@@\n-old\n+new\n*** End Patch")`;
    expect(staticExecPatches(source)).toEqual([patch("src/你好📄.ts")]);
    const continuation = `tools.apply_patch("*** Begin Patch\\n*** Update File: src/\\\ncontinued.ts\\n@@\\n-old\\n+new\\n*** End Patch")`;
    expect(staticExecPatches(continuation)).toEqual([patch("src/continued.ts")]);
    expect(staticExecPatches(`tools.apply_patch(\`${patch("src/${literal}.ts").replace("${", "\\${")}\`)`)).toEqual([patch("src/${literal}.ts")]);
  });

  it("skips tool lookalikes in comments and unrelated quoted examples", () => {
    const fake = call("fake.ts");
    const source = `// ${fake}\n/* ${fake} */\nconst a = ${JSON.stringify(fake)}; const b = '${fake}'; const c = \`${fake}\`; ${call("real.ts")};`;
    expect(staticExecPatches(source)).toEqual([patch("real.ts")]);
  });

  it.each([
    (literal: string) => `tools.apply_patch(${literal} + suffix)`,
    (literal: string) => `const patch = ${literal}; tools.apply_patch(patch)`,
    (literal: string) => `tools.apply_patch(makePatch(${literal}))`,
    (literal: string) => `tools.apply_patch(${literal}, options)`,
    (literal: string) => `tools.apply_patch(${literal}`, // missing closing call
    (literal: string) => `other.tools.apply_patch(${literal})`,
    (literal: string) => `othertools.apply_patch(${literal})`,
    (literal: string) => `資料tools.apply_patch(${literal})`,
    (literal: string) => `tools.apply_patchExtra(${literal})`,
    (literal: string) => `tools["apply_patch"](${literal})`,
    (literal: string) => `tools.apply_patch(tag${literal})`,
  ])("rejects unsupported or dynamic call shape %#", (source) => {
    expect(staticExecPatches(source(JSON.stringify(patch("fake.ts"))))).toEqual([]);
  });

  it("stops conservatively on dynamic templates, including nested quoted call examples", () => {
    const source = 'const example = `value ${`nested` + "' + call("fake.ts").replace(/"/g, '\\"') + '"}`; ' + call("later.ts");
    expect(staticExecPatches(source)).toEqual([]);
    expect(staticExecPatches('tools.apply_patch(`*** Begin Patch\n*** Update File: ${path}\n*** End Patch`)')).toEqual([]);
  });

  it("stops at unsupported regex/division rather than finding calls inside them", () => {
    expect(staticExecPatches(`const example = /${call("fake.ts")}/; ${call("later.ts")}`)).toEqual([]);
    expect(staticExecPatches(`const ratio = 1 / 2; ${call("later.ts")}`)).toEqual([]);
    expect(staticExecPatches(`${call("earlier.ts")}; const example = /${call("fake.ts")}/;`)).toEqual([patch("earlier.ts")]);
  });

  it.each([String.raw`"bad\u{}"`, String.raw`"bad\u{110000}"`, String.raw`"bad\xZZ"`, String.raw`"bad\12"`, '"unclosed', '"literal\nnewline"'])("rejects malformed literal %s", (literal) => {
    expect(staticExecPatches(`tools.apply_patch(${literal}); ${call("later.ts")}`)).toEqual([]);
  });

  it("bounds UTF-8 input size and the number of decoded call arguments", () => {
    expect(staticExecPatches(" ".repeat(MAX_TOOL_INPUT_BYTES) + call("large.ts"))).toEqual([]);
    expect(staticExecPatches("界".repeat(Math.floor(MAX_TOOL_INPUT_BYTES / 3) + 1))).toEqual([]);
    expect(staticExecPatches(Array.from({ length: 65 }, (_, i) => call(`${i}.ts`)).join(";"))).toHaveLength(64);
  });
});

describe("Codex complete patch headers", () => {
  it("extracts all file operations and an explicit move destination", () => {
    const text = "*** Begin Patch\n*** Add File: src/新增.ts\n+new\n*** Update File: src/old.ts\n*** Move to: src/moved.ts\n@@\n-old\n+new\n*** Delete File: src/removed.ts\n*** End Patch";
    expect(patchFilePaths(text)).toEqual(["src/新增.ts", "src/old.ts", "src/moved.ts", "src/removed.ts"]);
    expect(patchFilePaths(text.replace(/\n/g, "\r\n"))).toEqual(patchFilePaths(text));
  });

  it.each([
    "*** Update File: incomplete.ts",
    "Example:\n" + patch("example.ts"),
    "*** Begin Patch\n*** Move to: unattached.ts\n*** End Patch",
    "*** Begin Patch\n*** Update File: \n*** End Patch",
    "*** Begin Patch\n*** Unknown File: unknown.ts\n*** End Patch",
    patch("valid.ts") + "\nTrailing prose",
  ])("rejects incomplete or nonpatch input %#", (text) => {
    expect(patchFilePaths(text)).toEqual([]);
  });

  it("does not confuse quoted header text in an added line with a file operation", () => {
    expect(patchFilePaths("*** Begin Patch\n*** Add File: real.ts\n+*** Update File: imaginary.ts\n*** End Patch")).toEqual(["real.ts"]);
  });
});

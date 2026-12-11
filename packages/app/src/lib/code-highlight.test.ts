import { describe, expect, it } from "vitest";
import { rehypeCodeHighlight, tokenizeCode } from "./code-highlight";

function flatten(nodes: ReturnType<typeof tokenizeCode>): string {
  return nodes
    .map((node) => {
      if (node.type === "text" && "value" in node) return String(node.value);
      if ("children" in node && Array.isArray(node.children)) {
        return flatten(node.children);
      }
      return "";
    })
    .join("");
}

describe("code-highlight", () => {
  it.each([
    ["ts", "const ready: boolean = true; // ok\nexport function run(x = 42) { return `hi ${x}`; }"],
    ["json", '{\n  "status": "verified",\n  "count": 3,\n  "ok": true\n}'],
    ["bash", "# run tests\nexport NODE_ENV=test\npnpm --filter @debrief/app test $HOME"],
    ["rust", 'pub fn check(val: Option<u64>) -> bool {\n  let n = 42u64;\n  println!("{}", n);\n  matches!(val, Some(_))\n}'],
    ["python", '# comment\n@cache\ndef load(limit=10):\n    return "ok" if limit > 0 else None'],
    ["sql", "-- latest\nSELECT id, COUNT(*) FROM sessions WHERE model <> 'rules-extraction' LIMIT 10;"],
    ["css", "/* token */\n.row { color: var(--fg); padding: 12px; }"],
    ["yaml", "# config\nname: debrief\nenabled: true\nretries: 3"],
    ["diff", "@@ -1,2 +1,2 @@\n-old line\n+new line\n context"],
    ["xml", '<!-- note --><section data-id="1">text</section>'],
    ["markdown", "# Heading\n> quote\n- `code` item"],
  ] as const)("losslessly highlights %s code blocks", (lang, sample) => {
    const nodes = tokenizeCode(sample, lang);
    expect(flatten(nodes)).toBe(sample);
    const hasHighlight = nodes.some((node) => node.type === "element");
    expect(hasHighlight).toBe(true);
  });

  it("highlights fenced code elements in a HAST tree and leaves unknown languages untouched", () => {
    const tree = {
      type: "root",
      children: [
        {
          type: "element",
          tagName: "pre",
          children: [
            {
              type: "element",
              tagName: "code",
              properties: { className: ["language-ts"] },
              children: [{ type: "text", value: "const x = 1;" }],
            },
          ],
        },
        {
          type: "element",
          tagName: "pre",
          children: [
            {
              type: "element",
              tagName: "code",
              properties: { className: ["language-ruby"] },
              children: [{ type: "text", value: "puts 'hi'" }],
            },
          ],
        },
      ],
    };

    rehypeCodeHighlight()(tree);

    const tsCode = tree.children[0]!.children[0]!;
    expect(tsCode.properties?.className).toEqual(["hljs", "language-ts"]);
    expect(tsCode.children[0]).toMatchObject({
      type: "element",
      tagName: "span",
      properties: { className: ["hljs-keyword"] },
      children: [{ type: "text", value: "const" }],
    });

    const rubyCode = tree.children[1]!.children[0]!;
    expect(rubyCode.properties?.className).toEqual(["language-ruby"]);
    expect(rubyCode.children).toEqual([{ type: "text", value: "puts 'hi'" }]);
  });
});

/** Static evidence only. This deliberately does not execute or parse arbitrary JS. */
export const MAX_TOOL_INPUT_BYTES = 1024 * 1024;
const MAX_PATCH_CALLS = 64;
const STRING_ESCAPES: Record<string, string> = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v", "0": "\0" };

export function patchFilePaths(input: string): string[] {
  if (!bounded(input)) return [];
  const lines = input.trim().split(/\r?\n/);
  if (lines[0] !== "*** Begin Patch" || lines.at(-1) !== "*** End Patch") return [];
  const paths: string[] = [];
  let canMove = false;
  for (const line of lines.slice(1, -1)) {
    const file = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line);
    if (file) {
      paths.push(file[2]!);
      canMove = file[1] === "Update";
      continue;
    }
    const move = /^\*\*\* Move to: (.+)$/.exec(line);
    if (move) {
      if (!canMove) return [];
      paths.push(move[1]!);
    } else if (line.startsWith("*** ") && line !== "*** End of File") {
      return [];
    }
    canMove = false;
  }
  return paths;
}

export function staticExecPatches(source: string): string[] {
  if (!bounded(source)) return [];
  const patches: string[] = [];
  let position = 0;
  let previous = "";
  while (position < source.length && patches.length < MAX_PATCH_CALLS) {
    position = skipTrivia(source, position);
    const character = source[position];
    if (!character) break;
    if (isQuote(character)) {
      const literal = readLiteral(source, position);
      position = literal.end;
      previous = "literal";
      continue;
    }
    // Division/regex and escaped identifiers are outside the subset. Stop here
    // rather than mistake regex contents or an escaped identifier for a call.
    if (character === "/" || character === "\\") break;
    if (isNameCharacter(character)) {
      const start = position++;
      while (position < source.length && isNameCharacter(source[position]!)) position += 1;
      const identifier = source.slice(start, position);
      if (identifier === "tools" && previous !== "." && previous !== "#") {
        let cursor = skipTrivia(source, position);
        if (source[cursor] === ".") {
          cursor = skipTrivia(source, cursor + 1);
          if (source.startsWith("apply_patch", cursor) && !isNameCharacter(source[cursor + 11] ?? "")) {
            cursor = skipTrivia(source, cursor + 11);
            if (source[cursor] === "(") {
              cursor = skipTrivia(source, cursor + 1);
              if (isQuote(source[cursor] ?? "")) {
                const literal = readLiteral(source, cursor);
                const end = skipTrivia(source, literal.end);
                // Exactly one literal argument. Concatenation, tagged templates,
                // variables, interpolation and additional arguments are rejected.
                if (literal.value !== null && source[end] === ")") {
                  patches.push(literal.value);
                  position = end + 1;
                  previous = ")";
                  continue;
                }
              }
            }
          }
        }
      }
      previous = identifier;
      continue;
    }
    previous = character;
    position += 1;
  }
  return patches;
}

function bounded(value: string): boolean {
  return value.length <= MAX_TOOL_INPUT_BYTES && Buffer.byteLength(value, "utf8") <= MAX_TOOL_INPUT_BYTES;
}

function isNameCharacter(character: string): boolean {
  // Treat non-ASCII conservatively as identifier content, including astral
  // surrogate pairs, so an embedded ASCII suffix never becomes a tool name.
  return character !== "" && (/[A-Za-z0-9_$]/.test(character) || character.charCodeAt(0) > 127);
}

function isQuote(character: string): boolean {
  return character === '"' || character === "'" || character === "`";
}

function skipTrivia(source: string, from: number): number {
  let cursor = from;
  while (cursor < source.length) {
    if (/\s/.test(source[cursor]!)) { cursor += 1; continue; }
    if (source.startsWith("//", cursor)) {
      const end = source.indexOf("\n", cursor + 2);
      cursor = end < 0 ? source.length : end + 1;
      continue;
    }
    if (source.startsWith("/*", cursor)) {
      const end = source.indexOf("*/", cursor + 2);
      cursor = end < 0 ? source.length : end + 2;
      continue;
    }
    break;
  }
  return cursor;
}

function readLiteral(source: string, from: number): { value: string | null; end: number } {
  const quote = source[from];
  let value = "";
  let cursor = from + 1;
  const invalid = () => ({ value: null, end: source.length });
  while (cursor < source.length) {
    let character = source[cursor++]!;
    if (character === quote) return { value, end: cursor };
    // Stop the whole remaining scan on a dynamic template. Nested interpolation
    // syntax is intentionally not parsed, so its quoted examples cannot leak out.
    if (quote === "`" && character === "$" && source[cursor] === "{") return invalid();
    if (character === "\n" || character === "\r") {
      if (quote !== "`") return invalid();
      if (character === "\r" && source[cursor] === "\n") cursor += 1;
      value += "\n";
      continue;
    }
    if (character !== "\\") { value += character; continue; }
    character = source[cursor++] ?? "";
    if (!character) return invalid();
    if (character === "\n") continue;
    if (character === "\r") { if (source[cursor] === "\n") cursor += 1; continue; }
    if (character === "0" && /[0-9]/.test(source[cursor] ?? "")) return invalid();
    if (character in STRING_ESCAPES) { value += STRING_ESCAPES[character]; continue; }
    if (character === "x" || character === "u") {
      const braced = character === "u" && source[cursor] === "{";
      const start = cursor + (braced ? 1 : 0);
      const end = braced ? source.indexOf("}", start) : start + (character === "x" ? 2 : 4);
      const hex = source.slice(start, end);
      if (end < 0 || !/^[0-9a-f]+$/i.test(hex) || hex.length > 6 || (!braced && hex.length !== (character === "x" ? 2 : 4))) return invalid();
      const codePoint = Number.parseInt(hex, 16);
      if (codePoint > 0x10ffff) return invalid();
      value += String.fromCodePoint(codePoint);
      cursor = end + (braced ? 1 : 0);
      continue;
    }
    if (/[1-9]/.test(character)) return invalid();
    value += character;
  }
  return invalid();
}

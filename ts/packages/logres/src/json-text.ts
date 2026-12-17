// Spans of a JSON text that is known to be valid. A payload is shown as the platform wrote it:
// `JSON.parse` would turn 1.50 into 1.5, round a long id and move integer-like keys to the front.

const WS_RE = /[ \t\n\r]*/y;
const SCALAR_RE = /[^ \t\n\r,:\]}]*/y;

function afterSpace(text: string, at: number): number {
  WS_RE.lastIndex = at;
  return at + (WS_RE.exec(text)?.[0].length ?? 0);
}

/** Past the string that starts at `at`. */
function stringEnd(text: string, at: number): number {
  for (let quote = text.indexOf('"', at + 1); quote >= 0; quote = text.indexOf('"', quote + 1)) {
    let slash = quote - 1;
    while (text[slash] === "\\") slash--;
    if ((quote - slash) % 2 === 1) return quote + 1;
  }
  return text.length;
}

/** Past the value that starts at `at`. */
function valueEnd(text: string, at: number): number {
  const first = text[at];
  if (first === '"') return stringEnd(text, at);
  if (first !== "{" && first !== "[") {
    SCALAR_RE.lastIndex = at;
    return at + (SCALAR_RE.exec(text)?.[0].length ?? 0);
  }
  let depth = 0;
  for (let i = at; i < text.length; ) {
    const c = text[i];
    if (c === '"') {
      i = stringEnd(text, i);
      continue;
    }
    if (c === "{" || c === "[") depth++;
    if ((c === "}" || c === "]") && --depth === 0) return i + 1;
    i++;
  }
  return text.length;
}

/** The text of each item of an array, or of each member's value with its name. */
function* parts(text: string): Generator<{ readonly name: string; readonly value: string }> {
  let at = afterSpace(text, 0);
  const object = text[at] === "{";
  if (!object && text[at] !== "[") return;
  at = afterSpace(text, at + 1);
  while (at < text.length && text[at] !== "}" && text[at] !== "]") {
    let name = "";
    if (object) {
      const end = stringEnd(text, at);
      name = JSON.parse(text.slice(at, end)) as string;
      at = afterSpace(text, afterSpace(text, end) + 1);
    }
    const end = valueEnd(text, at);
    yield { name, value: text.slice(at, end) };
    at = afterSpace(text, end);
    if (text[at] === ",") at = afterSpace(text, at + 1);
  }
}

/** The text of an object's member, or `""` when there is none. */
export function memberText(object: string, name: string): string {
  for (const p of parts(object)) if (p.name === name) return p.value;
  return "";
}

/** The text of every item of an array. */
export function itemTexts(array: string): readonly string[] {
  return [...parts(array)].map((p) => p.value);
}

/** The same JSON on indented lines, with every number and string as it was written. */
export function indentJson(text: string): string {
  let out = "";
  let depth = 0;
  const line = (): string => `\n${"  ".repeat(depth)}`;
  for (let at = afterSpace(text, 0); at < text.length; at = afterSpace(text, at)) {
    const c = text[at] as string;
    if (c === "{" || c === "[") {
      const next = afterSpace(text, at + 1);
      if (text[next] === "}" || text[next] === "]") {
        out += c + (text[next] as string);
        at = next + 1;
        continue;
      }
      depth++;
      out += c + line();
      at++;
    } else if (c === "}" || c === "]") {
      depth--;
      out += line() + c;
      at++;
    } else if (c === ",") {
      out += c + line();
      at++;
    } else if (c === ":") {
      out += ": ";
      at++;
    } else {
      const end = valueEnd(text, at);
      out += text.slice(at, end);
      at = end;
    }
  }
  return out;
}

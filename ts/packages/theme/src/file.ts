import { isModeKind, lookupToken } from "./tokens.ts";

/** The longest value an application's theme file may give a token. */
export const MAX_FILE_VALUE_LENGTH = 1000;

/** A theme file the check refuses: what is wrong, naming the line and the rule. */
class FileProblem extends Error {}

const utf8Length = (s: string): number => new TextEncoder().encode(s).length;

class Parser {
  readonly s: string;
  i = 0;
  line = 1;

  constructor(s: string) {
    this.s = s;
  }

  done(): boolean {
    return this.i >= this.s.length;
  }

  advance(n: number): void {
    for (let k = this.i; k < this.i + n && k < this.s.length; k++) if (this.s[k] === "\n") this.line++;
    this.i += n;
  }

  fail(message: string, line = this.line): never {
    throw new FileProblem(`theme: line ${line}: ${message}`);
  }

  /** Skips white space and comments. */
  space(): void {
    while (!this.done()) {
      const c = this.s[this.i];
      if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f") {
        this.advance(1);
      } else if (this.s.startsWith("/*", this.i)) {
        const end = this.s.indexOf("*/", this.i + 2);
        if (end < 0) this.fail("a comment is not closed");
        this.advance(end + 2 - this.i);
      } else {
        return;
      }
    }
  }

  /** A rule's selector and its opening brace. */
  selector(): string {
    const start = this.i;
    const at = this.line;
    while (!this.done() && this.s[this.i] !== "{") {
      const c = this.s[this.i];
      if (c === "@") this.fail("at-rules are not allowed in a theme");
      if (c === "}" || c === ";") this.fail("expected :root { or .dark {");
      this.advance(1);
    }
    if (this.done()) this.fail("expected :root { or .dark {", at);
    const sel = this.s.slice(start, this.i).trim();
    this.advance(1);
    if (sel !== ":root" && sel !== ".dark") this.fail(`the selector ${JSON.stringify(sel)} is not allowed: a theme has only :root and .dark`, at);
    return sel;
  }

  /** A rule's declarations up to its closing brace: the names it sets. */
  declarations(selector: string): Set<string> {
    const names = new Set<string>();
    for (;;) {
      this.space();
      if (this.done()) this.fail(`the ${selector} rule is not closed`);
      if (this.s[this.i] === "}") {
        this.advance(1);
        return names;
      }
      const at = this.line;
      const name = this.name();
      const t = lookupToken(name);
      if (t === undefined) this.fail(`${name} is not a design token`, at);
      if (names.has(name)) this.fail(`${name} is set twice in ${selector}`, at);
      if (selector === ".dark" && !isModeKind(t.kind)) this.fail(`${name} does not change with the mode: set it on :root only`, at);
      this.value(name);
      names.add(name);
    }
  }

  /** A declaration's property name and its colon. */
  name(): string {
    const start = this.i;
    while (!this.done() && this.s[this.i] !== ":" && this.s[this.i] !== ";" && this.s[this.i] !== "}") this.advance(1);
    const name = this.s.slice(start, this.i).trim();
    if (this.done() || this.s[this.i] !== ":") this.fail("expected a declaration (--token: value)");
    if (!name.startsWith("--")) this.fail(`${JSON.stringify(name)} is not a custom property: a theme sets design tokens only`);
    this.advance(1);
    return name;
  }

  /** A declaration's value up to its `;`, or up to the rule's `}`, which it leaves. */
  value(name: string): void {
    const start = this.i;
    const at = this.line;
    let depth = 0;
    let quote = "";
    for (;;) {
      if (this.done()) this.fail(`the value of ${name} is not closed`, at);
      const c = this.s[this.i] as string;
      if (c === "<" || c === "\\" || c === "@" || c === "!" || c === "{") {
        this.fail(`the value of ${name} has ${JSON.stringify(c)}, which a theme value may not have`);
      } else if (quote !== "") {
        if (c === quote) quote = "";
        else if (c === "\n") this.fail(`a quote in the value of ${name} is not closed`, at);
      } else if (c === '"' || c === "'") {
        quote = c;
      } else if (c === "(") {
        depth++;
      } else if (c === ")") {
        depth--;
        if (depth < 0) this.fail(`the parentheses of ${name} do not balance`);
      } else if (c === "}" && depth > 0) {
        this.fail(`the parentheses of ${name} do not balance`);
      } else if ((c === ";" || c === "}") && depth === 0) {
        const v = this.s.slice(start, this.i).trim();
        if (v === "" || utf8Length(v) > MAX_FILE_VALUE_LENGTH) this.fail(`the value of ${name} must have 1 to ${MAX_FILE_VALUE_LENGTH} characters`, at);
        if (v.includes("/*")) this.fail(`a comment inside the value of ${name}`, at);
        if (c === ";") this.advance(1);
        return;
      }
      this.advance(1);
    }
  }
}

/**
 * Why an application's theme file is refused (contract section 18 rule 7), naming the line and the rule, or
 * `undefined` when it passes: at most a `:root` and a `.dark` rule, each once, holding only declarations of
 * listed tokens, each once per rule; comments allowed and nothing else (no other selector, no at-rule, no
 * `!important`, no ordinary property); a non-mode token only in `:root`; a mode token set in `:root` also set in
 * `.dark`. A value is the application's own CSS (`var()` and `color-mix()` included) but not empty, at most
 * {@link MAX_FILE_VALUE_LENGTH} characters, without `<`, `\`, `@`, `!`, braces or a `;` outside parentheses and
 * quotes, with its parentheses and quotes balanced. A refused theme fails the build.
 */
export function checkThemeFile(css: string): string | undefined {
  const p = new Parser(css);
  const rules = new Map<string, Set<string>>();
  try {
    for (;;) {
      p.space();
      if (p.done()) break;
      const at = p.line;
      const selector = p.selector();
      if (rules.has(selector)) p.fail(`${selector} appears twice; give each rule once`, at);
      rules.set(selector, p.declarations(selector));
    }
  } catch (e) {
    if (e instanceof FileProblem) return e.message;
    throw e;
  }
  const dark = rules.get(".dark") ?? new Set<string>();
  for (const name of [...(rules.get(":root") ?? [])].sort()) {
    const t = lookupToken(name);
    if (t !== undefined && isModeKind(t.kind) && !dark.has(name)) {
      return `theme: ${name} is set on :root but not on .dark: a light value without a dark one shows in dark mode too`;
    }
  }
  return undefined;
}

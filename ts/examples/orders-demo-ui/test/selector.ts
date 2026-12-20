import { parse, parseFragment, defaultTreeAdapter, type DefaultTreeAdapterMap } from "parse5";

// A small CSS selector engine over parse5's tree, enough for these tests: type, #id, .class, [attr], [attr=v],
// [attr$=v], :first-child, :nth-child(n), :not(<simple selector>), the descendant and child (>) combinators and comma
// lists (Go's selector_test.go, over x/net/html). The example adds no dependency for it beyond parse5.

export type Node = DefaultTreeAdapterMap["node"];
export type Element = DefaultTreeAdapterMap["element"];
type ParentNode = DefaultTreeAdapterMap["parentNode"];

interface Simple {
  tag: string;
  tests: ((n: Element) => boolean)[];
  /** How this compound relates to the one on its left. */
  combine: " " | ">";
}

const TOKEN_ATTR = /^\[([A-Za-z0-9_:.-]+)(?:(\$?=)(?:'([^']*)'|"([^"]*)"|([^\]]*)))?\]/;
const TOKEN_NTH = /^:nth-child\((\d+)\)/;
const TOKEN_NAME = /^[A-Za-z0-9_-]+/;

/** Splits on commas outside brackets and parentheses. */
function splitTop(s: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "[" || c === "(") depth++;
    else if (c === "]" || c === ")") depth--;
    else if (c === "," && depth === 0) {
      parts.push(s.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(s.slice(start));
  return parts;
}

export function isElement(n: Node): n is Element {
  return defaultTreeAdapter.isElementNode(n);
}

function lookup(n: Element, name: string): string | undefined {
  return n.attrs.find((a) => a.name === name)?.value;
}

/** The value of an attribute, `""` when it has none. */
export function attrOf(n: Element, name: string): string {
  return lookup(n, name) ?? "";
}

function hasClass(n: Element, name: string): boolean {
  return attrOf(n, "class").split(/\s+/).includes(name);
}

function children(n: Node): readonly Node[] {
  return "childNodes" in n ? (n.childNodes as Node[]) : [];
}

/** The 1-based index of an element among its parent's element children. */
function position(n: Element): number {
  const parent = n.parentNode;
  if (parent === null || parent === undefined) return 1;
  let i = 0;
  for (const s of children(parent)) {
    if (isElement(s)) i++;
    if (s === n) return i;
  }
  return i;
}

function matches(c: Simple, n: Node): n is Element {
  if (!isElement(n) || (c.tag !== "" && n.tagName !== c.tag)) return false;
  return c.tests.every((f) => f(n));
}

function compileCompound(s: string): { readonly compound: Simple; readonly rest: string } {
  const c: Simple = { tag: "", tests: [], combine: " " };
  const name = TOKEN_NAME.exec(s)?.[0];
  if (name !== undefined) {
    c.tag = name;
    s = s.slice(name.length);
  }
  while (s !== "" && s[0] !== " " && s[0] !== ">") {
    if (s[0] === "#") {
      const id = TOKEN_NAME.exec(s.slice(1))?.[0] ?? "";
      c.tests.push((n) => attrOf(n, "id") === id);
      s = s.slice(1 + id.length);
    } else if (s[0] === ".") {
      const cls = TOKEN_NAME.exec(s.slice(1))?.[0] ?? "";
      c.tests.push((n) => hasClass(n, cls));
      s = s.slice(1 + cls.length);
    } else if (s[0] === "[") {
      const m = TOKEN_ATTR.exec(s);
      if (m === null) throw new Error(`selector: bad attribute test in ${JSON.stringify(s)}`);
      const attr = m[1] as string;
      const op = m[2] ?? "";
      const want = `${m[3] ?? ""}${m[4] ?? ""}${m[5] ?? ""}`;
      c.tests.push((n) => {
        const v = lookup(n, attr);
        if (v === undefined) return false;
        if (op === "") return true;
        return op === "=" ? v === want : v.endsWith(want);
      });
      s = s.slice(m[0].length);
    } else if (s.startsWith(":first-child")) {
      c.tests.push((n) => position(n) === 1);
      s = s.slice(":first-child".length);
    } else if (s.startsWith(":nth-child")) {
      const m = TOKEN_NTH.exec(s);
      if (m === null) throw new Error(`selector: bad :nth-child in ${JSON.stringify(s)}`);
      const want = Number(m[1]);
      c.tests.push((n) => position(n) === want);
      s = s.slice(m[0].length);
    } else if (s.startsWith(":not(")) {
      const end = s.indexOf(")");
      const inner = compileCompound(s.slice(":not(".length, end)).compound;
      c.tests.push((n) => !matches(inner, n));
      s = s.slice(end + 1);
    } else {
      throw new Error(`selector: cannot read ${JSON.stringify(s)}`);
    }
  }
  return { compound: c, rest: s };
}

function compileChain(text: string): Simple[] {
  const chain: Simple[] = [];
  let combine: " " | ">" = " ";
  let s = text;
  while (s !== "") {
    if (s[0] === " ") {
      s = s.slice(1);
    } else if (s[0] === ">") {
      combine = ">";
      s = s.slice(1);
    } else {
      const { compound, rest } = compileCompound(s);
      compound.combine = combine;
      combine = " ";
      chain.push(compound);
      s = rest;
    }
  }
  return chain;
}

function parentOf(n: Node): ParentNode | null {
  return "parentNode" in n ? (n.parentNode ?? null) : null;
}

function matchChain(chain: readonly Simple[], n: Node): boolean {
  const last = chain.length - 1;
  const compound = chain[last] as Simple;
  if (!matches(compound, n)) return false;
  if (last === 0) return true;
  const rest = chain.slice(0, last);
  const parent = parentOf(n);
  if (compound.combine === ">") return parent !== null && matchChain(rest, parent);
  for (let p = parent; p !== null; p = parentOf(p)) {
    if (matchChain(rest, p)) return true;
  }
  return false;
}

/** The elements under `root` that match the selector, in document order. */
export function selectAll(root: Node, selector: string): Element[] {
  const chains = splitTop(selector).map((part) => compileChain(part.trim()));
  const out: Element[] = [];
  const walk = (n: Node): void => {
    if (isElement(n) && chains.some((c) => matchChain(c, n))) out.push(n);
    for (const c of children(n)) walk(c);
  };
  for (const c of children(root)) walk(c);
  return out;
}

/** The text of the elements, whitespace collapsed, joined by a space. */
export function textOf(...nodes: readonly Node[]): string {
  const parts = nodes.map((n) => {
    let b = "";
    const walk = (x: Node): void => {
      if (defaultTreeAdapter.isTextNode(x)) b += x.value;
      for (const c of children(x)) walk(c);
    };
    walk(n);
    return b.split(/\s+/).filter((w) => w !== "").join(" ");
  });
  return parts.join(" ");
}

/** A whole document. */
export function parseDocument(html: string): Node {
  return parse(html);
}

/** The fragment `html` under a body, as a root whose children are the fragment's nodes. */
export function parseBodyFragment(html: string): Node {
  return parseFragment(html);
}

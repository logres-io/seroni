import { defaultTreeAdapter, html as html5, parse, parseFragment, type DefaultTreeAdapterMap } from "parse5";

/**
 * The canonical form of an HTML fragment, so two renderings of the same markup compare equal however they are
 * written: the comparison of the UI kit's conformance fixtures (ui-kit/fixtures/README.md, "Comparison"), as Go's
 * `htmlnorm` makes it.
 *
 * - The fragment is parsed with the HTML5 fragment algorithm in the context of the element that would contain its
 *   first element (`tbody` for `<tr>`, `tr` for `<td>`/`<th>`, `table` for `<thead>`/`<tbody>`/`<tfoot>`/
 *   `<caption>`/`<colgroup>`, `colgroup` for `<col>`, `select` for `<option>`/`<optgroup>`, otherwise `body`); a
 *   text starting with `<!doctype` or `<html` is parsed as a document.
 * - Comments are dropped.
 * - Attributes are sorted by name; every value has its whitespace collapsed and trimmed; class token order is kept;
 *   a `style` value is compared without a trailing `;`.
 * - Text has its whitespace collapsed and trimmed; whitespace-only text disappears.
 * - The output is one node per line, indented by depth. A `<template>`'s content is written as its children.
 */

type Node = DefaultTreeAdapterMap["node"];
type Element = DefaultTreeAdapterMap["element"];
type ParentNode = DefaultTreeAdapterMap["parentNode"];

const FIRST_TAG = /^\s*(?:<!--[\s\S]*?-->\s*)*<([a-zA-Z][a-zA-Z0-9]*)/;

function contextTag(tag: string): string {
  switch (tag.toLowerCase()) {
    case "tr":
      return "tbody";
    case "td":
    case "th":
      return "tr";
    case "thead":
    case "tbody":
    case "tfoot":
    case "caption":
    case "colgroup":
      return "table";
    case "col":
      return "colgroup";
    case "option":
    case "optgroup":
      return "select";
    default:
      return "body";
  }
}

const collapse = (s: string): string => s.replace(/\s+/g, " ").trim();

function escapeText(s: string): string {
  return s.replace(/[&'<>"]/g, (c) => (c === "&" ? "&amp;" : c === "'" ? "&#39;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : "&#34;"));
}

const indent = (depth: number): string => "  ".repeat(depth);

function qualified(a: { name: string; prefix?: string | undefined }): string {
  return a.prefix ? `${a.prefix}:${a.name}` : a.name;
}

function children(n: ParentNode): Node[] {
  if (n.nodeName === "template" && "content" in n) return (n as DefaultTreeAdapterMap["template"]).content.childNodes;
  return n.childNodes;
}

function write(out: string[], n: Node, depth: number): void {
  switch (n.nodeName) {
    case "#document":
    case "#document-fragment":
      for (const c of (n as ParentNode).childNodes) write(out, c, depth);
      return;
    case "#documentType":
      out.push(`${indent(depth)}<!doctype ${(n as DefaultTreeAdapterMap["documentType"]).name.toLowerCase()}>\n`);
      return;
    case "#comment":
      return;
    case "#text": {
      const t = collapse((n as DefaultTreeAdapterMap["textNode"]).value);
      if (t !== "") out.push(`${indent(depth)}${escapeText(t)}\n`);
      return;
    }
    default: {
      const el = n as Element;
      const attrs = [...el.attrs].sort((a, b) => {
        const x = qualified(a);
        const y = qualified(b);
        return x < y ? -1 : x > y ? 1 : 0;
      });
      let line = `${indent(depth)}<${el.tagName}`;
      for (const a of attrs) {
        let val = collapse(a.value);
        // "height: 32px" and "height: 32px;" are the same declarations
        if (!a.prefix && a.name === "style" && val.endsWith(";")) val = val.slice(0, -1).trim();
        line += ` ${qualified(a)}=${JSON.stringify(val)}`;
      }
      out.push(`${line}>\n`);
      for (const c of children(el)) write(out, c, depth + 1);
      out.push(`${indent(depth)}</${el.tagName}>\n`);
    }
  }
}

/** The canonical form of an HTML fragment (or of a whole document, when it starts with `<!doctype` or `<html`). */
export function normalize(fragment: string): string {
  const lower = fragment.trim().toLowerCase();
  const out: string[] = [];
  if (lower.startsWith("<!doctype") || lower.startsWith("<html")) {
    write(out, parse(fragment), 0);
  } else {
    const tag = FIRST_TAG.exec(fragment)?.[1] ?? "div";
    const context = defaultTreeAdapter.createElement(contextTag(tag), html5.NS.HTML, []);
    write(out, parseFragment(context, fragment, {}), 0);
  }
  return out.join("");
}

/** A line diff of two canonical forms (`-` only in want, `+` only in got), at most 40 lines. */
export function diff(want: string, got: string): string {
  const wl = want.replace(/\n+$/, "").split("\n");
  const gl = got.replace(/\n+$/, "").split("\n");
  const lcs: number[][] = Array.from({ length: wl.length + 1 }, () => new Array<number>(gl.length + 1).fill(0));
  for (let i = wl.length - 1; i >= 0; i--) {
    for (let j = gl.length - 1; j >= 0; j--) {
      lcs[i]![j] = wl[i] === gl[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  const lines: string[] = [];
  let shown = 0;
  const emit = (prefix: string, line: string): void => {
    if (shown < 40) lines.push(`${prefix} ${line}`);
    shown++;
  };
  let i = 0;
  let j = 0;
  while (i < wl.length || j < gl.length) {
    if (i < wl.length && j < gl.length && wl[i] === gl[j]) {
      i++;
      j++;
    } else if (j < gl.length && (i === wl.length || lcs[i]![j + 1]! >= lcs[i + 1]![j]!)) {
      emit("+", gl[j]!);
      j++;
    } else {
      emit("-", wl[i]!);
      i++;
    }
  }
  if (shown > 40) lines.push(`... ${shown - 40} more differing lines`);
  return lines.join("\n") + "\n";
}

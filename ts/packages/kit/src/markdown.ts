import MarkdownIt from "markdown-it";
import { h, raw, type Html } from "@seroni/views";
import { cls } from "./kit.ts";
import { prefixUserContent, sanitizeHtml } from "./sanitize.ts";

/**
 * Markdown to safe HTML (markdown.md), as Go's `md` package makes it: CommonMark with GFM tables, strikethrough,
 * autolinks and task lists; headings get goldmark's ids; raw HTML in the source is parsed and then filtered by the
 * sanitiser ({@link sanitizeHtml}), which is the policy, so markdown-it's own link check is off and every URL is
 * judged there.
 */

type Token = ReturnType<InstanceType<typeof MarkdownIt>["parse"]>[number];

/**
 * goldmark's heading id (parser.go, `ids.Generate`) for the heading's source text: ASCII letters and digits
 * lower-cased, a space, `-` or `_` becomes `-`, anything else (punctuation, Markdown syntax, any non-ASCII
 * character) is dropped; nothing left is `heading`; a repeat gets `-1`, `-2`, ...
 */
function headingIds(): (text: string) => string {
  const values = new Set<string>();
  const n = new Map<string, number>();
  return (text) => {
    let result = "";
    for (const c of text.trim()) {
      if (c.length !== 1 || c.charCodeAt(0) > 0x7f) continue;
      if (/[A-Za-z0-9]/.test(c)) result += c.toLowerCase();
      else if (/[ \t\n\v\f\r]/.test(c) || c === "-" || c === "_") result += "-";
    }
    if (result === "") result = "heading";
    if (!values.has(result)) {
      values.add(result);
      return result;
    }
    for (let i = (n.get(result) ?? 0) + 1; ; i++) {
      const next = `${result}-${i}`;
      if (!values.has(next)) {
        values.add(next);
        n.set(result, i);
        return next;
      }
    }
  };
}

const TASK = /^\[([ xX])\][ \t]/;

const converter = new MarkdownIt({ html: true, linkify: true, typographer: false });
// The sanitiser decides which URLs stay, as bluemonday does after goldmark: a link markdown-it refused would be
// printed as its source text instead of becoming the link text alone.
converter.validateLink = () => true;
converter.core.ruler.push("seroni_heading_ids", (state) => {
  const next = headingIds();
  const tokens: Token[] = state.tokens;
  tokens.forEach((t, i) => {
    if (t.type !== "heading_open") return;
    const lines = (tokens[i + 1]?.content ?? "").split("\n");
    t.attrSet("id", next(lines[lines.length - 1] ?? ""));
  });
});
// GFM task lists: a list item whose first paragraph starts with `[ ] ` or `[x] ` gets a display-only checkbox.
converter.core.ruler.push("seroni_task_lists", (state) => {
  const tokens: Token[] = state.tokens;
  tokens.forEach((t, i) => {
    if (t.type !== "inline" || tokens[i - 1]?.type !== "paragraph_open" || tokens[i - 2]?.type !== "list_item_open") return;
    const m = TASK.exec(t.content);
    const first = t.children?.[0];
    if (m === null || first === undefined || first.type !== "text" || !TASK.test(first.content)) return;
    first.content = first.content.slice(3);
    const box = new state.Token("html_inline", "", 0);
    box.content = `<input type="checkbox" disabled${m[1] === " " ? "" : " checked"}>`;
    t.children!.unshift(box);
  });
});

/** Markdown source as sanitised HTML text (the docs pages, help text): safe to embed whatever the source holds. */
export function markdownHtml(source: string): string {
  return prefixUserContent(sanitizeHtml(converter.render(source)));
}

/** markdown.md's props. */
export interface MarkdownProps {
  /** Markdown; it is sanitised, so it may come from user or application data. */
  readonly source: string;
  readonly class?: string;
}

/** markdown.md: server-rendered, sanitised Markdown; a render failure shows the source as text. */
export function Markdown(p: MarkdownProps): Html {
  let out: string | undefined;
  try {
    out = markdownHtml(p.source);
  } catch {
    out = undefined;
  }
  // seroni-lint-ignore raw-html: the sanitiser's output, re-serialised from a parse with every value escaped
  return h("div", { class: cls("fc-markdown", p.class) }, out === undefined ? h("pre", null, p.source) : raw(out));
}

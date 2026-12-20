import { h, refuse, withContext, type Attrs, type Child, type Html } from "@seroni/views";
import { id } from "@seroni/views";
import { blankSlot, cls, num, oneOf, pick, spread } from "./kit.ts";

const CARD = "flex flex-col gap-5 rounded-xl border border-border bg-card py-6 text-card-foreground shadow-sm";
const CARD_HEADER = "flex flex-col gap-1.5 px-6";
const CARD_TITLE = "text-base leading-none font-semibold";
const CARD_DESC = "text-sm text-muted-foreground";
const CARD_CONTENT = "px-6";
const CARD_FOOTER = "flex items-center gap-2 px-6";

const AVATAR_BASE = "relative flex shrink-0 overflow-hidden rounded-full";
const AVATAR_IMAGE = "absolute inset-0 size-full object-cover";
const AVATAR_FALLBACK = "flex size-full items-center justify-center bg-foreground/10 font-medium text-foreground select-none";

const SEPARATOR_BASE = "shrink-0 border-0 bg-border";

const KBD = "inline-flex h-5 w-fit min-w-5 shrink-0 items-center justify-center gap-1 rounded-sm border border-border bg-foreground/5 px-1.5 font-sans text-xs font-medium text-muted-foreground";
const KBD_GROUP = "inline-flex items-center gap-1 whitespace-nowrap";

const PROGRESS =
  "h-2 w-full appearance-none overflow-hidden rounded-full bg-foreground/10 [&::-webkit-progress-bar]:bg-transparent [&::-webkit-progress-value]:rounded-full [&::-webkit-progress-value]:bg-primary [&::-webkit-progress-value]:transition-all [&::-moz-progress-bar]:rounded-full [&::-moz-progress-bar]:bg-primary";

/** card.md's props. The content is the children; the footer is a slot. */
export interface CardProps {
  readonly title?: string;
  readonly description?: string;
  /** 1-6 (default 3): the title element is `<h{level}>`. */
  readonly headingLevel?: number;
  readonly class?: string;
  readonly footer?: Child;
}

function headingLevel(p: CardProps): number {
  const l = p.headingLevel ?? 0;
  if (l === 0) return 3;
  if (!Number.isInteger(l) || l < 1 || l > 6) refuse(`kit: unknown card heading level ${l} (contract section 3 rule 5: want 1-6)`);
  return l;
}

/** card.md: a bordered surface; the header, content and footer regions are left out when empty. */
export function Card(p: CardProps, ...children: Child[]): Html {
  return withContext((cx) => {
    const hasContent = !blankSlot(cx, children);
    const hasFooter = !blankSlot(cx, p.footer);
    const title = p.title ?? "";
    const description = p.description ?? "";
    return h(
      "div",
      { class: cls(CARD, p.class) },
      title !== "" || description !== ""
        ? h(
            "div",
            { class: CARD_HEADER },
            title !== "" ? h(`h${headingLevel(p)}`, { class: CARD_TITLE }, title) : null,
            description !== "" ? h("p", { class: CARD_DESC }, description) : null,
          )
        : null,
      hasContent ? h("div", { class: CARD_CONTENT }, children) : null,
      hasFooter ? h("div", { class: CARD_FOOTER }, p.footer) : null,
    );
  });
}

/** avatar.md's `size`. */
export type AvatarSize = "sm" | "md" | "lg";

const AVATAR_SIZES: Readonly<Record<AvatarSize, string>> = {
  sm: "size-8 text-xs",
  md: "size-10 text-sm",
  lg: "size-12 text-base",
};

/** avatar.md's props. */
export interface AvatarProps {
  readonly size?: AvatarSize;
  /** The image URL (checked by `h()`); empty = initials only. */
  readonly src?: string;
  /** The image's alt text; empty = decorative. */
  readonly alt?: string;
  readonly initials?: string;
  readonly class?: string;
}

/** avatar.md: a round image over an initials fallback. */
export function Avatar(p: AvatarProps): Html {
  return h(
    "span",
    { class: cls(AVATAR_BASE, pick("avatar size", AVATAR_SIZES, p.size, "md"), p.class) },
    p.src ? h("img", { src: p.src, alt: p.alt ?? "", class: AVATAR_IMAGE }) : null,
    h("span", { class: AVATAR_FALLBACK }, p.initials ?? ""),
  );
}

/** separator.md's `orientation`. */
export type Orientation = "horizontal" | "vertical";

/** separator.md's props. */
export interface SeparatorProps {
  readonly orientation?: Orientation;
  readonly class?: string;
}

/** separator.md: a horizontal or vertical rule. */
export function Separator(p: SeparatorProps): Html {
  if (oneOf("separator orientation", p.orientation, "horizontal", ["horizontal", "vertical"]) === "vertical") {
    return h("hr", { "aria-orientation": "vertical", class: cls(SEPARATOR_BASE, "h-full w-px", p.class) });
  }
  return h("hr", { class: cls(SEPARATOR_BASE, "h-px w-full", p.class) });
}

/** kbd.md's props. */
export interface KbdProps {
  /** The key texts: one renders a bare `<kbd>`, two or more a group; none is refused. */
  readonly keys: readonly string[];
  /** Goes on the lone `<kbd>` or on the group `<span>`. */
  readonly class?: string;
}

/** kbd.md: keyboard key hints. */
export function Kbd(p: KbdProps): Html {
  const keys = p.keys;
  if (keys.length === 0) refuse("kit: kbd keys must not be empty (kbd.md Props)");
  if (keys.length === 1) return h("kbd", { class: cls(KBD, p.class) }, keys[0]);
  return h("span", { class: cls(KBD_GROUP, p.class) }, keys.map((k) => h("kbd", { class: KBD }, k)));
}

/** progress.md's props. */
export interface ProgressProps {
  readonly id?: string;
  /** Absent for indeterminate; 0 is a value. */
  readonly value?: number | null;
  /** Defaults to 100 when 0 or absent. */
  readonly max?: number;
  /** The aria-label. */
  readonly label?: string;
  readonly class?: string;
}

/** progress.md: a native `<progress>` bar. */
export function Progress(p: ProgressProps): Html {
  return h("progress", {
    class: cls(PROGRESS, p.class),
    id: p.id ? id(p.id) : undefined,
    value: p.value === undefined || p.value === null ? undefined : num(p.value),
    max: !p.max ? "100" : num(p.max),
    "aria-label": p.label ? p.label : undefined,
  });
}

/**
 * Formats JSON text as Go's `json.Indent` with a two-space indent: only re-spaced, never decoded, so key order,
 * number text and string escapes stay as written; `{}` and `[]` stay empty. Invalid JSON is refused.
 */
export function prettyJson(text: string): string {
  const src = text.trim();
  if (src === "") return "null";
  const bad = (what: string, at: number): never => refuse(`kit: json-block value is not JSON: ${what} at offset ${at}`);
  let out = "";
  let depth = 0;
  const stack: string[] = [];
  const nl = (): string => `\n${"  ".repeat(depth)}`;
  const ws = (c: string | undefined): boolean => c === " " || c === "\t" || c === "\n" || c === "\r";
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (ws(c)) {
      i++;
    } else if (c === '"') {
      let j = i + 1;
      for (; j < src.length && src[j] !== '"'; j++) if (src[j] === "\\") j++;
      if (j >= src.length) bad("unterminated string", i);
      out += src.slice(i, j + 1);
      i = j + 1;
    } else if (c === "{" || c === "[") {
      let j = i + 1;
      while (ws(src[j])) j++;
      const close = c === "{" ? "}" : "]";
      if (src[j] === close) {
        out += c + close;
        i = j + 1;
      } else {
        stack.push(close);
        depth++;
        out += c + nl();
        i++;
      }
    } else if (c === "}" || c === "]") {
      if (stack.pop() !== c) bad("unbalanced bracket", i);
      depth--;
      out += nl() + c;
      i++;
    } else if (c === ",") {
      out += "," + nl();
      i++;
    } else if (c === ":") {
      out += ": ";
      i++;
    } else if (/[A-Za-z0-9+\-.]/.test(c)) {
      let j = i;
      while (j < src.length && /[A-Za-z0-9+\-.]/.test(src[j]!)) j++;
      out += src.slice(i, j);
      i = j;
    } else {
      bad(`unexpected ${JSON.stringify(c)}`, i);
    }
  }
  if (stack.length > 0) bad("unclosed bracket", src.length);
  return out;
}

/** json-block.md's props. */
export interface JSONBlockProps {
  /** A JSON value (any type); `undefined` is null. Written with `JSON.stringify`, `<`, `>` and `&` unescaped. */
  readonly value?: unknown;
  readonly attrs?: Attrs;
  readonly class?: string;
}

/** json-block.md: pretty-printed JSON in a scrollable `<pre>`. */
export function JSONBlock(p: JSONBlockProps): Html {
  const v = p.value;
  const text = v === undefined ? "null" : (JSON.stringify(v) ?? "null");
  return h("pre", spread({ class: cls("fc-json", p.class) }, p.attrs), prettyJson(text));
}

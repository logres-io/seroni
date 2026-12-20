import { kitBundle, type Messages } from "@seroni/i18n";

/**
 * The HTML runtime of the server-rendered UI (server-rendered UI contract sections 2 and 3). Components are plain
 * functions with typed props that build markup with {@link h}; every text and attribute value is escaped, every
 * attribute name and URL is checked, and the only way to write markup unescaped is {@link raw}. Markup renders
 * lazily against a {@link RenderContext} (the request's locale and words, the icon sprite's URL), as a templ
 * component reads Go's `context.Context`.
 */

/** A typed key of a value carried by the render context (the kit's sprite URL, for instance). */
export interface ContextKey<T> {
  readonly name: string;
  /** Phantom: the type of the value. */
  readonly _type?: T;
}

/** Makes a key for {@link RenderContext.with}; two keys are the same only when they are the same object. */
export function contextKey<T>(name: string): ContextKey<T> {
  return Object.freeze({ name });
}

/** What markup is rendered against: one request's words, and the values a look puts there. */
export class RenderContext {
  readonly messages: Messages;
  readonly #values: ReadonlyMap<ContextKey<unknown>, unknown>;

  private constructor(messages: Messages, values: ReadonlyMap<ContextKey<unknown>, unknown>) {
    this.messages = messages;
    this.#values = values;
  }

  /** A context in a locale; English and the kit's words without one. */
  static of(messages: Messages = kitBundle().messages("en")): RenderContext {
    return new RenderContext(messages, new Map());
  }

  /** The resolved locale: the document's `<html lang>`. */
  get locale(): string {
    return this.messages.locale;
  }

  /** This context with the value under the key. */
  with<T>(key: ContextKey<T>, value: T): RenderContext {
    const values = new Map(this.#values);
    values.set(key as ContextKey<unknown>, value);
    return new RenderContext(this.messages, values);
  }

  /** The value under the key, or `undefined`. */
  get<T>(key: ContextKey<T>): T | undefined {
    return this.#values.get(key as ContextKey<unknown>) as T | undefined;
  }

  /** This context with other words. */
  withMessages(messages: Messages): RenderContext {
    return new RenderContext(messages, this.#values);
  }
}

type Writer = (cx: RenderContext, out: string[]) => void;
const WRITE: unique symbol = Symbol("seroni.html");

/** Markup: built by {@link h}, {@link fragment}, {@link withContext} or {@link raw}, and written by {@link render}. */
export class Html {
  readonly [WRITE]: Writer;

  private constructor(write: Writer) {
    this[WRITE] = write;
  }

  /** @internal */
  static of(write: Writer): Html {
    return new Html(write);
  }
}

/** What may be a child: markup, text (escaped), a number, nothing (`null`, `undefined`, `false`), or a list of them. */
export type Child = Html | string | number | bigint | null | undefined | false | readonly Child[];

/**
 * An image source the application built from SVG markup ({@link svgImageSource}): a `data:image/svg+xml;base64` URL,
 * written only as a `src`, where the URL check would refuse any `data:` URL. An SVG loaded as an image runs no script,
 * and base64 text cannot leave the attribute. Go's kit writes the same URL as a `templ.SafeURL`.
 */
export class ImageSource {
  readonly url: string;

  private constructor(url: string) {
    this.url = url;
  }

  /** @internal */
  static of(url: string): ImageSource {
    return new ImageSource(url);
  }
}

/** SVG markup as an `<img>` source: `data:image/svg+xml;base64,` and the markup's UTF-8 bytes in base64. */
export function svgImageSource(svg: string): ImageSource {
  let bin = "";
  for (const b of new TextEncoder().encode(svg)) bin += String.fromCharCode(b);
  return ImageSource.of(`data:image/svg+xml;base64,${btoa(bin)}`);
}

/**
 * An attribute value: text and numbers are escaped, `true` is a bare attribute, `null`, `undefined` and `false` are
 * left out; an {@link ImageSource} is taken only as a `src`.
 */
export type AttrValue = string | number | bigint | boolean | ImageSource | null | undefined;

/** The attributes of an element, written in the order given. */
export type Attrs = Readonly<Record<string, AttrValue>>;

/** The escaped form of text for an element's content or an attribute value: `& < > " '`. */
export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => (c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === '"' ? "&#34;" : "&#39;"));
}

/** The URL every refused URL becomes. */
export const BLOCKED_URL = "about:invalid#blocked";

/**
 * A URL as it may be written into `href`, `action`, `formaction`, `src` or `xlink:href` (contract section 3 rule
 * 3): characters up to 0x20 and 0x7f are ignored when finding the scheme (before the first `:` that comes before
 * any `/`, `?` or `#`); no scheme, or http, https, mailto, tel (any case), keeps the URL, anything else becomes
 * {@link BLOCKED_URL}.
 */
export function safeUrl(u: string): string {
  let s = "";
  for (let i = 0; i < u.length; i++) {
    const c = u.charCodeAt(i);
    if (c > 0x20 && c !== 0x7f) s += u[i];
  }
  const stop = s.search(/[/?#]/);
  const colon = s.slice(0, stop < 0 ? s.length : stop).indexOf(":");
  if (colon < 0) return u;
  return ["http", "https", "mailto", "tel"].includes(s.slice(0, colon).toLowerCase()) ? u : BLOCKED_URL;
}

const ATTR_NAME = /^[A-Za-z_][A-Za-z0-9_.:-]*$/;
const URL_ATTRS = new Set(["href", "action", "formaction", "src", "xlink:href"]);
const TAG = /^[A-Za-z][A-Za-z0-9-]*$/;
const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);

/** A refusal while rendering (contract section 3 rule 6): the request fails, and nothing half-written is sent. */
export class RenderRefused extends Error {
  override readonly name = "RenderRefused";
}

/** Throws a {@link RenderRefused} naming the rule. */
export function refuse(message: string): never {
  throw new RenderRefused(message);
}

/** Whether an attribute name may be written (contract section 3 rule 2): `[A-Za-z_][A-Za-z0-9_.:-]*`, not starting with `on`. */
export function validAttrName(name: string): boolean {
  return ATTR_NAME.test(name) && !name.toLowerCase().startsWith("on");
}

function attrText(name: string, v: AttrValue): string | true | undefined {
  if (v === null || v === undefined || v === false) return undefined;
  if (v === true) return true;
  if (typeof v === "number") {
    if (!Number.isFinite(v)) refuse(`html: attribute ${JSON.stringify(name)} has the number ${v}`);
    return String(v);
  }
  if (typeof v === "bigint") return String(v);
  if (v instanceof ImageSource) {
    if (name.toLowerCase() !== "src") refuse(`html: an image source is written only as a src, not as ${JSON.stringify(name)}`);
    return v.url;
  }
  if (typeof v !== "string") refuse(`html: attribute ${JSON.stringify(name)} has a value of type ${typeof v}`);
  return URL_ATTRS.has(name.toLowerCase()) ? safeUrl(v) : v;
}

/** The checked, escaped attributes of a start tag (with a leading space each). */
export function writeAttrs(attrs: Attrs | null | undefined): string {
  if (attrs === null || attrs === undefined) return "";
  let out = "";
  for (const name of Object.keys(attrs)) {
    if (!validAttrName(name)) {
      refuse(`html: attribute name ${JSON.stringify(name)} refused (contract section 3 rule 2: want [A-Za-z_][A-Za-z0-9_.:-]*, not starting with on)`);
    }
    const text = attrText(name, attrs[name]);
    if (text === true) out += ` ${name}`;
    else if (text !== undefined) out += ` ${name}="${escapeHtml(text)}"`;
  }
  return out;
}

function writeChild(c: Child, cx: RenderContext, out: string[]): void {
  if (c === null || c === undefined || c === false) return;
  if (c instanceof Html) {
    c[WRITE](cx, out);
  } else if (typeof c === "string") {
    out.push(escapeHtml(c));
  } else if (typeof c === "number") {
    if (!Number.isFinite(c)) refuse(`html: a child is the number ${c}`);
    out.push(String(c));
  } else if (typeof c === "bigint") {
    out.push(String(c));
  } else if (Array.isArray(c)) {
    for (const x of c as readonly Child[]) writeChild(x, cx, out);
  } else {
    refuse(`html: a child of type ${typeof c} cannot be rendered`);
  }
}

/**
 * An element: `h("a", { href: url, class: "fc-link" }, "text")`. The tag is `[A-Za-z][A-Za-z0-9-]*`; a void
 * element (`input`, `img`, `link`, ...) takes no children; `style` is refused (the page policy allows no style
 * element) and `script` takes no children (no inline script: section 5 rule 3).
 */
export function h(tag: string, attrs?: Attrs | null, ...children: Child[]): Html {
  if (!TAG.test(tag)) refuse(`html: tag ${JSON.stringify(tag)} refused`);
  const lower = tag.toLowerCase();
  if (lower === "style") refuse("html: a style element is refused (the page policy allows none)");
  const kids = children.filter((c) => c !== null && c !== undefined && c !== false && !(Array.isArray(c) && c.length === 0));
  if ((VOID.has(lower) || lower === "script") && kids.length > 0) refuse(`html: <${tag}> takes no children`);
  const start = `<${tag}${writeAttrs(attrs)}>`;
  if (VOID.has(lower)) return Html.of((_cx, out) => void out.push(start));
  return Html.of((cx, out) => {
    out.push(start);
    for (const c of kids) writeChild(c, cx, out);
    out.push(`</${tag}>`);
  });
}

/** Children without an element around them. */
export function fragment(...children: Child[]): Html {
  return Html.of((cx, out) => {
    for (const c of children) writeChild(c, cx, out);
  });
}

/** Markup that reads the render context: the request's words (`cx.messages.t(key)`), or a value a look put there. */
export function withContext(fn: (cx: RenderContext) => Child): Html {
  return Html.of((cx, out) => writeChild(fn(cx), cx, out));
}

/**
 * Markup written as it is, unescaped: the one way past the escaping (contract section 3 rule 7). For markup the
 * application built and trusts, never for user data; the lint package flags each call.
 */
export function raw(html: string): Html {
  return Html.of((_cx, out) => void out.push(html));
}

/** The markup as text, rendered against the context. */
export function render(node: Child, cx: RenderContext = RenderContext.of()): string {
  const out: string[] = [];
  writeChild(node, cx, out);
  return out.join("");
}

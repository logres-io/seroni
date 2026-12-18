import { defaultTreeAdapter, html as html5, parseFragment, type DefaultTreeAdapterMap } from "parse5";
import { escapeHtml } from "@seroni/views";

/**
 * The allow-list sanitiser behind the kit's Markdown (markdown.md, "Rendering and policy"): the HTML is parsed with
 * the HTML5 fragment algorithm (parse5) and written again with only the allowed elements and attributes, every
 * text and attribute value escaped. Nothing is filtered as a string. The policy is the one Go's `md` package gives
 * bluemonday (v1.0.27's UGCPolicy, links without rel=nofollow; ids on headings, `language-*` classes on code, table
 * alignment, display-only task-list checkboxes), with foreign and scriptable content dropped whole:
 *
 * - `svg` and `math` (any element outside the HTML namespace), `script`, `style`, `template`, `noscript`, `xmp`,
 *   `plaintext`, `noembed`, `noframes`, `iframe`, `frame`, `frameset`, `form`, `object`, `embed`, `base`, `meta`,
 *   `link` and `title` go with their content; comments go.
 * - Another element that is not allowed is unwrapped: its content stays. An allowed element left with no allowed
 *   attribute is unwrapped too, unless it may stand without one (`a` and `img` may not).
 * - An `input` stays only as a display-only checkbox: `type="checkbox"` and `disabled`, with `checked` if given.
 * - `href`, `src` and `cite` keep a relative URL or an http, https or mailto one, read as a URL parser reads the
 *   decoded value; anything else (javascript:, vbscript:, data:, ...) drops the attribute.
 *
 * The output is a fixed point: sanitising it again, or parsing and writing it, gives the same text.
 */

type Node = DefaultTreeAdapterMap["node"];
type Element = DefaultTreeAdapterMap["element"];
type Attr = { name: string; value: string };

// Dropped with everything inside them.
const DROP = new Set([
  "script",
  "style",
  "template",
  "noscript",
  "xmp",
  "plaintext",
  "noembed",
  "noframes",
  "iframe",
  "frame",
  "frameset",
  "form",
  "object",
  "embed",
  "base",
  "meta",
  "link",
  "title",
  "nostyle",
]);

// bluemonday's elements that are written even when every attribute was removed (addDefaultElementsWithoutAttrs),
// as far as they are allowed here.
const WITHOUT_ATTRS = new Set(
  "abbr acronym address article aside b bdi blockquote br caption cite code col colgroup dd del details dfn div dl dt em figcaption figure h1 h2 h3 h4 h5 h6 hgroup hr i ins kbd li mark ol p pre q rp rt ruby s samp section small span strike strong sub summary sup table tbody td tfoot th thead time tr tt u ul var wbr".split(
    " ",
  ),
);

const VOID = new Set(["area", "br", "col", "hr", "img", "input", "wbr"]);

// Matchers (bluemonday helpers.go). Unanchored where bluemonday's are: `MatchString` finds a match anywhere.
const PARAGRAPH = /^[\p{L}\p{N}\s\-_',[\]!./\\()]*$/u;
const DIRECTION = /^(rtl|ltr)$/i;
const LANG = /[a-zA-Z]{2,20}/;
const GLOBAL_ID = /[a-zA-Z0-9:\-_.]+/;
const HEADING_ID = /^[A-Za-z][A-Za-z0-9_-]*$/;
const INTEGER = /^[0-9]+$/;
const NUMBER = /^[-+]?[0-9]*\.?[0-9]+([eE][-+]?[0-9]+)?$/;
const NUMBER_OR_PERCENT = /^[0-9]+%?$/;
const SPACE_SEPARATED_TOKENS = /^([\s\p{L}\p{N}_-]+)$/u;
const CELL_ALIGN = /^(center|justify|left|right|char)$/i;
const CELL_VALIGN = /^(baseline|bottom|middle|top)$/i;
const IMAGE_ALIGN = /^(left|right|top|texttop|middle|absmiddle|baseline|bottom|absbottom)$/i;
const LIST_TYPE = /^(circle|disc|square|a|A|i|I|1)$/i;
const ISO8601 =
  /^([0-9]{4})(-?(1[0-2]|0[1-9]))?(-?(3[01]|0[1-9]|[12][0-9]))?(T(2[0-3]|[01][0-9])(:?([0-5][0-9]))?(:?([0-5][0-9]))?(\.[0-9]+)?)?(Z|[+-](2[0-3]|[01][0-9])(:?([0-5][0-9]))?)?$/;
const ANY = /^/;

type Rule = RegExp;

// Element -> attribute -> rules (any one passing keeps the attribute). bluemonday checks the element's rules, then
// the global ones; a URL attribute that passes them must then pass the URL check (URL_ATTRS). Every table is a Map:
// element and attribute names come from the input, and a plain object would answer `constructor` or `__proto__`.
type Rules = ReadonlyMap<string, readonly Rule[]>;

function table<V>(entries: Readonly<Record<string, V>>): ReadonlyMap<string, V> {
  return new Map(Object.entries(entries));
}

const ELEMENTS: ReadonlyMap<string, Rules> = new Map(
  Object.entries<Readonly<Record<string, readonly Rule[]>>>({
    article: {},
    aside: {},
    details: { open: [/^(|open)$/i] },
    figure: {},
    section: {},
    summary: {},
    h1: { id: [HEADING_ID] },
    h2: { id: [HEADING_ID] },
    h3: { id: [HEADING_ID] },
    h4: { id: [HEADING_ID] },
    h5: { id: [HEADING_ID] },
    h6: { id: [HEADING_ID] },
    hgroup: {},
    blockquote: { cite: [ANY] },
    br: {},
    div: {},
    hr: {},
    p: {},
    span: {},
    wbr: {},
    a: { href: [ANY] },
    map: { name: [/^([\p{L}\p{N}_-]+)$/u] },
    area: { alt: [PARAGRAPH], coords: [/^([0-9]+,)+[0-9]+$/], href: [ANY], rel: [SPACE_SEPARATED_TOKENS], shape: [/^(default|circle|rect|poly)$/i] },
    img: {
      usemap: [/^#[\p{L}\p{N}_-]+$/iu],
      align: [IMAGE_ALIGN],
      alt: [PARAGRAPH],
      height: [NUMBER_OR_PERCENT],
      width: [NUMBER_OR_PERCENT],
      src: [ANY],
    },
    abbr: {},
    acronym: {},
    cite: {},
    code: { class: [/^language-[A-Za-z0-9_+-]+$/] },
    dfn: {},
    em: {},
    figcaption: {},
    mark: {},
    s: {},
    samp: {},
    strong: {},
    sub: {},
    sup: {},
    var: {},
    q: { cite: [ANY] },
    time: { datetime: [ISO8601] },
    b: {},
    i: {},
    pre: {},
    small: {},
    strike: {},
    tt: {},
    u: {},
    bdi: { dir: [DIRECTION] },
    bdo: { dir: [DIRECTION] },
    rp: {},
    rt: {},
    ruby: {},
    del: { cite: [PARAGRAPH, ANY], datetime: [ISO8601] },
    ins: { cite: [PARAGRAPH, ANY], datetime: [ISO8601] },
    ol: { type: [LIST_TYPE] },
    ul: { type: [LIST_TYPE] },
    li: { type: [LIST_TYPE], value: [INTEGER] },
    dl: {},
    dt: {},
    dd: {},
    table: { height: [NUMBER_OR_PERCENT], width: [NUMBER_OR_PERCENT], summary: [PARAGRAPH] },
    caption: {},
    col: { align: [CELL_ALIGN], height: [NUMBER_OR_PERCENT], width: [NUMBER_OR_PERCENT], span: [INTEGER], valign: [CELL_VALIGN] },
    colgroup: { align: [CELL_ALIGN], height: [NUMBER_OR_PERCENT], width: [NUMBER_OR_PERCENT], span: [INTEGER], valign: [CELL_VALIGN] },
    thead: { align: [CELL_ALIGN], valign: [CELL_VALIGN] },
    tr: { align: [CELL_ALIGN], valign: [CELL_VALIGN] },
    td: cell(),
    th: cell(),
    tbody: { align: [CELL_ALIGN], valign: [CELL_VALIGN] },
    tfoot: { align: [CELL_ALIGN], valign: [CELL_VALIGN] },
    meter: { value: [NUMBER], min: [NUMBER], max: [NUMBER], low: [NUMBER], high: [NUMBER], optimum: [NUMBER] },
    progress: { value: [NUMBER], max: [NUMBER] },
  }).map(([tag, rules]) => [tag, table(rules)]),
);

function cell(): Readonly<Record<string, readonly Rule[]>> {
  return {
    abbr: [PARAGRAPH],
    align: [CELL_ALIGN],
    colspan: [INTEGER],
    rowspan: [INTEGER],
    headers: [SPACE_SEPARATED_TOKENS],
    height: [NUMBER_OR_PERCENT],
    width: [NUMBER_OR_PERCENT],
    scope: [/(?:row|col)(?:group)?/i],
    valign: [CELL_VALIGN],
    nowrap: [/|nowrap/i],
    // GFM table alignment (Go's md policy)
    style: [/^text-align:\s?(left|right|center)$/],
  };
}

// bluemonday's AllowStandardAttributes, on every allowed element.
const GLOBAL: Rules = table<readonly Rule[]>({
  dir: [DIRECTION],
  lang: [LANG],
  id: [GLOBAL_ID],
  title: [PARAGRAPH],
});

// The attributes bluemonday's linkable check runs the URL check on, by element.
const URL_ATTRS: ReadonlyMap<string, string> = table({ a: "href", area: "href", blockquote: "cite", del: "cite", ins: "cite", q: "cite", img: "src" });

const SCHEMES = new Set(["http", "https", "mailto"]);

/**
 * Whether a decoded attribute value is a URL the policy keeps: Go's `validURL` with RequireParseableURLs. The value
 * is trimmed; one holding whitespace or a control character anywhere (which a URL parser removes or refuses,
 * so `java\tscript:` cannot pass as relative) is refused; a scheme (a letter, then letters, digits, `+`, `-`, `.`,
 * up to the first `:`) must be http, https or mailto in any case; without one, a `:` before the first `/`, `?` or
 * `#` is refused (Go's url.Parse: "first path segment in URL cannot contain colon"), as is a broken `%` escape.
 */
export function allowedUrl(value: string): boolean {
  const u = value.replace(/^[\s\u0085\u00a0]+|[\s\u0085\u00a0]+$/g, "");
  if (u === "") return false;
  for (let i = 0; i < u.length; i++) {
    const c = u.charCodeAt(i);
    if (c <= 0x20 || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029 || c === 0xfeff) return false;
  }
  if (/%(?![0-9A-Fa-f]{2})/.test(u)) return false;
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(u);
  if (scheme !== null) return SCHEMES.has(scheme[1]!.toLowerCase());
  const stop = u.search(/[/?#]/);
  return !u.slice(0, stop < 0 ? u.length : stop).includes(":");
}

function passes(rules: readonly Rule[] | undefined, value: string): boolean {
  return rules !== undefined && rules.some((r) => r.test(value));
}

function cleanAttrs(tag: string, attrs: readonly Attr[]): Attr[] {
  const own = ELEMENTS.get(tag);
  const out: Attr[] = [];
  const seen = new Set<string>();
  for (const a of attrs) {
    if (seen.has(a.name)) continue;
    const ok = passes(own?.get(a.name), a.value) || passes(GLOBAL.get(a.name), a.value);
    if (ok && URL_ATTRS.get(tag) === a.name && !allowedUrl(a.value)) continue;
    if (ok) {
      seen.add(a.name);
      out.push({ name: a.name, value: a.value });
    }
  }
  return out;
}

function inputAttrs(attrs: readonly Attr[]): Attr[] | undefined {
  const type = attrs.find((a) => a.name === "type");
  if (type === undefined || type.value.toLowerCase() !== "checkbox") return undefined;
  const out: Attr[] = [{ name: "type", value: "checkbox" }];
  if (attrs.some((a) => a.name === "checked")) out.push({ name: "checked", value: "" });
  out.push({ name: "disabled", value: "" });
  return out;
}

// Rewrites the kept attributes of one element as they are written; only the final pass of prefixUserContent has one.
type Rewrite = (tag: string, attrs: Attr[]) => void;

function writeNode(n: Node, out: string[], rewrite?: Rewrite): void {
  if (n.nodeName === "#text") {
    out.push(escapeHtml((n as DefaultTreeAdapterMap["textNode"]).value));
    return;
  }
  if (n.nodeName === "#comment" || n.nodeName === "#documentType") return;
  const el = n as Element;
  if (el.namespaceURI !== html5.NS.HTML) return; // foreign content (svg, math) goes whole
  const tag = el.tagName;
  if (DROP.has(tag)) return;
  if (tag === "input") {
    const attrs = inputAttrs(el.attrs);
    if (attrs !== undefined) out.push(`<input${attrs.map((a) => (a.value === "" ? ` ${a.name}` : ` ${a.name}="${escapeHtml(a.value)}"`)).join("")}>`);
    return;
  }
  const allowed = ELEMENTS.has(tag);
  const attrs = allowed ? cleanAttrs(tag, el.attrs) : [];
  if (!allowed || (attrs.length === 0 && !WITHOUT_ATTRS.has(tag))) {
    writeChildren(el, out, rewrite);
    return;
  }
  rewrite?.(tag, attrs);
  out.push(`<${tag}${attrs.map((a) => ` ${a.name}="${escapeHtml(a.value)}"`).join("")}>`);
  if (VOID.has(tag)) return;
  // the parser drops a newline that starts a <pre>; write one more so the text survives a second parse
  const first = el.childNodes[0];
  if (tag === "pre" && first?.nodeName === "#text" && (first as DefaultTreeAdapterMap["textNode"]).value.startsWith("\n")) out.push("\n");
  writeChildren(el, out, rewrite);
  out.push(`</${tag}>`);
}

function writeChildren(el: { childNodes: Node[] }, out: string[], rewrite?: Rewrite): void {
  for (const c of el.childNodes) writeNode(c, out, rewrite);
}

function pass(html: string, rewrite?: Rewrite): string {
  const context = defaultTreeAdapter.createElement("body", html5.NS.HTML, []);
  const out: string[] = [];
  writeChildren(parseFragment(context, html, {}), out, rewrite);
  return out.join("");
}

/**
 * The HTML with only what the policy allows, as text that parses back to itself. Unwrapping can change how a
 * parser would nest what remains (a `<p>` that was inside a removed `<button>`), so the pass runs again until its
 * output no longer changes; markup that never settles (it does not happen with real input) is written as text.
 */
export function sanitizeHtml(html: string): string {
  let s = pass(html);
  for (let i = 0; i < 8; i++) {
    const next = pass(s);
    if (next === s) return s;
    s = next;
  }
  return escapeHtml(html);
}

/** What every id from Markdown content starts with (contract 11.1, markdown.md "Ids from the content"). */
export const USER_CONTENT_PREFIX = "user-content-";

// Go's strings.Fields: unicode.IsSpace, which, unlike \s, does not split at U+FEFF.
const FIELDS = /[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/;

function prefixAttrs(tag: string, attrs: Attr[]): void {
  for (const a of attrs) {
    if (a.name === "id" || a.name === "name") {
      // rules 1 and 2: every kept id and name, once per rendering, even one that already starts with the prefix
      a.value = USER_CONTENT_PREFIX + a.value;
    } else if ((a.name === "href" && (tag === "a" || tag === "area")) || (a.name === "usemap" && tag === "img")) {
      // rule 3: a link to a fragment of this page follows the id; anything before the "#", and "#" alone, stay
      if (a.value.length > 1 && a.value.startsWith("#")) a.value = `#${USER_CONTENT_PREFIX}${a.value.slice(1)}`;
    } else if (a.name === "headers" && (tag === "td" || tag === "th")) {
      // rule 3: a cell's headers is a list of ids
      a.value = a.value.split(FIELDS).filter((id) => id !== "").map((id) => USER_CONTENT_PREFIX + id).join(" ");
    }
  }
}

/**
 * Sanitised HTML (the output of {@link sanitizeHtml}) with every id and name the policy kept, and every in-page
 * reference to one, prefixed with {@link USER_CONTENT_PREFIX}, so content cannot take or point at the page's own ids.
 * It runs once, after the sanitiser has settled, never inside it: the sanitiser repeats until its output stops
 * changing, and a prefix added there would be added again on every pass. Its input is a fixed point of the writer,
 * so a tag with nothing to prefix comes out byte for byte as it went in. Markdown uses it; plain sanitising does not.
 */
export function prefixUserContent(sanitised: string): string {
  return pass(sanitised, prefixAttrs);
}

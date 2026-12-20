import { contextKey, escapeHtml, id, raw, refuse, render, type Attrs, type Child, type Html, type RenderContext } from "@seroni/views";

/**
 * The base of the kit (server-rendered UI contract, sections 2 and 3): the icon sprite's URL, class lists, the
 * refusal of an unknown variant, the caller's extra attributes, and catalog messages inside Datastar expressions.
 * Markup and class strings are the specs' (ui-kit/components/*.md), unchanged; a component never merges classes,
 * a caller's `class` comes after the spec's.
 */

/** The icon sprite path the specs and fixtures use; a look puts the served URL under {@link SPRITE_URL}. */
export const DEFAULT_SPRITE_URL = "/icons/lucide-sprite.svg";

/** The render-context key of the served icon sprite's URL. */
export const SPRITE_URL = contextKey<string>("seroni.kit.spriteUrl");

/** The sprite reference of a Lucide icon (`"x"`, `"search"`): `{sprite}#i-{name}`. */
export function iconHref(cx: RenderContext, name: string): string {
  const url = cx.get(SPRITE_URL);
  return `${url === undefined || url === "" ? DEFAULT_SPRITE_URL : url}#i-${name}`;
}

/** Class lists joined with one space, empty ones left out. */
export function cls(...parts: (string | null | undefined | false)[]): string {
  let out = "";
  for (const p of parts) {
    if (!p) continue;
    const t = p.trim();
    if (t !== "") out += out === "" ? t : ` ${t}`;
  }
  return out;
}

/** `v`, or `def` when `v` is empty or absent. */
export function orDefault<T extends string>(v: T | "" | undefined, def: T): T {
  return v === undefined || v === "" ? def : v;
}

function unknown(what: string, v: string): never {
  refuse(`kit: unknown ${what} ${JSON.stringify(v)} (contract section 3 rule 5: an unknown variant or size is refused)`);
}

/** The entry of `table` for `v` (`def` when empty); an unknown value is refused, never replaced by the default. */
export function pick<T extends string>(what: string, table: Readonly<Record<T, string>>, v: T | "" | undefined, def: T): string {
  const k = orDefault(v, def);
  if (!Object.hasOwn(table, k)) unknown(what, k);
  return table[k];
}

/** `v` (`def` when empty), refused unless it is one of `allowed`. */
export function oneOf<T extends string>(what: string, v: T | "" | undefined, def: T, allowed: readonly T[]): T {
  const k = orDefault(v, def);
  if (!allowed.includes(k)) unknown(what, k);
  return k;
}

/**
 * The attributes of an element with the caller's extra ones: a component's own attribute wins when both name it
 * (an HTML parser keeps the first of two, and a component writes its own first), except where the component leaves
 * its own out (`null`, `undefined`, `false`). Names and values are checked when written (contract section 3 rule 2).
 */
export function spread(own: Attrs, extra: Attrs | undefined): Attrs {
  if (extra === undefined) return own;
  const out: Record<string, Attrs[string]> = { ...extra };
  for (const [k, v] of Object.entries(own)) {
    if ((v === null || v === undefined || v === false) && Object.hasOwn(extra, k)) continue;
    out[k] = v;
  }
  return out;
}

/** A number as decimal text without an exponent (progress.md): Go's `strconv.FormatFloat(f, 'f', -1, 64)`. */
export function num(n: number): string {
  if (!Number.isFinite(n)) refuse(`kit: the number ${n} cannot be written`);
  const s = String(n);
  if (!/e/i.test(s)) return s;
  // String() picks an exponent below 1e-6 and from 1e21; the shortest digits are kept, written out in full
  const [mantissa, exp] = s.split(/e/i) as [string, string];
  const neg = mantissa.startsWith("-");
  const digits = mantissa.replace(/^-/, "").replace(".", "");
  const point = mantissa.replace(/^-/, "").indexOf(".");
  const at = (point < 0 ? mantissa.replace(/^-/, "").length : point) + Number(exp);
  const text = at <= 0 ? `0.${"0".repeat(-at)}${digits}` : at >= digits.length ? digits + "0".repeat(at - digits.length) : `${digits.slice(0, at)}.${digits.slice(at)}`;
  return (neg ? "-" : "") + text;
}

/** `s` as a JavaScript single-quoted string literal, for a catalog message inside a Datastar expression. */
export function jsq(s: string): string {
  return `'${s.replace(/[\\'\n\r]/g, (c) => (c === "\\" ? "\\\\" : c === "'" ? "\\'" : c === "\n" ? "\\n" : "\\r"))}'`;
}

/**
 * The JavaScript expression of a catalog message whose placeholder `arg` is the expression `expr`: the message's
 * text as quoted terms joined with `+` around it, empty terms left out (`"Remove {label}"` with `t.textContent` is
 * `'Remove ' + t.textContent`).
 */
export function jsMessage(cx: RenderContext, key: string, arg: string, expr: string): string {
  const parts = cx.messages.t(key, { [arg]: "\u0000" }).split("\u0000");
  const terms: string[] = [];
  parts.forEach((part, i) => {
    if (i > 0) terms.push(expr);
    if (part !== "") terms.push(jsq(part));
  });
  return terms.length === 0 ? "''" : terms.join(" + ");
}

/**
 * A catalog message as markup: the text escaped, each placeholder named in `markup` replaced by that markup, which
 * the kit built from escaped values. A placeholder not named stays text.
 */
export function htmlMessage(cx: RenderContext, key: string, markup: Readonly<Record<string, string>>): Html {
  const args: Record<string, string> = {};
  for (const name of Object.keys(markup)) args[name] = `\u0000${name}\u0000`;
  let text = escapeHtml(cx.messages.t(key, args));
  for (const [name, html] of Object.entries(markup)) text = text.replaceAll(`\u0000${name}\u0000`, html);
  // seroni-lint-ignore raw-html: the message is escaped; the markup is the kit's own, built from escaped values
  return raw(text);
}

/** The Datastar expression that opens the `<dialog>` with this id (dialog.md: Datastar handlers, not commandfor). */
export function showModal(dialogId: string): string {
  return `document.getElementById('${id(dialogId)}').showModal()`;
}

/** Closes the dialog containing the element (close and cancel buttons). */
export const CLOSE_DIALOG = "el.closest('dialog').close()";

/** Closes a full-viewport dialog when its mask is clicked. */
export const LIGHT_DISMISS = "evt.target === el && el.close()";

/** The attributes a trigger needs to open dialog `dialogId`: the click handler and `aria-haspopup`. */
export function openModal(dialogId: string): Attrs {
  return { "data-on:click": showModal(dialogId), "aria-haspopup": "dialog" };
}

/**
 * The submit handler of a form that posts through Datastar (form-dialog.md, confirm-dialog.md): the form's own
 * fields to its own action, no network retries (a POST that reached the server is never sent twice).
 */
export const SUBMIT_FORM = "@post(el.action, {contentType: 'form', retryMaxCount: 0})";

/** Submits a confirm dialog's form and closes the dialog. */
export const SUBMIT_CONFIRM = `${SUBMIT_FORM}; el.closest('dialog').close()`;

/**
 * The trigger expression of a confirm dialog shared by many records (confirm-dialog.md): the trigger's
 * `data-action` (a plain attribute, so a URL never enters the expression) becomes the form's action, then the
 * dialog opens.
 */
export function openConfirm(dialogId: string): string {
  return `const d = document.getElementById('${id(dialogId)}'); d.querySelector('form').action = el.dataset.action; d.showModal()`;
}

/** A slot: markup or text the caller passes; nothing when absent. */
export type Slot = Child;

/**
 * Whether a slot renders to nothing but whitespace (card.md leaves out the region around an empty one): the slot is
 * rendered against the context, as Go renders it to text.
 */
export function blankSlot(cx: RenderContext, s: Slot): boolean {
  return render(s, cx).trim() === "";
}

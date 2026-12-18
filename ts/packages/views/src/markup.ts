import { refuse } from "./html.ts";

// Values that enter Datastar expressions are code (server-rendered UI contract section 3 rule 4): an id, a signal
// name or a path is validated and refused, never escaped into an expression. User data goes into plain
// attributes (data-id) and is read with el.dataset.

const ID = /^[A-Za-z][A-Za-z0-9_-]*$/;
const SIGNAL = /^[A-Za-z][A-Za-z0-9]*$/;
const PATH = /^\/[A-Za-z0-9/_-]*$/;
const RECORD_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Whether an element id may enter an expression: `[A-Za-z][A-Za-z0-9_-]*`. */
export function validId(id: string): boolean {
  return ID.test(id);
}

/** Whether a record id may be shown and sent back: `[A-Za-z0-9_-]{1,64}`. */
export function validRecordId(id: string): boolean {
  return RECORD_ID.test(id);
}

/** An element id for an expression, refused unless {@link validId}. */
export function id(value: string): string {
  if (!ID.test(value)) refuse(`kit: invalid element id ${JSON.stringify(value)} (want [A-Za-z][A-Za-z0-9_-]*)`);
  return value;
}

/** A signal name for an expression, refused unless camelCase `[A-Za-z][A-Za-z0-9]*`. */
export function signal(name: string): string {
  if (!SIGNAL.test(name)) refuse(`kit: invalid signal name ${JSON.stringify(name)} (want camelCase [A-Za-z][A-Za-z0-9]*)`);
  return name;
}

/** A signal's attribute form: kebab-case, a `-` before each capital that follows a lower-case letter or digit, lower-cased. */
export function signalAttr(name: string): string {
  return signal(name)
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase();
}

/** A path for an expression, refused unless `/[A-Za-z0-9/_-]*` and not starting with `//`. */
export function path(p: string): string {
  if (!PATH.test(p) || p.startsWith("//")) refuse(`kit: invalid path ${JSON.stringify(p)} (want /[A-Za-z0-9/_-]*, not starting with //)`);
  return p;
}

const PATH_SEGMENT_KEEP = new Set([..."$&+:=@-_.~"].map((c) => c.charCodeAt(0)));

/**
 * Go `url.PathEscape`: one path segment, the same bytes Go and the other languages write. Letters, digits and
 * `-_.~$&+:=@` are kept; every other UTF-8 byte (`/`, `;`, `,`, `?`, space, `!*'()` among them) is `%XX` in upper
 * case. `encodeURIComponent` differs both ways (it escapes `:` and `@`, and keeps `!*'()`).
 */
export function pathEscape(segment: string): string {
  let out = "";
  for (const b of new TextEncoder().encode(segment.toWellFormed())) {
    const alnum = (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a);
    out += alnum || PATH_SEGMENT_KEEP.has(b) ? String.fromCharCode(b) : `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

/**
 * Whether a path is local (contract section 8 rule 3), for `returnTo`, a redirect and `replaceURL`: it starts with
 * a single `/`, not `//` or `/\`, and has no control character or backslash. A query and a fragment are allowed.
 */
export function isLocalPath(p: string): boolean {
  if (!p.startsWith("/") || p.startsWith("//")) return false;
  for (const ch of p) {
    const c = ch.codePointAt(0) as number;
    if (c < 0x20 || c === 0x7f || ch === "\\") return false;
  }
  return true;
}

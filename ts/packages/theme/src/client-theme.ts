import { tokenValuesProblem, type TokenValues } from "./values.ts";

/**
 * The logo of the shell's sidebar (server-rendered UI contract section 3 rule 3, app-shell contract): an image
 * by URL, else SVG markup shown as an `<img>` data URL, never inline.
 */
export interface Brand {
  /** The logo's accessible name. */
  readonly name?: string;
  /** An image: a local path or an absolute http or https URL. */
  readonly logoUrl?: string;
  /** SVG markup shown as an image, used when `logoUrl` is empty. */
  readonly logoSvg?: string;
  /** The logo's height in CSS pixels; 0 is the kit's default. */
  readonly logoHeight?: number;
}

/**
 * A client's override of the application's theme (contract section 18 rules 9 to 12): token values for the
 * light and the dark mode, and the shell's logo. This is the JSON form a client setting holds:
 * `{"tokens": {"root": {...}, "dark": {...}}, "brand": {"name", "logoUrl", "logoSvg", "logoHeight"}}`.
 */
export interface ClientTheme {
  readonly tokens?: TokenValues;
  readonly brand?: Brand;
}

/** Limits of a client's brand (contract section 18 rule 11). */
export const MAX_BRAND_NAME_CHARACTERS = 100;
export const MAX_BRAND_LOGO_URL = 2048;
export const MAX_BRAND_LOGO_SVG = 32 * 1024;
export const MAX_BRAND_LOGO_HEIGHT = 128;

const utf8Length = (s: string): number => new TextEncoder().encode(s).length;

/**
 * Whether a path is local (server-rendered UI contract section 8 rule 3): it starts with a single `/`, not `//`,
 * and has no control character or backslash. A query and a fragment are allowed.
 */
function isLocalPath(p: string): boolean {
  if (!p.startsWith("/") || p.startsWith("//")) return false;
  for (const ch of p) {
    const c = ch.codePointAt(0) as number;
    if (c < 0x20 || c === 0x7f || ch === "\\") return false;
  }
  return true;
}

/** A `%` that is not followed by two hex digits. */
const BAD_ESCAPE = /%(?![0-9A-Fa-f]{2})/;

/**
 * A logo URL the kit accepts: at most 2048 bytes, no white space or control character, and a local path or an
 * absolute http or https URL with a host and no user information. Absolute URLs follow Go's `net/url`, which
 * the WHATWG parser does not: `//` must follow the scheme, an `@` in the authority refuses, and so does a `%`
 * without two hex digits before the query.
 */
function isBrandUrl(s: string): boolean {
  if (utf8Length(s) > MAX_BRAND_LOGO_URL) return false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c <= 0x20 || c === 0x7f) return false;
  }
  if (isLocalPath(s)) return true;
  const m = /^(https?):\/\/([^/?#]*)([^?#]*)(\?[^#]*)?(#.*)?$/i.exec(s);
  if (m === null) return false;
  const [, , authority = "", path = "", , fragment = ""] = m;
  if (authority === "" || authority.includes("@") || BAD_ESCAPE.test(path) || BAD_ESCAPE.test(fragment)) return false;
  try {
    return new URL(s).hostname !== "";
  } catch {
    return false;
  }
}

/**
 * Why a client's theme is refused, or `undefined` when its tokens pass {@link tokenValuesProblem} and its brand
 * its limits: a name of at most 100 characters; a logo URL that is empty, a local path or an absolute http or
 * https URL; SVG markup of at most 32 KiB that contains `<svg`; a logo height of 0 to 128. The problem never
 * repeats a value. It is a client setting's rule: `setting.withRule(clientThemeProblem)`.
 */
export function clientThemeProblem(t: ClientTheme): string | undefined {
  if (t === null || typeof t !== "object") return "a client theme is an object of tokens and brand";
  const tokens = t.tokens ?? {};
  if (tokens === null || typeof tokens !== "object") return "tokens must be an object of root and dark";
  const p = tokenValuesProblem(tokens);
  if (p !== undefined) return p;
  const b = t.brand ?? {};
  if (b === null || typeof b !== "object") return "brand must be an object";
  const { name = "", logoUrl = "", logoSvg = "", logoHeight = 0 } = b;
  if (typeof name !== "string" || typeof logoUrl !== "string" || typeof logoSvg !== "string" || !Number.isInteger(logoHeight)) {
    return "the brand's name, logoUrl and logoSvg are text and its logoHeight a whole number";
  }
  if ([...name].length > MAX_BRAND_NAME_CHARACTERS) return `the brand name has more than ${MAX_BRAND_NAME_CHARACTERS} characters`;
  if (logoUrl !== "" && !isBrandUrl(logoUrl)) return "the brand logo URL must be a local path or an absolute http or https URL";
  if (logoSvg !== "" && (utf8Length(logoSvg) > MAX_BRAND_LOGO_SVG || !logoSvg.includes("<svg"))) {
    return `the brand logo SVG must contain <svg and have at most ${MAX_BRAND_LOGO_SVG} bytes`;
  }
  if (logoHeight < 0 || logoHeight > MAX_BRAND_LOGO_HEIGHT) return `the brand logo height must be 0 to ${MAX_BRAND_LOGO_HEIGHT}`;
  return undefined;
}

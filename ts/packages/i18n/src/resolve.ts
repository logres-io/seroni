import { DEFAULT_LOCALE, language, normalizeTag } from "./tags.ts";

/** What the resolver reads `Accept-Language` from: a `Request`, or anything with its headers. */
export interface HasHeaders {
  readonly headers: Headers;
}

/** How an application's locale is resolved (i18n contract section 3). */
export interface LocaleResolverOptions<R extends HasHeaders = Request> {
  /** The tags the application ships; `en` is always added. */
  readonly supported: readonly string[];
  /** The user's preference (for a Logres application, the principal's locale), or `undefined` for none. */
  readonly user?: (req: R) => string | undefined;
  /** The tenant's default (the client's default locale), or `undefined` for none. */
  readonly tenant?: (req: R) => string | undefined;
}

/**
 * Resolves a request's locale: the user's preference, the tenant's default, `Accept-Language` by quality, then
 * English, keeping the first that names a language the application supports. The result is always a supported
 * tag: the one equal to the candidate, else the first supported tag of its language.
 */
export class LocaleResolver<R extends HasHeaders = Request> {
  /** The tags the resolver can answer, in the order given, `en` last unless given. */
  readonly supported: readonly string[];
  readonly #user: ((req: R) => string | undefined) | undefined;
  readonly #tenant: ((req: R) => string | undefined) | undefined;

  constructor(opts: LocaleResolverOptions<R>) {
    const sup: string[] = [];
    for (const t of opts.supported) {
      const n = normalizeTag(t);
      if (n !== "" && !sup.includes(n)) sup.push(n);
    }
    if (!sup.includes(DEFAULT_LOCALE)) sup.push(DEFAULT_LOCALE);
    this.supported = sup;
    this.#user = opts.user;
    this.#tenant = opts.tenant;
  }

  /** The supported tag a candidate names (the full tag, then its language), or `undefined` for none. */
  match(candidate: string | undefined): string | undefined {
    const tag = normalizeTag(candidate ?? "");
    if (tag === "") return undefined;
    if (this.supported.includes(tag)) return tag;
    const lang = language(tag);
    return this.supported.find((s) => language(s) === lang);
  }

  /** The request's locale. */
  resolve(req: R): string {
    const user = this.#user === undefined ? undefined : this.match(this.#user(req));
    if (user !== undefined) return user;
    const tenant = this.#tenant === undefined ? undefined : this.match(this.#tenant(req));
    if (tenant !== undefined) return tenant;
    for (const c of parseAcceptLanguage(req.headers.get("Accept-Language") ?? "")) {
      const t = this.match(c);
      if (t !== undefined) return t;
    }
    return DEFAULT_LOCALE;
  }
}

/** RFC 9110 section 12.4.2: `qvalue = ( "0" [ "." 0*3DIGIT ] ) / ( "1" [ "." 0*3("0") ] )`. */
const QUALITY = /^(?:0(?:\.[0-9]{0,3})?|1(?:\.0{0,3})?)$/;

/**
 * The tags of an `Accept-Language` header in quality order, ties in their order. Entries with `q=0`, a quality
 * outside RFC 9110's grammar (0 to 1 with at most three decimals: no sign, exponent, NaN or hex), `*` and
 * malformed tags are left out.
 */
export function parseAcceptLanguage(header: string): string[] {
  const entries: { tag: string; q: number }[] = [];
  for (const part of header.split(",")) {
    const [rawTag = "", ...params] = part.trim().split(";");
    const tag = rawTag.trim();
    if (tag === "" || tag === "*") continue;
    let q = 1;
    for (const p of params) {
      const eq = p.indexOf("=");
      if (eq < 0 || p.slice(0, eq).trim().toLowerCase() !== "q") continue;
      const v = p.slice(eq + 1).trim();
      q = QUALITY.test(v) ? Number(v) : -1;
    }
    const n = normalizeTag(tag);
    if (n === "" || q <= 0) continue;
    entries.push({ tag: n, q });
  }
  // Array.prototype.sort is stable: equal qualities keep the header's order
  return entries.sort((a, b) => b.q - a.q).map((e) => e.tag);
}

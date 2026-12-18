import type { PluralCategory } from "./catalog.ts";

/** The source language: the default, and the fallback of every message. */
export const DEFAULT_LOCALE = "en";

const ALNUM = /^[A-Za-z0-9]+$/;
const DIGIT = /[0-9]/;

/**
 * A BCP 47 tag in canonical case (language lower, script title, region upper); `_` is read as `-`. A tag that
 * is not language(-subtag)* of letters and digits is `""`.
 */
export function normalizeTag(tag: string): string {
  const t = tag.trim().replaceAll("_", "-");
  if (t === "") return "";
  const parts = t.split("-");
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i] as string;
    if (p.length === 0 || p.length > 8 || !ALNUM.test(p)) return "";
    if (i === 0) {
      if (p.length < 2 || p.length > 3 || DIGIT.test(p)) return "";
      parts[i] = p.toLowerCase();
    } else if (p.length === 2 && !DIGIT.test(p)) {
      parts[i] = p.toUpperCase();
    } else if (p.length === 4 && !DIGIT.test(p)) {
      parts[i] = p.slice(0, 1).toUpperCase() + p.slice(1).toLowerCase();
    } else {
      parts[i] = p.toLowerCase();
    }
  }
  return parts.join("-");
}

/** The language subtag of a tag (`af` for `af-ZA`). */
export function language(tag: string): string {
  const dash = tag.indexOf("-");
  return dash < 0 ? tag : tag.slice(0, dash);
}

const DECIMAL = /^[+-]?([0-9]+)(?:\.([0-9]+))?$/;

/**
 * The CLDR cardinal category of a number, given as plain decimal text, in a language (i18n contract section
 * 2): `en` one when the integer part is 1 with no fraction digits, `af` one when n = 1, `zu` one when the
 * integer part is 0 or n = 1. Any other language uses `en`'s rule. Text that is not a decimal is `other`.
 */
export function pluralCategory(lang: string, count: string): PluralCategory {
  const m = DECIMAL.exec(count.trim());
  if (m === null) return "other";
  const integer = (m[1] as string).replace(/^0+/, "") || "0";
  const fraction = m[2] ?? "";
  const isOne = integer === "1" && /^0*$/.test(fraction);
  switch (lang.toLowerCase()) {
    case "af":
      return isOne ? "one" : "other";
    case "zu":
      return integer === "0" || isOne ? "one" : "other";
    default:
      return integer === "1" && fraction === "" ? "one" : "other";
  }
}

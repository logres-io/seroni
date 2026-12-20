import { err, ok, type Result } from "@seroni/core";

/** One argument of a message: a placeholder's value, or (as `count`) the number a plural selects by. */
export type MessageArg = string | number | bigint | { toString(): string } | null | undefined;

/** The named arguments of a message. */
export type MessageArgs = Readonly<Record<string, MessageArg>>;

/** The CLDR plural categories a plural message may name; `other` is required. */
export const PLURAL_CATEGORIES = ["zero", "one", "two", "few", "many", "other"] as const;
export type PluralCategory = (typeof PLURAL_CATEGORIES)[number];

/** One catalog entry: a text, or a plural message keyed by CLDR category. */
export type Message =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "plural"; readonly forms: Readonly<Partial<Record<PluralCategory, string>>> & { readonly other: string } };

/** One language's messages, by key. */
export type Catalog = ReadonlyMap<string, Message>;

/** One source of catalogs, by language tag: the kit's messages are one layer, an application's another. */
export type Layer = ReadonlyMap<string, Catalog>;

const KEY = /^[a-z0-9]+(\.[A-Za-z0-9_-]+)+$/;
const NAME = /^[a-zA-Z][a-zA-Z0-9]*$/;

function isCategory(c: string): c is PluralCategory {
  return (PLURAL_CATEGORIES as readonly string[]).includes(c);
}

/**
 * Reads a catalog file (i18n contract section 2): a JSON object of key to message, a message being a string
 * or a plural object of strings with `other`. A key must be `[a-z0-9]+(\.[A-Za-z0-9_-]+)+`.
 */
export function parseCatalog(json: string): Result<Catalog, string> {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (e) {
    return err(`i18n: the catalog is not JSON: ${(e as Error).message}`);
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return err("i18n: the catalog is not a JSON object");
  const out = new Map<string, Message>();
  for (const key of Object.keys(raw).sort()) {
    if (!KEY.test(key)) return err(`i18n: invalid message key ${JSON.stringify(key)}`);
    const v = (raw as Record<string, unknown>)[key];
    if (typeof v === "string") {
      out.set(key, { kind: "text", text: v });
      continue;
    }
    if (v === null || typeof v !== "object" || Array.isArray(v)) {
      return err(`i18n: message ${JSON.stringify(key)} must be a string or a plural object of strings`);
    }
    const forms: Partial<Record<PluralCategory, string>> = {};
    for (const [cat, text] of Object.entries(v)) {
      if (typeof text !== "string") {
        return err(`i18n: message ${JSON.stringify(key)} must be a string or a plural object of strings`);
      }
      if (!isCategory(cat)) return err(`i18n: message ${JSON.stringify(key)}: ${JSON.stringify(cat)} is not a plural category`);
      forms[cat] = text;
    }
    const other = forms.other;
    if (other === undefined) return err(`i18n: plural message ${JSON.stringify(key)} has no "other"`);
    out.set(key, { kind: "plural", forms: { ...forms, other } });
  }
  return ok(out);
}

/** Writes a finite number as plain decimal text, never in exponent form (`1e21` is `1000000000000000000000`). */
function plainNumber(n: number): string {
  const s = String(n);
  const m = /^(-?)(\d)(?:\.(\d+))?e([+-]\d+)$/.exec(s);
  if (m === null) return s;
  const [, sign, lead, rest = "", exp] = m;
  const digits = `${lead}${rest}`;
  const point = 1 + Number(exp);
  if (point <= 0) return `${sign}0.${"0".repeat(-point)}${digits}`;
  if (point >= digits.length) return `${sign}${digits}${"0".repeat(point - digits.length)}`;
  return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
}

/** The text of an argument: numbers as plain decimal text, `null`/`undefined` as nothing, anything else by `String`. */
export function argText(v: MessageArg): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "number") return Number.isFinite(v) ? plainNumber(v) : String(v);
  return String(v);
}

/**
 * Replaces `{name}` with the argument's text (i18n contract section 2). An argument that is not given leaves
 * the placeholder as it is; `{{` and `}}` are a literal brace; nothing else is syntax.
 */
export function format(text: string, args: MessageArgs = {}): string {
  if (!text.includes("{") && !text.includes("}")) return text;
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text.startsWith("{{", i)) {
      out += "{";
      i += 2;
    } else if (text.startsWith("}}", i)) {
      out += "}";
      i += 2;
    } else if (text[i] === "{") {
      const end = text.indexOf("}", i);
      const name = end > i ? text.slice(i + 1, end) : "";
      if (end > i && NAME.test(name)) {
        out += Object.hasOwn(args, name) ? argText(args[name]) : text.slice(i, end + 1);
        i = end + 1;
      } else {
        out += "{";
        i++;
      }
    } else {
      out += text[i];
      i++;
    }
  }
  return out;
}

/** The names of a text's placeholders, sorted, without repeats (`{{` and `}}` are not placeholders). */
export function placeholders(text: string): string[] {
  const names = new Set<string>();
  let i = 0;
  while (i < text.length) {
    if (text.startsWith("{{", i) || text.startsWith("}}", i)) {
      i += 2;
    } else if (text[i] === "{") {
      const end = text.indexOf("}", i);
      const name = end > i ? text.slice(i + 1, end) : "";
      if (end > i && NAME.test(name)) {
        names.add(name);
        i = end + 1;
      } else {
        i++;
      }
    } else {
      i++;
    }
  }
  return [...names].sort();
}

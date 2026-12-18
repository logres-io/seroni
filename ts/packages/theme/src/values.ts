import { TokenKind, isModeKind, lookupToken } from "./tokens.ts";

/**
 * A client's override of token values (server-rendered UI contract section 18 rule 9): `root` holds the values
 * set on `:root` (the light value of a mode token, the value of any other), `dark` those set on `.dark` (mode
 * tokens only). Names carry their `--`. This is the JSON form a client setting holds.
 */
export interface TokenValues {
  readonly root?: Readonly<Record<string, string>>;
  readonly dark?: Readonly<Record<string, string>>;
}

/** The longest value a client's override may give a token. */
export const MAX_VALUE_LENGTH = 200;

const utf8Length = (s: string): number => new TextEncoder().encode(s).length;

/** The names of a map of values, sorted; `undefined` when it is not a plain object of strings. */
function names(m: unknown): string[] | undefined {
  if (m === undefined) return [];
  if (m === null || typeof m !== "object" || Array.isArray(m)) return undefined;
  const keys = Object.keys(m);
  if (keys.some((k) => typeof (m as Record<string, unknown>)[k] !== "string")) return undefined;
  return keys.sort();
}

/** Whether the override sets no token. */
export function tokenValuesEmpty(v: TokenValues): boolean {
  return Object.keys(v.root ?? {}).length === 0 && Object.keys(v.dark ?? {}).length === 0;
}

/**
 * Why a client's override is refused (contract section 18 rule 11), or `undefined` when every name is a listed
 * token, every value passes the strict grammar of its kind, a mode token set in `root` is also set in `dark`,
 * and `dark` has mode tokens only. The problem names the token but never repeats the value. One problem refuses
 * the whole override.
 */
export function tokenValuesProblem(v: TokenValues): string | undefined {
  const rootNames = names(v.root);
  const darkNames = names(v.dark);
  if (rootNames === undefined || darkNames === undefined) return "root and dark must each map token names to text values";
  const root = v.root ?? {};
  const dark = v.dark ?? {};
  for (const name of rootNames) {
    const t = lookupToken(name);
    if (t === undefined) return `${JSON.stringify(name)} is not a design token`;
    const p = checkTokenValue(name, root[name] as string);
    if (p !== undefined) return p;
    if (isModeKind(t.kind) && !Object.hasOwn(dark, name)) return `${name} is set for the light mode but not for the dark one`;
  }
  for (const name of darkNames) {
    const t = lookupToken(name);
    if (t === undefined) return `${JSON.stringify(name)} is not a design token`;
    if (!isModeKind(t.kind)) return `${name} does not change with the mode: set it in root only`;
    const p = checkTokenValue(name, dark[name] as string);
    if (p !== undefined) return p;
  }
  return undefined;
}

/**
 * The override's stylesheet: `:root{...}` with the `root` values and `.dark{...}` with the `dark` ones, each
 * declaration `name:value`, sorted by name and joined by `;`, each rule on its own line and left out when empty
 * (`""` for an empty override). It throws for an override {@link tokenValuesProblem} refuses, so an unchecked
 * value never becomes CSS.
 */
export function tokenValuesCss(v: TokenValues): string {
  const p = tokenValuesProblem(v);
  if (p !== undefined) throw new Error(`theme: the CSS of an override that is refused: ${p}`);
  const rule = (selector: string, m: Readonly<Record<string, string>> | undefined): string => {
    const keys = Object.keys(m ?? {}).sort();
    return keys.length === 0 ? "" : `${selector}{${keys.map((k) => `${k}:${(m ?? {})[k]}`).join(";")}}\n`;
  };
  return rule(":root", v.root) + rule(".dark", v.dark);
}

/**
 * Why a value is refused for the named token, by the strict grammar of its kind (contract section 18 rule 11),
 * or `undefined` when it passes. The problem names the token, never the value.
 */
export function checkTokenValue(name: string, value: string): string | undefined {
  const t = lookupToken(name);
  if (t === undefined) return `${JSON.stringify(name)} is not a design token`;
  if (value === "" || utf8Length(value) > MAX_VALUE_LENGTH) return `the value of ${name} must have 1 to ${MAX_VALUE_LENGTH} characters`;
  if (!/^[\x20-\x7e]*$/.test(value)) return `the value of ${name} may only have printable ASCII characters`;
  let good: boolean;
  switch (t.kind) {
    case TokenKind.COLOR:
      good = isColor(value);
      break;
    case TokenKind.BACKGROUND:
      good = isColor(value) || isGradient(value);
      break;
    case TokenKind.SHADOW:
      good = isShadow(value);
      break;
    case TokenKind.LENGTH:
      good = isLength(value);
      break;
    case TokenKind.NUMBER:
      good = isNumber(value);
      break;
    case TokenKind.FONT:
      good = isFont(value);
      break;
  }
  return good ? undefined : `the value of ${name} is not a ${t.kind} the kit accepts`;
}

const HEX_COLOR = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const COLOR_FUNC = /^(rgb|rgba|hsl|hsla|oklch|oklab|lab|lch)\(([^()]*)\)$/;
const COMPONENT = /^(none|[+-]?(\d+(\.\d+)?|\.\d+)(%|deg|rad|grad|turn)?)$/;
const LENGTH = /^(0|(\d+(\.\d+)?|\.\d+)(px|rem|em))$/;
const SIGNED_LENGTH = /^(0|-?(\d+(\.\d+)?|\.\d+)(px|rem|em))$/;
const NUMBER = /^(\d+(\.\d+)?|\.\d+)$/;
const ANGLE = /^[+-]?(\d+(\.\d+)?|\.\d+)deg$/;
const SIDE = /^to (left|right|top|bottom)( (left|right|top|bottom))?$/;
const PERCENT = /^(\d+(\.\d+)?|\.\d+)%$/;
const QUOTED_FAMILY = /^"[A-Za-z0-9 _-]{1,64}"$/;
const WORDS_FAMILY = /^[A-Za-z][A-Za-z0-9-]*( [A-Za-z][A-Za-z0-9-]*){0,3}$/;
const GRADIENT = /^linear-gradient\((.*)\)$/;

/** A colour function's arguments, split on spaces and commas. */
const fields = (s: string): string[] => s.split(/[ ,]/).filter((f) => f !== "");

function isColor(v: string): boolean {
  if (v === "transparent" || HEX_COLOR.test(v)) return true;
  const m = COLOR_FUNC.exec(v);
  if (m === null) return false;
  const inner = m[2] as string;
  let parts: string[];
  const slash = inner.indexOf("/");
  if (slash >= 0) {
    parts = fields(inner.slice(0, slash));
    const alpha = fields(inner.slice(slash + 1));
    if (parts.length !== 3 || alpha.length !== 1) return false;
    parts.push(...alpha);
  } else {
    parts = fields(inner);
    if (parts.length !== 3 && parts.length !== 4) return false;
  }
  return parts.every((p) => COMPONENT.test(p));
}

/** Splits on `sep` outside parentheses; `undefined` when the parentheses do not balance. */
function splitTop(s: string, sep: string): string[] | undefined {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth < 0) return undefined;
    } else if (c === sep && depth === 0) {
      out.push(s.slice(start, i));
      start = i + 1;
    }
  }
  if (depth !== 0) return undefined;
  out.push(s.slice(start));
  return out;
}

function isGradient(v: string): boolean {
  const m = GRADIENT.exec(v);
  if (m === null) return false;
  const parts = splitTop(m[1] as string, ",");
  if (parts === undefined || parts.length < 3 || parts.length > 6) return false;
  const dir = (parts[0] as string).trim();
  if (!ANGLE.test(dir) && !SIDE.test(dir)) return false;
  return parts.slice(1).every((raw) => {
    const stop = raw.trim();
    if (isColor(stop)) return true;
    const i = stop.lastIndexOf(" ");
    return i >= 0 && PERCENT.test(stop.slice(i + 1)) && isColor(stop.slice(0, i));
  });
}

function isShadow(v: string): boolean {
  if (v === "none") return true;
  const shadows = splitTop(v, ",");
  if (shadows === undefined || shadows.length > 4) return false;
  return shadows.every((sh) => {
    let words = splitTop(sh.trim(), " ");
    if (words === undefined || words.length === 0) return false;
    if (words[0] === "inset") words = words.slice(1);
    // the colour is last; spaces inside its parentheses stayed with it
    if (words.length < 3 || words.length > 5 || !isColor(words[words.length - 1] as string)) return false;
    return words.slice(0, -1).every((w) => SIGNED_LENGTH.test(w));
  });
}

function isLength(v: string): boolean {
  return LENGTH.test(v) && Number(v.replace(/[pxrem]+$/, "")) < 10000;
}

function isNumber(v: string): boolean {
  return NUMBER.test(v) && Number(v) < 100;
}

function isFont(v: string): boolean {
  const families = v.split(",");
  if (families.length > 8) return false;
  return families.every((f, i) => {
    const fam = i > 0 && f.startsWith(" ") ? f.slice(1) : f;
    return QUOTED_FAMILY.test(fam) || WORDS_FAMILY.test(fam);
  });
}

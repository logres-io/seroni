import { readFileSync } from "node:fs";

/** What a token's value is (server-rendered UI contract section 18 rule 3). */
export const TokenKind = {
  COLOR: "color",
  /** A colour or a linear gradient. */
  BACKGROUND: "background",
  /** A box shadow, or none. */
  SHADOW: "shadow",
  /** A non-negative length in px, rem or em. */
  LENGTH: "length",
  /** A line height. */
  NUMBER: "number",
  /** A font-family list. */
  FONT: "font",
} as const;
export type TokenKind = (typeof TokenKind)[keyof typeof TokenKind];

/** One design token of the list (`ui-kit/theme/tokens.json`). */
export interface Token {
  /** The custom property's name, with its leading `--`. */
  readonly name: string;
  readonly kind: TokenKind;
  /** Where the documentation lists it: semantic, components, shell, charts, shadows, shape, type, spacing or focus. */
  readonly group: string;
}

/** Whether a token of this kind has a light and a dark value (colour, background and shadow). */
export function isModeKind(kind: TokenKind): boolean {
  return kind === TokenKind.COLOR || kind === TokenKind.BACKGROUND || kind === TokenKind.SHADOW;
}

let list: { tokens: readonly Token[]; byName: ReadonlyMap<string, Token> } | undefined;

function load(): { tokens: readonly Token[]; byName: ReadonlyMap<string, Token> } {
  if (list !== undefined) return list;
  // src/tokens.json is a byte copy of ui-kit/theme/tokens.json, read the same from src/ and dist/
  const doc = JSON.parse(readFileSync(new URL("../src/tokens.json", import.meta.url), "utf8")) as { tokens: Token[] };
  const tokens = doc.tokens.map((t) => Object.freeze({ name: t.name, kind: t.kind, group: t.group }));
  list = { tokens: Object.freeze(tokens), byName: new Map(tokens.map((t) => [t.name, t])) };
  return list;
}

/** Every token, in the order of the documentation. */
export function tokens(): readonly Token[] {
  return load().tokens;
}

/** The token with the name (with its `--`), or `undefined` when it is not listed. */
export function lookupToken(name: string): Token | undefined {
  return load().byName.get(name);
}

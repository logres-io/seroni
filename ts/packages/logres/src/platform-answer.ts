import { err, ok, parseJsonNoDuplicateKeys, type Result } from "@seroni/core";
import { indentJson, itemTexts, memberText } from "./json-text.ts";

/**
 * Reads named fields of a platform answer. A field the platform adds is never copied, a missing or
 * null one is the empty value, and one of the wrong type fails the whole read.
 */
export interface AnswerReader {
  str(key: string): string;
  /** `{ [key]: text }`, or nothing when the platform sent no text or a blank one. */
  opt<K extends string>(key: K): { readonly [P in K]?: string };
  bool(key: string): boolean;
  int(key: string): number;
  optInt(key: string): number | undefined;
  strings(key: string): readonly string[];
  list<T>(key: string, read: (item: AnswerReader) => T): readonly T[];
  /** The items of an answer that is itself a list. */
  items<T>(read: (item: AnswerReader) => T): readonly T[];
  /** A JSON value as indented text, its numbers and strings as written: empty for none or null, a string as itself. */
  jsonText(key: string): string;
}

class Reader implements AnswerReader {
  readonly #value: unknown;
  /** The value's own text; asked for only by `jsonText`. */
  readonly #text: () => string;
  readonly #bad: () => void;

  constructor(value: unknown, text: () => string, bad: () => void) {
    this.#value = value;
    this.#text = text;
    this.#bad = bad;
  }

  #field(key: string): unknown {
    const v = this.#value;
    if (v === null) return undefined;
    if (typeof v !== "object" || Array.isArray(v)) {
      this.#bad();
      return undefined;
    }
    return Object.hasOwn(v, key) ? (v as Record<string, unknown>)[key] : undefined;
  }

  #typed<T>(v: unknown, is: (v: unknown) => boolean, empty: T): T {
    if (v === undefined || v === null) return empty;
    if (is(v)) return v as T;
    this.#bad();
    return empty;
  }

  str(key: string): string {
    return this.#typed(this.#field(key), (v) => typeof v === "string", "");
  }
  opt<K extends string>(key: K): { readonly [P in K]?: string } {
    const text = this.str(key);
    return (text.trim() === "" ? {} : { [key]: text }) as { readonly [P in K]?: string };
  }
  bool(key: string): boolean {
    return this.#typed(this.#field(key), (v) => typeof v === "boolean", false);
  }
  int(key: string): number {
    return this.#typed(this.#field(key), Number.isSafeInteger, 0);
  }
  optInt(key: string): number | undefined {
    return this.#typed<number | undefined>(this.#field(key), Number.isSafeInteger, undefined);
  }
  strings(key: string): readonly string[] {
    return this.#typed<readonly (string | null)[]>(
      this.#field(key),
      (v) => Array.isArray(v) && v.every((x) => x === null || typeof x === "string"),
      [],
    ).map((x) => x ?? "");
  }
  list<T>(key: string, read: (item: AnswerReader) => T): readonly T[] {
    return this.#each(this.#field(key), () => memberText(this.#text(), key), read);
  }
  items<T>(read: (item: AnswerReader) => T): readonly T[] {
    return this.#each(this.#value, this.#text, read);
  }
  #each<T>(value: unknown, text: () => string, read: (item: AnswerReader) => T): readonly T[] {
    let texts: readonly string[] | undefined;
    const item = (i: number) => (): string => (texts ??= itemTexts(text()))[i] ?? "";
    return this.#typed<readonly unknown[]>(value, Array.isArray, []).map((x, i) =>
      read(new Reader(x, item(i), this.#bad)),
    );
  }
  jsonText(key: string): string {
    const v = this.#field(key);
    if (v === undefined || v === null) return "";
    return typeof v === "string" ? v : indentJson(memberText(this.#text(), key));
  }
}

const UNREADABLE = "the platform answered with something the module cannot read";

/**
 * Reads the text of an answer; `null` is an answer without a body. What failed is not named, because
 * the text can hold personal data.
 */
export function readAnswer<T>(text: string | null, read: (a: AnswerReader) => T): Result<T, string> {
  const parsed = text === null ? err(UNREADABLE) : parseJsonNoDuplicateKeys(text);
  if (text === null || !parsed.ok) return err(UNREADABLE);
  let bad = false;
  const out = read(
    new Reader(
      parsed.value,
      () => text,
      () => {
        bad = true;
      },
    ),
  );
  return bad ? err(UNREADABLE) : ok(out);
}

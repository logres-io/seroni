import type { Result } from "@seroni/core";
import { err, ok } from "@seroni/core";

/**
 * Reads named fields of a platform answer. A field the platform adds is never copied, a missing or
 * null one is the empty value, and one of the wrong type fails the whole read.
 */
export interface AnswerReader {
  str(key: string): string;
  bool(key: string): boolean;
  int(key: string): number;
  optInt(key: string): number | undefined;
  strings(key: string): readonly string[];
  list<T>(key: string, read: (item: AnswerReader) => T): readonly T[];
  /** The items of an answer that is itself a list. */
  items<T>(read: (item: AnswerReader) => T): readonly T[];
  /** A JSON value as indented text: empty for none or null, a string as itself. */
  jsonText(key: string): string;
}

class Reader implements AnswerReader {
  readonly #value: unknown;
  readonly #bad: () => void;

  constructor(value: unknown, bad: () => void) {
    this.#value = value;
    this.#bad = bad;
  }

  #field(key: string): unknown {
    const v = this.#value;
    if (v === null || typeof v !== "object" || Array.isArray(v)) {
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
    return this.#typed<readonly string[]>(
      this.#field(key),
      (v) => Array.isArray(v) && v.every((x) => typeof x === "string"),
      [],
    );
  }
  list<T>(key: string, read: (item: AnswerReader) => T): readonly T[] {
    return this.#each(this.#field(key), read);
  }
  items<T>(read: (item: AnswerReader) => T): readonly T[] {
    return this.#each(this.#value, read);
  }
  #each<T>(value: unknown, read: (item: AnswerReader) => T): readonly T[] {
    return this.#typed<readonly unknown[]>(value, Array.isArray, []).map((x) => read(new Reader(x, this.#bad)));
  }
  jsonText(key: string): string {
    const v = this.#field(key);
    if (v === undefined || v === null) return "";
    return typeof v === "string" ? v : JSON.stringify(v, null, 2);
  }
}

/** Reads an answer; what failed is not named, because the text of an answer can hold personal data. */
export function readAnswer<T>(value: unknown, read: (a: AnswerReader) => T): Result<T, string> {
  let bad = false;
  const out = read(
    new Reader(value, () => {
      bad = true;
    }),
  );
  return bad ? err("the platform answered with something the module cannot read") : ok(out);
}

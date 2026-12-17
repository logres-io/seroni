import { createHash, timingSafeEqual } from "node:crypto";

/**
 * Fixed redaction text emitted by every string, inspect, and formatting path for
 * {@link ProtectedValue} (`docs/contracts/data-protection.md` §§5, 16, 17).
 */
export const REDACTED = "Protected[****]";

const NOT_SERIALISABLE_MESSAGE =
  "protect: a ProtectedValue is not serialisable; call reveal() where the plaintext is needed, after the permission check";

/**
 * Checks whether a JS UTF-16 string is well-formed Unicode text (no lone/unpaired surrogates),
 * matching Go's `utf8.ValidString` and Java's UTF-8 encoder check (`docs/contracts/data-protection.md` §3).
 */
export function isWellFormedText(value: string): boolean {
  return value.isWellFormed();
}

/**
 * Plaintext of a protected field while held in memory (`docs/contracts/data-protection.md` §5).
 *
 * - Stored in a private `#value` field so `Object.keys`, `Object.entries`, and spread never expose it.
 * - `toString()`, `valueOf()`, `[Symbol.toPrimitive]()`, and `[Symbol.for("nodejs.util.inspect.custom")]()`
 *   always return {@link REDACTED} (`"Protected[****]"`).
 * - `toJSON()` always throws so `JSON.stringify` refuses to serialise a protected value by accident.
 * - `equals()` compares SHA-256 digests in constant time so neither content nor length leaks via timing.
 * - Plaintext is extracted solely via {@link reveal}, after checking permissions.
 */
export class ProtectedValue {
  readonly #value: string;

  constructor(plaintext: string) {
    this.#value = plaintext;
    Object.freeze(this);
  }

  static of(plaintext: string): ProtectedValue {
    return new ProtectedValue(plaintext);
  }

  /**
   * Returns the plaintext string.
   *
   * Never log, trace, emit in an error message, or copy into an event or audit row.
   */
  reveal(): string {
    return this.#value;
  }

  /** Reports whether the wrapped plaintext is the empty string. */
  isEmpty(): boolean {
    return this.#value.length === 0;
  }

  /**
   * Constant-time equality comparison over SHA-256 digests so neither content nor length
   * leaks via timing (`docs/contracts/data-protection.md` §5).
   */
  equals(other: ProtectedValue): boolean {
    const a = createHash("sha256").update(this.#value, "utf8").digest();
    const b = createHash("sha256").update(other.#value, "utf8").digest();
    return timingSafeEqual(a, b);
  }

  toString(): string {
    return REDACTED;
  }

  valueOf(): string {
    return REDACTED;
  }

  [Symbol.toPrimitive](): string {
    return REDACTED;
  }

  /**
   * Always throws: a protected value refuses JSON serialisation so it cannot be leaked into an
   * HTTP response, log line, or event by accident.
   */
  toJSON(): never {
    throw new Error(NOT_SERIALISABLE_MESSAGE);
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return REDACTED;
  }
}

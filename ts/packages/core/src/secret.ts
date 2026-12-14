import type { CryptoPort } from "./ports.ts";
import { nodeCrypto } from "./ports.ts";

/**
 * Wraps a sensitive value in a private field.
 * `toString()` and `toJSON()` always return `"[REDACTED]"`.
 * `matches()` compares SHA-256 digests in constant time via the CryptoPort.
 */
export class Secret {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
  }

  static of(value: string): Secret {
    return new Secret(value);
  }

  reveal(): string {
    return this.#value;
  }

  isEmpty(): boolean {
    return this.#value.length === 0;
  }

  matches(candidate: string, cryptoPort: CryptoPort = nodeCrypto()): boolean {
    const a = cryptoPort.sha256Bytes(this.#value);
    const b = cryptoPort.sha256Bytes(candidate);
    return cryptoPort.timingSafeEqual(a, b);
  }

  toString(): string {
    return "[REDACTED]";
  }

  toJSON(): string {
    return "[REDACTED]";
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return "Secret([REDACTED])";
  }
}

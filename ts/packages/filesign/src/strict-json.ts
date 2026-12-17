import { err, ok, type Result } from "@seroni/core";
import { VerificationReason, verificationError, type VerificationError } from "./types.ts";

const MAX_PAYLOAD_JSON_DEPTH = 32;

const PAYLOAD_CANONICAL_KEYS = new Set([
  "version",
  "issuer",
  "issuedAt",
  "clientId",
  "purpose",
  "files",
  "metadata",
]);

const FILE_DIGEST_CANONICAL_KEYS = new Set([
  "path",
  "sha256",
  "sha512",
  "sizeBytes",
  "contentType",
]);

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

class JsonValidator {
  readonly #text: string;
  #pos = 0;

  constructor(text: string) {
    this.#text = text;
  }

  validateRoot(): Result<void, VerificationError> {
    this.#skipWs();
    if (this.#peek() !== "{") {
      return err(
        verificationError(VerificationReason.MALFORMED, "payload JSON must be an object"),
      );
    }
    const objRes = this.#parseObject(0, PAYLOAD_CANONICAL_KEYS, true);
    if (!objRes.ok) return objRes;
    this.#skipWs();
    if (this.#pos !== this.#text.length) {
      return err(
        verificationError(VerificationReason.MALFORMED, "trailing data in payload JSON"),
      );
    }
    return ok(undefined);
  }

  #peek(): string {
    return this.#pos < this.#text.length ? this.#text[this.#pos]! : "";
  }

  #skipWs(): void {
    while (this.#pos < this.#text.length) {
      const c = this.#text.charCodeAt(this.#pos);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) {
        this.#pos++;
      } else {
        break;
      }
    }
  }

  #parseObject(
    depth: number,
    canonicalKeys: ReadonlySet<string> | null,
    isRoot: boolean,
  ): Result<void, VerificationError> {
    if (depth > MAX_PAYLOAD_JSON_DEPTH) {
      return err(
        verificationError(VerificationReason.MALFORMED, "payload JSON nesting depth exceeded"),
      );
    }
    // consume '{'
    this.#pos++;
    this.#skipWs();

    const seen = new Set<string>();
    if (this.#peek() === "}") {
      this.#pos++;
      return ok(undefined);
    }

    while (true) {
      this.#skipWs();
      if (this.#peek() !== '"') {
        return err(
          verificationError(VerificationReason.MALFORMED, "expected string key in payload JSON"),
        );
      }
      const keyRes = this.#parseString();
      if (!keyRes.ok) return keyRes;
      const key = keyRes.value;

      if (seen.has(key)) {
        return err(
          verificationError(
            VerificationReason.MALFORMED,
            `duplicate JSON key "${key}" in payload`,
          ),
        );
      }
      seen.add(key);

      if (canonicalKeys !== null && !canonicalKeys.has(key)) {
        const lower = key.toLowerCase();
        for (const canon of canonicalKeys) {
          if (canon.toLowerCase() === lower) {
            return err(
              verificationError(
                VerificationReason.MALFORMED,
                `non-canonical key casing "${key}" in payload (expected "${canon}")`,
              ),
            );
          }
        }
      }

      this.#skipWs();
      if (this.#peek() !== ":") {
        return err(
          verificationError(VerificationReason.MALFORMED, "expected ':' in payload JSON object"),
        );
      }
      this.#pos++;

      const childKeys = isRoot && key === "files" ? FILE_DIGEST_CANONICAL_KEYS : null;
      const valRes = this.#parseValue(depth + 1, childKeys);
      if (!valRes.ok) return valRes;

      this.#skipWs();
      const next = this.#peek();
      if (next === ",") {
        this.#pos++;
        continue;
      }
      if (next === "}") {
        this.#pos++;
        return ok(undefined);
      }
      return err(
        verificationError(
          VerificationReason.MALFORMED,
          "expected ',' or '}' in payload JSON object",
        ),
      );
    }
  }

  #parseArray(
    depth: number,
    elemCanonicalKeys: ReadonlySet<string> | null,
  ): Result<void, VerificationError> {
    if (depth > MAX_PAYLOAD_JSON_DEPTH) {
      return err(
        verificationError(VerificationReason.MALFORMED, "payload JSON nesting depth exceeded"),
      );
    }
    this.#pos++; // '['
    this.#skipWs();
    if (this.#peek() === "]") {
      this.#pos++;
      return ok(undefined);
    }
    while (true) {
      this.#skipWs();
      if (elemCanonicalKeys !== null) {
        if (this.#peek() !== "{") {
          return err(
            verificationError(
              VerificationReason.MALFORMED,
              "expected object element in payload files array",
            ),
          );
        }
        const elemRes = this.#parseObject(depth + 1, elemCanonicalKeys, false);
        if (!elemRes.ok) return elemRes;
      } else {
        const elemRes = this.#parseValue(depth + 1, null);
        if (!elemRes.ok) return elemRes;
      }
      this.#skipWs();
      const next = this.#peek();
      if (next === ",") {
        this.#pos++;
        continue;
      }
      if (next === "]") {
        this.#pos++;
        return ok(undefined);
      }
      return err(
        verificationError(
          VerificationReason.MALFORMED,
          "expected ',' or ']' in payload JSON array",
        ),
      );
    }
  }

  #parseValue(
    depth: number,
    arrayElemKeys: ReadonlySet<string> | null,
  ): Result<void, VerificationError> {
    if (depth > MAX_PAYLOAD_JSON_DEPTH) {
      return err(
        verificationError(VerificationReason.MALFORMED, "payload JSON nesting depth exceeded"),
      );
    }
    this.#skipWs();
    const ch = this.#peek();
    if (ch === "{") {
      return this.#parseObject(depth, null, false);
    }
    if (ch === "[") {
      return this.#parseArray(depth, arrayElemKeys);
    }
    if (ch === '"') {
      const s = this.#parseString();
      return s.ok ? ok(undefined) : s;
    }
    if (ch === "t") {
      if (this.#text.startsWith("true", this.#pos)) {
        this.#pos += 4;
        return ok(undefined);
      }
      return err(verificationError(VerificationReason.MALFORMED, "invalid token in payload JSON"));
    }
    if (ch === "f") {
      if (this.#text.startsWith("false", this.#pos)) {
        this.#pos += 5;
        return ok(undefined);
      }
      return err(verificationError(VerificationReason.MALFORMED, "invalid token in payload JSON"));
    }
    if (ch === "n") {
      if (this.#text.startsWith("null", this.#pos)) {
        this.#pos += 4;
        return ok(undefined);
      }
      return err(verificationError(VerificationReason.MALFORMED, "invalid token in payload JSON"));
    }
    if (ch === "-" || (ch >= "0" && ch <= "9")) {
      return this.#parseNumber();
    }
    return err(
      verificationError(VerificationReason.MALFORMED, "unexpected token in payload JSON"),
    );
  }

  #parseString(): Result<string, VerificationError> {
    const start = this.#pos;
    this.#pos++; // '"'
    while (this.#pos < this.#text.length) {
      const c = this.#text.charCodeAt(this.#pos);
      if (c === 0x22) {
        // '"'
        this.#pos++;
        try {
          const decoded = JSON.parse(this.#text.slice(start, this.#pos)) as string;
          return ok(decoded);
        } catch {
          return err(
            verificationError(VerificationReason.MALFORMED, "invalid string escape in payload JSON"),
          );
        }
      }
      if (c === 0x5c) {
        // '\'
        this.#pos += 2;
        continue;
      }
      if (c < 0x20) {
        return err(
          verificationError(VerificationReason.MALFORMED, "unescaped control character in JSON"),
        );
      }
      this.#pos++;
    }
    return err(verificationError(VerificationReason.MALFORMED, "unterminated string in payload JSON"));
  }

  #parseNumber(): Result<void, VerificationError> {
    const start = this.#pos;
    if (this.#peek() === "-") this.#pos++;
    if (this.#peek() === "0") {
      this.#pos++;
    } else if (this.#peek() >= "1" && this.#peek() <= "9") {
      while (this.#peek() >= "0" && this.#peek() <= "9") this.#pos++;
    } else {
      return err(verificationError(VerificationReason.MALFORMED, "invalid number in payload JSON"));
    }
    if (this.#peek() === ".") {
      this.#pos++;
      if (!(this.#peek() >= "0" && this.#peek() <= "9")) {
        return err(
          verificationError(VerificationReason.MALFORMED, "invalid fraction in payload JSON"),
        );
      }
      while (this.#peek() >= "0" && this.#peek() <= "9") this.#pos++;
    }
    if (this.#peek() === "e" || this.#peek() === "E") {
      this.#pos++;
      if (this.#peek() === "+" || this.#peek() === "-") this.#pos++;
      if (!(this.#peek() >= "0" && this.#peek() <= "9")) {
        return err(
          verificationError(VerificationReason.MALFORMED, "invalid exponent in payload JSON"),
        );
      }
      while (this.#peek() >= "0" && this.#peek() <= "9") this.#pos++;
    }
    if (this.#pos === start) {
      return err(verificationError(VerificationReason.MALFORMED, "invalid number in payload JSON"));
    }
    return ok(undefined);
  }
}

/**
 * Strictly validates and parses canonical payload JSON bytes, rejecting duplicate keys,
 * non-canonical casing variants of schema keys, excessive nesting, invalid UTF-8, and trailing data.
 */
export function parsePayloadJsonStrict(
  bytes: Uint8Array,
): Result<Record<string, unknown>, VerificationError> {
  let text: string;
  try {
    text = UTF8_DECODER.decode(bytes);
  } catch {
    return err(verificationError(VerificationReason.MALFORMED, "payload is not valid UTF-8"));
  }
  const validator = new JsonValidator(text);
  const vRes = validator.validateRoot();
  if (!vRes.ok) return vRes;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return err(
        verificationError(VerificationReason.MALFORMED, "payload JSON must be an object"),
      );
    }
    return ok(parsed as Record<string, unknown>);
  } catch (e) {
    return err(
      verificationError(
        VerificationReason.MALFORMED,
        `invalid payload JSON: ${e instanceof Error ? e.message : String(e)}`,
      ),
    );
  }
}

import { err, ok, type Result } from "@seroni/core";

const MAX_JSON_DEPTH = 128;

function isWs(ch: number): boolean {
  return ch === 0x20 || ch === 0x09 || ch === 0x0d || ch === 0x0a;
}

function skipWs(text: string, pos: number): number {
  let i = pos;
  while (i < text.length && isWs(text.charCodeAt(i))) {
    i++;
  }
  return i;
}

function scanString(text: string, start: number): Result<number, string> {
  if (text.charCodeAt(start) !== 0x22) {
    return err(`expected '"' at offset ${start}`);
  }
  let i = start + 1;
  while (i < text.length) {
    const ch = text.charCodeAt(i);
    if (ch === 0x22) {
      return ok(i + 1);
    }
    if (ch < 0x20) {
      return err(`unescaped control character in JSON string at offset ${i}`);
    }
    if (ch === 0x5c) {
      i++;
      if (i >= text.length) {
        return err("unterminated escape sequence in JSON string");
      }
      const esc = text.charCodeAt(i);
      if (
        esc === 0x22 || // "
        esc === 0x5c || // \
        esc === 0x2f || // /
        esc === 0x62 || // b
        esc === 0x66 || // f
        esc === 0x6e || // n
        esc === 0x72 || // r
        esc === 0x74 // t
      ) {
        i++;
        continue;
      }
      if (esc === 0x75) {
        // \uXXXX
        if (i + 4 >= text.length) {
          return err("truncated \\u escape in JSON string");
        }
        for (let k = 1; k <= 4; k++) {
          const hex = text.charCodeAt(i + k);
          const isHex =
            (hex >= 0x30 && hex <= 0x39) ||
            (hex >= 0x41 && hex <= 0x46) ||
            (hex >= 0x61 && hex <= 0x66);
          if (!isHex) {
            return err(`invalid hex digit in \\u escape at offset ${i + k}`);
          }
        }
        i += 5;
        continue;
      }
      return err(`invalid escape character in JSON string at offset ${i}`);
    }
    i++;
  }
  return err("unterminated JSON string");
}

function scanNumber(text: string, start: number): Result<number, string> {
  let i = start;
  if (text.charCodeAt(i) === 0x2d) {
    i++;
  }
  if (i >= text.length) {
    return err(`invalid JSON number at offset ${start}`);
  }
  const first = text.charCodeAt(i);
  if (first === 0x30) {
    i++;
  } else if (first >= 0x31 && first <= 0x39) {
    i++;
    while (i < text.length) {
      const c = text.charCodeAt(i);
      if (c >= 0x30 && c <= 0x39) {
        i++;
      } else {
        break;
      }
    }
  } else {
    return err(`invalid JSON number at offset ${start}`);
  }

  if (i < text.length && text.charCodeAt(i) === 0x2e) {
    i++;
    const fracStart = i;
    while (i < text.length) {
      const c = text.charCodeAt(i);
      if (c >= 0x30 && c <= 0x39) {
        i++;
      } else {
        break;
      }
    }
    if (i === fracStart) {
      return err(`invalid JSON number fraction at offset ${start}`);
    }
  }

  if (i < text.length && (text.charCodeAt(i) === 0x65 || text.charCodeAt(i) === 0x45)) {
    i++;
    if (i < text.length && (text.charCodeAt(i) === 0x2b || text.charCodeAt(i) === 0x2d)) {
      i++;
    }
    const expStart = i;
    while (i < text.length) {
      const c = text.charCodeAt(i);
      if (c >= 0x30 && c <= 0x39) {
        i++;
      } else {
        break;
      }
    }
    if (i === expStart) {
      return err(`invalid JSON number exponent at offset ${start}`);
    }
  }

  return ok(i);
}

function scanValue(text: string, start: number, depth: number): Result<number, string> {
  if (depth > MAX_JSON_DEPTH) {
    return err("JSON nesting depth exceeded");
  }
  const pos = skipWs(text, start);
  if (pos >= text.length) {
    return err("unexpected end of JSON input");
  }
  const ch = text.charCodeAt(pos);
  if (ch === 0x22) {
    return scanString(text, pos);
  }
  if (ch === 0x7b) {
    // {
    let i = skipWs(text, pos + 1);
    if (i < text.length && text.charCodeAt(i) === 0x7d) {
      return ok(i + 1);
    }
    while (true) {
      const keyEnd = scanString(text, i);
      if (!keyEnd.ok) return keyEnd;
      i = skipWs(text, keyEnd.value);
      if (i >= text.length || text.charCodeAt(i) !== 0x3a) {
        return err(`expected ':' after object key at offset ${i}`);
      }
      const valEnd = scanValue(text, i + 1, depth + 1);
      if (!valEnd.ok) return valEnd;
      i = skipWs(text, valEnd.value);
      if (i >= text.length) {
        return err("unterminated JSON object");
      }
      const sep = text.charCodeAt(i);
      if (sep === 0x7d) {
        return ok(i + 1);
      }
      if (sep !== 0x2c) {
        return err(`expected ',' or '}' in JSON object at offset ${i}`);
      }
      i = skipWs(text, i + 1);
    }
  }
  if (ch === 0x5b) {
    // [
    let i = skipWs(text, pos + 1);
    if (i < text.length && text.charCodeAt(i) === 0x5d) {
      return ok(i + 1);
    }
    while (true) {
      const elemEnd = scanValue(text, i, depth + 1);
      if (!elemEnd.ok) return elemEnd;
      i = skipWs(text, elemEnd.value);
      if (i >= text.length) {
        return err("unterminated JSON array");
      }
      const sep = text.charCodeAt(i);
      if (sep === 0x5d) {
        return ok(i + 1);
      }
      if (sep !== 0x2c) {
        return err(`expected ',' or ']' in JSON array at offset ${i}`);
      }
      i = skipWs(text, i + 1);
    }
  }
  if (ch === 0x74 && text.startsWith("true", pos)) {
    return ok(pos + 4);
  }
  if (ch === 0x66 && text.startsWith("false", pos)) {
    return ok(pos + 5);
  }
  if (ch === 0x6e && text.startsWith("null", pos)) {
    return ok(pos + 4);
  }
  if (ch === 0x2d || (ch >= 0x30 && ch <= 0x39)) {
    return scanNumber(text, pos);
  }
  return err(`unexpected JSON token at offset ${pos}`);
}

/**
 * Validates that `text` is a single well-formed RFC 8259 JSON value and returns its trimmed slice.
 */
export function validateRawJson(text: string): Result<string, string> {
  const start = skipWs(text, 0);
  const end = scanValue(text, start, 0);
  if (!end.ok) return end;
  const trailing = skipWs(text, end.value);
  if (trailing !== text.length) {
    return err(`unexpected trailing characters in JSON at offset ${trailing}`);
  }
  return ok(text.slice(start, end.value));
}

/**
 * Splits a top-level JSON object string into a `Map<key, rawValueJson>` without parsing
 * nested numbers through IEEE-754 floats (preserving exact 64-bit integers and number spellings).
 */
export function splitJsonObject(text: string): Result<Map<string, string>, string> {
  let i = skipWs(text, 0);
  if (i >= text.length || text.charCodeAt(i) !== 0x7b) {
    return err("expected JSON object");
  }
  const map = new Map<string, string>();
  i = skipWs(text, i + 1);
  if (i < text.length && text.charCodeAt(i) === 0x7d) {
    const trailing = skipWs(text, i + 1);
    if (trailing !== text.length) {
      return err(`unexpected trailing characters after JSON object at offset ${trailing}`);
    }
    return ok(map);
  }

  while (true) {
    const keyEnd = scanString(text, i);
    if (!keyEnd.ok) return keyEnd;
    let key: string;
    try {
      key = JSON.parse(text.slice(i, keyEnd.value)) as string;
    } catch (e: unknown) {
      return err(`invalid JSON object key: ${e instanceof Error ? e.message : String(e)}`);
    }
    i = skipWs(text, keyEnd.value);
    if (i >= text.length || text.charCodeAt(i) !== 0x3a) {
      return err(`expected ':' after object key at offset ${i}`);
    }
    const valStart = skipWs(text, i + 1);
    const valEnd = scanValue(text, valStart, 1);
    if (!valEnd.ok) return valEnd;
    map.set(key, text.slice(valStart, valEnd.value));
    i = skipWs(text, valEnd.value);
    if (i >= text.length) {
      return err("unterminated JSON object");
    }
    const sep = text.charCodeAt(i);
    if (sep === 0x7d) {
      const trailing = skipWs(text, i + 1);
      if (trailing !== text.length) {
        return err(`unexpected trailing characters after JSON object at offset ${trailing}`);
      }
      return ok(map);
    }
    if (sep !== 0x2c) {
      return err(`expected ',' or '}' in JSON object at offset ${i}`);
    }
    i = skipWs(text, i + 1);
  }
}

/**
 * Splits a top-level JSON array string into element raw JSON slices without lossy float parsing.
 */
export function splitJsonArray(text: string): Result<string[], string> {
  let i = skipWs(text, 0);
  if (i >= text.length || text.charCodeAt(i) !== 0x5b) {
    return err("expected JSON array");
  }
  const elements: string[] = [];
  i = skipWs(text, i + 1);
  if (i < text.length && text.charCodeAt(i) === 0x5d) {
    const trailing = skipWs(text, i + 1);
    if (trailing !== text.length) {
      return err(`unexpected trailing characters after JSON array at offset ${trailing}`);
    }
    return ok(elements);
  }

  while (true) {
    const elemStart = skipWs(text, i);
    const elemEnd = scanValue(text, elemStart, 1);
    if (!elemEnd.ok) return elemEnd;
    elements.push(text.slice(elemStart, elemEnd.value));
    i = skipWs(text, elemEnd.value);
    if (i >= text.length) {
      return err("unterminated JSON array");
    }
    const sep = text.charCodeAt(i);
    if (sep === 0x5d) {
      const trailing = skipWs(text, i + 1);
      if (trailing !== text.length) {
        return err(`unexpected trailing characters after JSON array at offset ${trailing}`);
      }
      return ok(elements);
    }
    if (sep !== 0x2c) {
      return err(`expected ',' or ']' in JSON array at offset ${i}`);
    }
    i = skipWs(text, i + 1);
  }
}

/**
 * Deterministically assembles a JSON object string from `key -> rawValueJson` sorted by key.
 */
export function assembleJsonObject(entries: ReadonlyMap<string, string>): string {
  const keys = Array.from(entries.keys()).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const parts: string[] = [];
  for (const k of keys) {
    parts.push(`${JSON.stringify(k)}:${entries.get(k)!}`);
  }
  return `{${parts.join(",")}}`;
}

/**
 * Reports whether a raw JSON value slice is JSON `null`.
 */
export function isJsonNull(rawJson: string): boolean {
  return rawJson.trim() === "null";
}

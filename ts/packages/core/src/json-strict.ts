import { err, ok, type Result } from "./result.ts";

/**
 * Parses JSON strictly, rejecting any object with duplicate keys at any depth.
 */
export function parseJsonNoDuplicateKeys(text: string): Result<unknown, string> {
  const len = text.length;
  let pos = 0;

  const skipWs = (): void => {
    while (pos < len) {
      const c = text.charCodeAt(pos);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) pos++;
      else break;
    }
  };

  const parseString = (): string => {
    // Assumes text[pos] === '"'
    const start = pos;
    pos++; // skip opening quote
    while (pos < len) {
      const ch = text.charCodeAt(pos);
      if (ch === 0x22) {
        pos++;
        return JSON.parse(text.slice(start, pos)) as string;
      }
      if (ch === 0x5c) {
        pos += 2;
        continue;
      }
      if (ch < 0x20) {
        throw new SyntaxError("unescaped control character in JSON string");
      }
      pos++;
    }
    throw new SyntaxError("unterminated JSON string");
  };

  const parseValue = (): unknown => {
    skipWs();
    if (pos >= len) throw new SyntaxError("unexpected end of JSON");
    const ch = text.charCodeAt(pos);
    if (ch === 0x7b) return parseObject(); // '{'
    if (ch === 0x5b) return parseArray(); // '['
    if (ch === 0x22) return parseString(); // '"'
    if (ch === 0x74) {
      // true
      if (text.slice(pos, pos + 4) === "true") {
        pos += 4;
        return true;
      }
      throw new SyntaxError("invalid literal");
    }
    if (ch === 0x66) {
      // false
      if (text.slice(pos, pos + 5) === "false") {
        pos += 5;
        return false;
      }
      throw new SyntaxError("invalid literal");
    }
    if (ch === 0x6e) {
      // null
      if (text.slice(pos, pos + 4) === "null") {
        pos += 4;
        return null;
      }
      throw new SyntaxError("invalid literal");
    }
    if (ch === 0x2d || (ch >= 0x30 && ch <= 0x39)) {
      return parseNumber();
    }
    throw new SyntaxError(`unexpected character at position ${pos}`);
  };

  const parseNumber = (): number => {
    const start = pos;
    if (text.charCodeAt(pos) === 0x2d) pos++;
    if (pos >= len) throw new SyntaxError("invalid number");
    if (text.charCodeAt(pos) === 0x30) {
      pos++;
    } else if (text.charCodeAt(pos) >= 0x31 && text.charCodeAt(pos) <= 0x39) {
      while (pos < len && text.charCodeAt(pos) >= 0x30 && text.charCodeAt(pos) <= 0x39) pos++;
    } else {
      throw new SyntaxError("invalid number");
    }
    if (pos < len && text.charCodeAt(pos) === 0x2e) {
      pos++;
      const fracStart = pos;
      while (pos < len && text.charCodeAt(pos) >= 0x30 && text.charCodeAt(pos) <= 0x39) pos++;
      if (pos === fracStart) throw new SyntaxError("invalid fraction in number");
    }
    if (pos < len && (text.charCodeAt(pos) === 0x65 || text.charCodeAt(pos) === 0x45)) {
      pos++;
      if (pos < len && (text.charCodeAt(pos) === 0x2b || text.charCodeAt(pos) === 0x2d)) pos++;
      const expStart = pos;
      while (pos < len && text.charCodeAt(pos) >= 0x30 && text.charCodeAt(pos) <= 0x39) pos++;
      if (pos === expStart) throw new SyntaxError("invalid exponent in number");
    }
    const raw = text.slice(start, pos);
    const num = Number(raw);
    if (!Number.isFinite(num)) throw new SyntaxError("non-finite JSON number");
    return num;
  };

  const parseArray = (): unknown[] => {
    pos++; // skip '['
    skipWs();
    const arr: unknown[] = [];
    if (pos < len && text.charCodeAt(pos) === 0x5d) {
      pos++;
      return arr;
    }
    while (true) {
      arr.push(parseValue());
      skipWs();
      if (pos >= len) throw new SyntaxError("unterminated JSON array");
      const ch = text.charCodeAt(pos);
      if (ch === 0x5d) {
        pos++;
        return arr;
      }
      if (ch !== 0x2c) throw new SyntaxError("expected ',' or ']' in JSON array");
      pos++;
    }
  };

  const parseObject = (): Record<string, unknown> => {
    pos++; // skip '{'
    skipWs();
    const obj: Record<string, unknown> = {};
    const seen = new Set<string>();
    if (pos < len && text.charCodeAt(pos) === 0x7d) {
      pos++;
      return obj;
    }
    while (true) {
      skipWs();
      if (pos >= len) throw new SyntaxError("unexpected end of JSON");
      if (text.charCodeAt(pos) !== 0x22) {
        throw new SyntaxError("expected string key in JSON object");
      }
      const key = parseString();
      if (seen.has(key)) {
        throw new SyntaxError(`duplicate JSON object key '${key}'`);
      }
      seen.add(key);
      skipWs();
      if (pos >= len) throw new SyntaxError("unexpected end of JSON");
      if (text.charCodeAt(pos) !== 0x3a) {
        throw new SyntaxError("expected ':' after key in JSON object");
      }
      pos++;
      const val = parseValue();
      // as JSON.parse does: a plain assignment to "__proto__" would set the prototype instead
      if (key === "__proto__") {
        Object.defineProperty(obj, key, { value: val, writable: true, enumerable: true, configurable: true });
      } else {
        obj[key] = val;
      }
      skipWs();
      if (pos >= len) throw new SyntaxError("unterminated JSON object");
      const ch = text.charCodeAt(pos);
      if (ch === 0x7d) {
        pos++;
        return obj;
      }
      if (ch !== 0x2c) throw new SyntaxError("expected ',' or '}' in JSON object");
      pos++;
    }
  };

  try {
    const val = parseValue();
    skipWs();
    if (pos !== len) {
      return err("trailing characters after JSON value");
    }
    return ok(val);
  } catch (e: unknown) {
    return err(e instanceof Error ? e.message : "invalid JSON");
  }
}

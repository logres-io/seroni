/*
 * A JSON reader that knows where it was when it failed (HTTP contract section 7.1): the key of a
 * decode failure is the path of the member being read, as Go's encoding/json/v2 reports it. On a
 * failure it also returns what it had read so far, so a decoder can find a wrong type that came
 * earlier in the document (the first failure in document order is the one reported).
 */

/** The value of a member or element whose own value was cut off. */
export const PENDING: unique symbol = Symbol("pending");

/** Where a document could not be read: the path segments and a message that never repeats the text. */
export interface JsonFailure {
  readonly at: readonly (string | number)[];
  readonly message: string;
}

/** What `readJson` read: the value, or the failure and the part read before it. */
export type JsonRead =
  | { readonly ok: true; readonly value: unknown; readonly marks: JsonMarks }
  | { readonly ok: false; readonly failure: JsonFailure; readonly partial: unknown; readonly marks: JsonMarks };

/** What a reader knows of the containers it built: their members in document order, and which were cut off. */
export interface JsonMarks {
  readonly order: WeakMap<object, string[]>;
  readonly unfinished: WeakSet<object>;
  /** The text of each number written with a fraction or an exponent, or too large for a double to hold exactly, by field path. */
  readonly numbers: Map<string, string>;
}

const END = "unexpected end of input";
const MALFORMED = "malformed JSON";

class Stop {
  readonly at: readonly (string | number)[];
  readonly message: string;
  constructor(at: readonly (string | number)[], message: string) {
    this.at = at;
    this.message = message;
  }
}

/** The length of the longest valid UTF-8 prefix of `bytes` (the whole length when all of it is valid). */
function validUtf8Prefix(bytes: Uint8Array): number {
  let i = 0;
  const n = bytes.length;
  while (i < n) {
    const b = bytes[i]!;
    if (b < 0x80) {
      i++;
      continue;
    }
    let need: number;
    let min: number;
    if (b >= 0xc2 && b <= 0xdf) {
      need = 1;
      min = 0x80;
    } else if (b >= 0xe0 && b <= 0xef) {
      need = 2;
      min = 0x800;
    } else if (b >= 0xf0 && b <= 0xf4) {
      need = 3;
      min = 0x10000;
    } else return i;
    if (i + need > n - 1) return i;
    let cp = b & (0xff >> (need + 2));
    for (let k = 1; k <= need; k++) {
      const c = bytes[i + k]!;
      if ((c & 0xc0) !== 0x80) return i;
      cp = (cp << 6) | (c & 0x3f);
    }
    if (cp < min || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return i;
    i += need + 1;
  }
  return n;
}

const DECODER = new TextDecoder("utf-8", { ignoreBOM: true });

const isDigit = (c: number): boolean => c >= 0x30 && c <= 0x39;
const isWs = (c: number): boolean => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d;
const startsValue = (c: number): boolean =>
  c === 0x7b || c === 0x5b || c === 0x22 || c === 0x74 || c === 0x66 || c === 0x6e || c === 0x2d || isDigit(c);

/**
 * Reads one JSON document strictly (RFC 8259, no duplicate member names, valid UTF-8 and escapes),
 * as Go's encoding/json/v2 does.
 */
export function readJson(input: Uint8Array | string): JsonRead {
  let text: string;
  let badBytes = false;
  if (typeof input === "string") text = input;
  else {
    const good = validUtf8Prefix(input);
    badBytes = good < input.length;
    text = DECODER.decode(good === input.length ? input : input.subarray(0, good));
  }
  const marks: JsonMarks = { order: new WeakMap(), unfinished: new WeakSet(), numbers: new Map() };
  const len = text.length;
  let pos = 0;
  const path: (string | number)[] = [];
  let root: unknown = PENDING;

  // A failure at the end of what could be decoded is the invalid byte's, not a cut-off.
  const fail = (message: string): Stop => new Stop([...path], pos >= len && badBytes ? MALFORMED : message);
  const skipWs = (): void => {
    while (pos < len && isWs(text.charCodeAt(pos))) pos++;
  };

  const hex4 = (at: number): number => {
    if (at + 4 > len) throw fail(END);
    let v = 0;
    for (let k = 0; k < 4; k++) {
      const c = text.charCodeAt(at + k);
      const d = isDigit(c) ? c - 0x30 : c >= 0x61 && c <= 0x66 ? c - 0x57 : c >= 0x41 && c <= 0x46 ? c - 0x37 : -1;
      if (d < 0) throw fail(MALFORMED);
      v = v * 16 + d;
    }
    return v;
  };

  const readString = (): string => {
    pos++; // the opening quote
    let out = "";
    let from = pos;
    for (;;) {
      if (pos >= len) throw fail(END);
      const c = text.charCodeAt(pos);
      if (c === 0x22) {
        out += text.slice(from, pos);
        pos++;
        return out;
      }
      if (c < 0x20) throw fail(MALFORMED);
      if (c !== 0x5c) {
        pos++;
        continue;
      }
      out += text.slice(from, pos);
      if (pos + 1 >= len) throw fail(END);
      const e = text.charCodeAt(pos + 1);
      pos += 2;
      switch (e) {
        case 0x22:
          out += '"';
          break;
        case 0x5c:
          out += "\\";
          break;
        case 0x2f:
          out += "/";
          break;
        case 0x62:
          out += "\b";
          break;
        case 0x66:
          out += "\f";
          break;
        case 0x6e:
          out += "\n";
          break;
        case 0x72:
          out += "\r";
          break;
        case 0x74:
          out += "\t";
          break;
        case 0x75: {
          const u = hex4(pos);
          pos += 4;
          if (u >= 0xdc00 && u <= 0xdfff) throw fail(MALFORMED);
          if (u >= 0xd800 && u <= 0xdbff) {
            if (pos + 2 > len) throw fail(END);
            if (text.charCodeAt(pos) !== 0x5c || text.charCodeAt(pos + 1) !== 0x75) throw fail(MALFORMED);
            const low = hex4(pos + 2);
            if (low < 0xdc00 || low > 0xdfff) throw fail(MALFORMED);
            pos += 6;
            out += String.fromCharCode(u, low);
          } else out += String.fromCharCode(u);
          break;
        }
        default:
          throw fail(MALFORMED);
      }
      from = pos;
    }
  };

  const readNumber = (): number => {
    const start = pos;
    if (text.charCodeAt(pos) === 0x2d) pos++;
    if (pos >= len) throw fail(END);
    const first = text.charCodeAt(pos);
    if (first === 0x30) pos++;
    else if (isDigit(first)) while (pos < len && isDigit(text.charCodeAt(pos))) pos++;
    else throw fail(MALFORMED);
    if (pos < len && text.charCodeAt(pos) === 0x2e) {
      pos++;
      if (pos >= len) throw fail(END);
      if (!isDigit(text.charCodeAt(pos))) throw fail(MALFORMED);
      while (pos < len && isDigit(text.charCodeAt(pos))) pos++;
    }
    if (pos < len && (text.charCodeAt(pos) === 0x65 || text.charCodeAt(pos) === 0x45)) {
      pos++;
      if (pos < len && (text.charCodeAt(pos) === 0x2b || text.charCodeAt(pos) === 0x2d)) pos++;
      if (pos >= len) throw fail(END);
      if (!isDigit(text.charCodeAt(pos))) throw fail(MALFORMED);
      while (pos < len && isDigit(text.charCodeAt(pos))) pos++;
    }
    const raw = text.slice(start, pos);
    const n = Number(raw);
    // a number's own text where its value does not say it all: `1.0` is not an integer, nor is 2^63 exactly a double
    if (!Number.isSafeInteger(n) || /[.eE]/.test(raw)) marks.numbers.set(fieldPath(path), raw);
    return n;
  };

  const readLiteral = (word: string, value: unknown): unknown => {
    for (let k = 0; k < word.length; k++) {
      if (pos + k >= len) throw fail(END);
      if (text.charCodeAt(pos + k) !== word.charCodeAt(k)) throw fail(MALFORMED);
    }
    pos += word.length;
    return value;
  };

  // A container is handed to its parent before it is filled, so a cut-off document keeps what it read.
  const readValue = (put: (v: unknown) => void): void => {
    skipWs();
    if (pos >= len) throw fail(END);
    const c = text.charCodeAt(pos);
    if (c === 0x7b) return readObject(put);
    if (c === 0x5b) return readArray(put);
    if (c === 0x22) return put(readString());
    if (c === 0x74) return put(readLiteral("true", true));
    if (c === 0x66) return put(readLiteral("false", false));
    if (c === 0x6e) return put(readLiteral("null", null));
    if (c === 0x2d || isDigit(c)) return put(readNumber());
    throw fail(MALFORMED);
  };

  const readObject = (put: (v: unknown) => void): void => {
    pos++;
    const obj: Record<string, unknown> = {};
    const keys: string[] = [];
    marks.order.set(obj, keys);
    marks.unfinished.add(obj);
    put(obj);
    skipWs();
    if (pos < len && text.charCodeAt(pos) === 0x7d) {
      pos++;
      marks.unfinished.delete(obj);
      return;
    }
    for (;;) {
      skipWs();
      if (pos >= len) throw fail(END);
      if (text.charCodeAt(pos) !== 0x22) throw fail(MALFORMED);
      const key = readString();
      path.push(key);
      if (Object.hasOwn(obj, key)) throw fail(MALFORMED);
      keys.push(key);
      const set = (v: unknown): void => {
        // as JSON.parse does: a plain assignment to "__proto__" would set the prototype
        Object.defineProperty(obj, key, { value: v, writable: true, enumerable: true, configurable: true });
      };
      set(PENDING);
      skipWs();
      if (pos >= len) throw fail(END);
      if (text.charCodeAt(pos) !== 0x3a) throw fail(MALFORMED);
      pos++;
      readValue(set);
      path.pop();
      skipWs();
      if (pos >= len) throw fail(END);
      const c = text.charCodeAt(pos);
      pos++;
      if (c === 0x7d) {
        marks.unfinished.delete(obj);
        return;
      }
      if (c !== 0x2c) {
        pos--;
        throw fail(MALFORMED);
      }
    }
  };

  const readArray = (put: (v: unknown) => void): void => {
    pos++;
    const arr: unknown[] = [];
    marks.unfinished.add(arr);
    put(arr);
    skipWs();
    if (pos < len && text.charCodeAt(pos) === 0x5d) {
      pos++;
      marks.unfinished.delete(arr);
      return;
    }
    for (;;) {
      skipWs();
      if (pos >= len) throw fail(END);
      if (!startsValue(text.charCodeAt(pos))) throw fail(MALFORMED);
      const i = arr.length;
      path.push(i);
      arr.push(PENDING);
      readValue((v) => {
        arr[i] = v;
      });
      path.pop();
      skipWs();
      if (pos >= len) throw fail(END);
      const c = text.charCodeAt(pos);
      pos++;
      if (c === 0x5d) {
        marks.unfinished.delete(arr);
        return;
      }
      if (c !== 0x2c) {
        pos--;
        throw fail(MALFORMED);
      }
    }
  };

  try {
    readValue((v) => {
      root = v;
    });
    skipWs();
    if (pos < len || badBytes) throw new Stop([], MALFORMED);
    return { ok: true, value: root, marks };
  } catch (e: unknown) {
    if (!(e instanceof Stop)) throw e;
    return { ok: false, failure: { at: e.at, message: e.message }, partial: root, marks };
  }
}

/** A field path as the framework writes it: `a.b[1].c`; "" for the root. */
export function fieldPath(at: readonly (string | number)[]): string {
  let out = "";
  for (const seg of at) {
    if (typeof seg === "number") out += `[${seg}]`;
    else out += out === "" ? seg : `.${seg}`;
  }
  return out;
}

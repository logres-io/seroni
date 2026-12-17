import {
  checkLength,
  checkRange,
  checkSize,
  decodeObject,
  decodeValue,
  integerText,
  isPlainObject,
  joinPath,
  type DecodeContext,
  type DecodeIssue,
  type Decoded,
  type SchemaBase,
  type SchemaIssue,
} from "@seroni/schema";
import type { AnyRec, Known } from "./kinds.ts";

export type { Decoded };
/** One thing wrong with a value: the field path (`name`, `a.b`, `tags[2]`), a code and a message that never holds the value. */
export type Issue = DecodeIssue;

export { joinPath };

const INT32_MIN = -2147483648;
const INT32_MAX = 2147483647;

function validDate(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1) return false;
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1] as number;
  return d <= days;
}

/** Go's decoder of a time.Time: upper-case `T` and `Z` only, any number of fraction digits. */
const DATE_TIME =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DURATION = /^[+-]?P(?=[\dT])(?:\d+D)?(?:T(?=\d)(?:\d+H)?(?:\d+M)?(?:\d+(?:\.\d{1,9})?S)?)?$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function validFormat(format: string, value: string): boolean {
  switch (format) {
    case "date-time": {
      const m = DATE_TIME.exec(value);
      if (m === null) return false;
      return (
        validDate(Number(m[1]), Number(m[2]), Number(m[3])) &&
        Number(m[4]) < 24 &&
        Number(m[5]) < 60 &&
        Number(m[6]) < 60 &&
        (m[7] === undefined || (Number(m[7]) < 24 && Number(m[8]) < 60))
      );
    }
    case "date": {
      const m = DATE.exec(value);
      return m !== null && validDate(Number(m[1]), Number(m[2]), Number(m[3]));
    }
    case "duration":
      return DURATION.test(value);
    case "uuid":
      return UUID.test(value);
    default:
      return BASE64.test(value);
  }
}

/** What Go reads for an absent or null member of each format: the zero value of its Go type, as Go writes it. */
const FORMAT_ZERO: Readonly<Record<string, string>> = {
  "date-time": "0001-01-01T00:00:00Z",
  decimal: "0",
  bytes: "",
  date: "",
  duration: "",
  uuid: "",
};

/** Go's decimal.Parse: an optional minus, digits, and a fraction only with digits after the point. */
const PLAIN_DECIMAL = /^-?\d+(?:\.\d+)?$/;

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

/** A 64-bit integer from JSON text (exactly, beyond a double's range) or from a value in memory; undefined when it is not one. */
function toInt64(cx: DecodeContext, value: unknown, path: string): bigint | undefined {
  let n: bigint;
  if (typeof value === "bigint") n = value;
  else if (typeof value === "number") {
    const text = cx.numberText(path);
    if (text !== undefined) {
      if (/[.eE]/.test(text)) return undefined;
      n = BigInt(text);
    } else if (Number.isSafeInteger(value)) n = BigInt(value);
    else return undefined;
  } else return undefined;
  return n < INT64_MIN || n > INT64_MAX ? undefined : n;
}

function rangeText(min: bigint | number | undefined, max: bigint | number | undefined): string {
  if (min !== undefined && max !== undefined) return `must be between ${min} and ${max}`;
  return min !== undefined ? `must be at least ${min}` : `must be at most ${max}`;
}

function sortedValuesText(values: readonly string[]): string {
  return [...new Set(values)].sort().join(", ");
}

function decodeRecord(cx: DecodeContext, rec: AnyRec, value: unknown, path: string, skip?: string): unknown {
  const out = decodeObject(cx, rec.properties, false, value, path, skip);
  if (out === undefined || rec.discriminator === undefined) return out;
  return { [rec.discriminator.property]: rec.discriminator.value, ...out };
}

/**
 * The `decode` hook of this package's kinds; `@seroni/schema`'s walker does the rest. `value` is
 * undefined when the member is absent or null: a type with a zero value reads it, one without
 * (a format, an enum, a union) is `NOT_NULL`.
 */
export function decodeKind(schema: SchemaBase<unknown>, value: unknown, path: string, cx: DecodeContext): unknown {
  const s = schema as Known;
  switch (s.kind) {
    case "doc":
    case "default":
      return cx.walk(s.inner, value, path);
    case "lazy":
      return cx.walk(s.get(), value, path);
    case "check": {
      const before = cx.violationCount;
      const out = cx.walk(s.inner, value, path);
      if (!cx.stopped && !cx.cut(value) && cx.violationCount === before && !s.rule.valid(out as never)) {
        cx.violate(path, s.rule.code, s.rule.message);
      }
      return out;
    }
    case "text": {
      const v = value ?? "";
      if (typeof v !== "string") return cx.wrongAfterReading(path, v);
      const o = s.options;
      if (o.notBlank === true && !/\S/u.test(v)) cx.violate(path, "NOT_BLANK", "must not be blank");
      checkLength(cx, v, o.minLength, o.maxLength, path);
      if (s.regex !== undefined && !s.regex.test(v)) cx.violate(path, "PATTERN", "has an invalid format");
      if (s.rawRegex !== undefined && !s.rawRegex.test(v)) cx.violate(path, "PATTERN", "has an invalid format");
      if (o.oneOf !== undefined && !o.oneOf.includes(v)) {
        cx.violate(path, "NOT_ONE_OF", `must be one of: ${sortedValuesText(o.oneOf)}`);
      }
      return v;
    }
    case "int32": {
      const v = value ?? 0;
      if (typeof v !== "number" || !Number.isInteger(v) || v < INT32_MIN || v > INT32_MAX || !integerText(cx, path)) {
        return cx.wrongAfterReading(path, v);
      }
      checkRange(cx, v, s.options.minimum, s.options.maximum, path);
      return v;
    }
    case "format": {
      if (value === undefined) return FORMAT_ZERO[s.format];
      if (typeof value !== "string") return cx.wrongAfterReading(path, value);
      if (s.format === "decimal") {
        return PLAIN_DECIMAL.test(value) ? value : cx.wrong(path, "not a plain decimal number", "DECIMAL_INVALID");
      }
      return validFormat(s.format, value) ? value : cx.wrong(path);
    }
    case "enum":
      // Go reads an absent or null enum member as its zero value, "", and accepts it; a sent "" is refused
      if (value === undefined) return "";
      return typeof value === "string" && s.values.includes(value) ? value : cx.wrongAfterReading(path, value);
    case "int64": {
      if (value === undefined) return 0n;
      const n = toInt64(cx, value, path);
      if (n === undefined) return cx.wrongAfterReading(path, value);
      const o = s.options;
      if ((o.minimum !== undefined && n < BigInt(o.minimum)) || (o.maximum !== undefined && n > BigInt(o.maximum))) {
        cx.violate(path, "OUT_OF_RANGE", rangeText(o.minimum, o.maximum));
      }
      return n;
    }
    case "json":
      return value ?? null;
    case "unique": {
      const v = value ?? [];
      if (!Array.isArray(v)) return cx.wrong(path);
      checkSize(cx, v.length, s.options.minItems, s.options.maxItems, path);
      const out: unknown[] = [];
      for (let i = 0; i < v.length; i++) {
        out.push(cx.walk(s.item, v[i], `${path}[${i}]`));
        if (cx.stopped) return undefined;
      }
      if (new Set(out.map((x) => JSON.stringify(x))).size !== out.length) {
        cx.violate(path, "NOT_UNIQUE", "must not repeat an item");
      }
      return out;
    }
    case "map": {
      const v = value ?? {};
      if (!isPlainObject(v)) return cx.wrong(path);
      const out: [string, unknown][] = [];
      for (const key of cx.keys(v)) {
        out.push([key, cx.walk(s.value, v[key], joinPath(path, key))]);
        if (cx.stopped) return undefined;
      }
      return Object.fromEntries(out);
    }
    case "record":
      return decodeRecord(cx, s, value, path);
    case "disc": {
      // as Go reads an absent or null member of an interface type: nil, accepted
      if (value === undefined) return null;
      if (!isPlainObject(value)) return cx.wrong(path);
      const tag = value[s.property];
      const variant = typeof tag === "string" && Object.hasOwn(s.variants, tag) ? s.variants[tag] : undefined;
      if (variant === undefined) {
        return cx.cut(tag) || (tag === undefined && cx.cut(value)) ? undefined : cx.wrong(joinPath(path, s.property));
      }
      return decodeRecord(cx, variant, value, path, s.property);
    }
    case "oneof": {
      if (value === undefined) return null;
      if (cx.cut(value)) return undefined;
      for (const variant of s.variants) {
        const t = cx.trial((sub) =>
          (variant as Known).kind === "record" ? decodeRecord(sub, variant as AnyRec, value, path) : sub.walk(variant, value, path),
        );
        if (t.clean) return t.value;
      }
      return cx.wrong(path);
    }
    default:
      return cx.wrong(path);
  }
}

/** Decodes and validates a value against a schema, in the two phases of HTTP contract section 7. */
export function decode(schema: SchemaBase<unknown>, input: unknown): Decoded {
  return decodeValue(schema, input);
}

/** The issues of a value for `@seroni/schema`'s `check` hook: `base` is where the value sits ("" for the root). */
export function decodeIssues(schema: SchemaBase<unknown>, value: unknown, base: string): SchemaIssue[] {
  const r = decode(schema, value);
  const found = r.stop !== undefined ? [r.stop] : r.violations;
  return found.map((i) => ({
    path: i.path === "" ? base || "$" : base === "" ? i.path : i.path.startsWith("[") ? base + i.path : `${base}.${i.path}`,
    code: i.code,
    message: i.message,
  }));
}

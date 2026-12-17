import type { SchemaBase, SchemaIssue } from "@seroni/schema";
import type { AnyRec, Known } from "./kinds.ts";

/** One thing wrong with a value: the field path (`name`, `a.b`, `tags[2]`), a code and a message that never holds the value. */
export interface Issue {
  readonly path: string;
  readonly code: string;
  readonly message: string;
}

export interface Decoded {
  /** The value with absent and null optional properties left out; meaningful only when there are no issues. */
  readonly value: unknown;
  /** A decode failure (type, unknown property): the one error of the request. */
  readonly stop?: Issue;
  /** Every rule that failed; empty when `stop` is set or the value is valid. */
  readonly violations: readonly Issue[];
}

interface State {
  readonly violations: Issue[];
  stop?: Issue;
}

const INT32_MIN = -2147483648;
const INT32_MAX = 2147483647;

function wrong(path: string, st: State, message = "wrong type or format"): undefined {
  st.stop ??= { path, code: "INVALID_JSON", message };
  return undefined;
}

function violate(st: State, path: string, code: string, message: string): void {
  st.violations.push({ path, code, message });
}

export function joinPath(base: string, key: string): string {
  return base === "" ? key : `${base}.${key}`;
}

function indexPath(base: string, index: number): string {
  return `${base}[${index}]`;
}

/** Java's `Double.toString` for a whole number prints `1.0`; the messages of a double range follow. */
function doubleText(n: number): string {
  return Number.isInteger(n) && Math.abs(n) < 1e7 ? `${n}.0` : String(n);
}

function between(min: number | undefined, max: number | undefined, text: (n: number) => string): string {
  if (min !== undefined && max !== undefined) return `must be between ${text(min)} and ${text(max)}`;
  if (min !== undefined) return `must be at least ${text(min)}`;
  return `must be at most ${text(max as number)}`;
}

function rangeCheck(
  value: number,
  min: number | undefined,
  max: number | undefined,
  path: string,
  st: State,
  text: (n: number) => string,
): void {
  if ((min !== undefined && value < min) || (max !== undefined && value > max)) {
    violate(st, path, "OUT_OF_RANGE", between(min, max, text));
  }
}

function sizeCheck(
  length: number,
  min: number | undefined,
  max: number | undefined,
  path: string,
  st: State,
): void {
  if ((min !== undefined && length < min) || (max !== undefined && length > max)) {
    const message =
      min !== undefined && max !== undefined
        ? `must have between ${min} and ${max} items`
        : min !== undefined
          ? `must have at least ${min} items`
          : `must have at most ${max} items`;
    violate(st, path, "SIZE", message);
  }
}

function lengthChecks(
  value: string,
  min: number | undefined,
  max: number | undefined,
  path: string,
  st: State,
): void {
  if (min !== undefined && value.length < min) {
    violate(st, path, "TOO_SHORT", `must be at least ${min} characters`);
  }
  if (max !== undefined && value.length > max) {
    violate(st, path, "TOO_LONG", `must be at most ${max} characters`);
  }
}

function validDate(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1) return false;
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1] as number;
  return d <= days;
}

const DATE_TIME =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](\d{2}):(\d{2}))$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DURATION = /^[+-]?P(?=[\dT])(?:\d+D)?(?:T(?=\d)(?:\d+H)?(?:\d+M)?(?:\d+(?:\.\d{1,9})?S)?)?$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DECIMAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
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
    case "decimal":
      return DECIMAL.test(value);
    default:
      return BASE64.test(value);
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sortedValuesText(values: readonly string[]): string {
  return [...new Set(values)].sort().join(", ");
}

function walkRecord(
  rec: AnyRec,
  value: unknown,
  path: string,
  st: State,
  skip?: string,
): Record<string, unknown> | undefined {
  if (!isPlainObject(value)) return wrong(path, st);
  const props = rec.properties;
  for (const key of Object.keys(value)) {
    if (key !== skip && !Object.hasOwn(props, key)) {
      return wrong(joinPath(path, key), st, "unknown property");
    }
  }
  const out: [string, unknown][] = [];
  if (rec.discriminator !== undefined) out.push([rec.discriminator.property, rec.discriminator.value]);
  for (const [key, prop] of Object.entries(props)) {
    const at = joinPath(path, key);
    const raw = Object.hasOwn(value, key) ? value[key] : undefined;
    if (raw === undefined || raw === null) {
      if (prop.kind !== "optional") violate(st, at, "NOT_NULL", "is required");
      continue;
    }
    const decoded = walk(prop, raw, at, st);
    if (st.stop !== undefined) return undefined;
    if (decoded !== undefined) out.push([key, decoded]);
  }
  return Object.fromEntries(out);
}

function walk(schema: SchemaBase<unknown>, value: unknown, path: string, st: State): unknown {
  const s = schema as Known;
  switch (s.kind) {
    case "optional":
      return value === undefined || value === null ? undefined : walk(s.inner, value, path, st);
    case "doc":
    case "default":
      return walk(s.inner, value, path, st);
    case "lazy":
      return walk(s.get(), value, path, st);
    case "check": {
      const before = st.violations.length;
      const out = walk(s.inner, value, path, st);
      if (st.stop === undefined && st.violations.length === before && !s.rule.valid(out as never)) {
        violate(st, path, s.rule.code, s.rule.message);
      }
      return out;
    }
    case "string": {
      if (typeof value !== "string") return wrong(path, st);
      lengthChecks(value, s.options.minLength, s.options.maxLength, path, st);
      if (s.options.pattern !== undefined && !s.options.pattern.test(value)) {
        violate(st, path, "PATTERN", "has an invalid format");
      }
      return value;
    }
    case "text": {
      if (typeof value !== "string") return wrong(path, st);
      const o = s.options;
      if (o.notBlank === true && !/\S/u.test(value)) violate(st, path, "NOT_BLANK", "must not be blank");
      lengthChecks(value, o.minLength, o.maxLength, path, st);
      if (s.regex !== undefined && !s.regex.test(value)) violate(st, path, "PATTERN", "has an invalid format");
      if (s.rawRegex !== undefined && !s.rawRegex.test(value)) {
        violate(st, path, "PATTERN", "has an invalid format");
      }
      if (o.oneOf !== undefined && !o.oneOf.includes(value)) {
        violate(st, path, "NOT_ONE_OF", `must be one of: ${sortedValuesText(o.oneOf)}`);
      }
      return value;
    }
    case "integer": {
      if (typeof value !== "number" || !Number.isSafeInteger(value)) return wrong(path, st);
      rangeCheck(value, s.options.minimum, s.options.maximum, path, st, String);
      return value;
    }
    case "int32": {
      if (typeof value !== "number" || !Number.isInteger(value) || value < INT32_MIN || value > INT32_MAX) {
        return wrong(path, st);
      }
      rangeCheck(value, s.options.minimum, s.options.maximum, path, st, String);
      return value;
    }
    case "number": {
      if (typeof value !== "number" || !Number.isFinite(value)) return wrong(path, st);
      rangeCheck(value, s.options.minimum, s.options.maximum, path, st, doubleText);
      return value;
    }
    case "boolean":
      return typeof value === "boolean" ? value : wrong(path, st);
    case "literal":
      return value === s.value ? value : wrong(path, st);
    case "format": {
      if (s.format === "decimal" && typeof value === "number") {
        return Number.isFinite(value) ? String(value) : wrong(path, st);
      }
      return typeof value === "string" && validFormat(s.format, value) ? value : wrong(path, st);
    }
    case "enum":
      return typeof value === "string" && s.values.includes(value) ? value : wrong(path, st);
    case "json":
      return value;
    case "array":
    case "unique": {
      if (!Array.isArray(value)) return wrong(path, st);
      sizeCheck(
        value.length,
        s.options.minItems,
        s.options.maxItems,
        path,
        st,
      );
      const out: unknown[] = [];
      for (let i = 0; i < value.length; i++) {
        const item = walk(s.item, value[i], indexPath(path, i), st);
        if (st.stop !== undefined) return undefined;
        out.push(item);
      }
      if (s.kind === "unique" && new Set(out.map((v) => JSON.stringify(v))).size !== out.length) {
        violate(st, path, "NOT_UNIQUE", "must not repeat an item");
      }
      return out;
    }
    case "map": {
      if (!isPlainObject(value)) return wrong(path, st);
      const out: [string, unknown][] = [];
      for (const [key, item] of Object.entries(value)) {
        const decoded = walk(s.value, item, joinPath(path, key), st);
        if (st.stop !== undefined) return undefined;
        out.push([key, decoded]);
      }
      return Object.fromEntries(out);
    }
    case "record":
      return walkRecord(s, value, path, st);
    case "disc": {
      if (!isPlainObject(value)) return wrong(path, st);
      const at = joinPath(path, s.property);
      const tag = value[s.property];
      const variant = typeof tag === "string" && Object.hasOwn(s.variants, tag) ? s.variants[tag] : undefined;
      if (variant === undefined) return wrong(at, st);
      return walkRecord(variant, value, path, st, s.property);
    }
    case "oneof": {
      for (const variant of s.variants) {
        const sub: State = { violations: [] };
        const out = walkRecord(variant, value, path, sub);
        if (sub.stop === undefined && sub.violations.length === 0) return out;
      }
      return wrong(path, st);
    }
    case "object": {
      if (!isPlainObject(value)) return wrong(path, st);
      const out: [string, unknown][] = [];
      for (const [key, prop] of Object.entries(s.properties)) {
        const at = joinPath(path, key);
        const raw = Object.hasOwn(value, key) ? value[key] : undefined;
        if (raw === undefined || raw === null) {
          if (prop.kind !== "optional") violate(st, at, "NOT_NULL", "is required");
          continue;
        }
        const decoded = walk(prop, raw, at, st);
        if (st.stop !== undefined) return undefined;
        if (decoded !== undefined) out.push([key, decoded]);
      }
      if (!s.additionalProperties) {
        for (const key of Object.keys(value)) {
          if (!Object.hasOwn(s.properties, key)) return wrong(joinPath(path, key), st, "unknown property");
        }
      }
      return Object.fromEntries(out);
    }
    case "union": {
      for (const variant of s.variants) {
        const sub: State = { violations: [] };
        const out = walk(variant, value, path, sub);
        if (sub.stop === undefined && sub.violations.length === 0) return out;
      }
      return wrong(path, st);
    }
  }
}

/** Decodes and validates a JSON value against a schema, in the two phases of HTTP contract section 7. */
export function decode(schema: SchemaBase<unknown>, input: unknown): Decoded {
  const st: State = { violations: [] };
  const value = walk(schema, input, "", st);
  return {
    value,
    ...(st.stop !== undefined ? { stop: st.stop } : {}),
    violations: st.stop !== undefined ? [] : st.violations,
  };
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

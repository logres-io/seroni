import type { SchemaBase, SchemaIssue } from "./index.ts";
import { PENDING, fieldPath, readJson, type JsonMarks } from "./json.ts";

/*
 * Decoding and validating a value against a schema, in the two phases of HTTP contract section 7
 * and the rules of section 7.1 (Go's answers): a decode failure (a wrong type, an unknown member,
 * text that is not JSON) is the one error, the first in document order; otherwise every rule that
 * failed is reported. `null` is read as an absent member, and an absent member as its type's zero
 * value ("" , 0, false, [], {}, a record with no members), on which the rules then run.
 */

/** One thing wrong with a value: a field path (`name`, `a.b`, `tags[2]`, "" for the value itself), a code and a message that never holds the value. */
export interface DecodeIssue {
  readonly path: string;
  readonly code: string;
  readonly message: string;
}

export interface Decoded {
  /** The decoded value (absent optional members left out); meaningful only when there are no issues. */
  readonly value: unknown;
  /** A decode failure: the one error of the request. */
  readonly stop?: DecodeIssue;
  /** Every rule that failed; empty when `stop` is set. */
  readonly violations: readonly DecodeIssue[];
}

/** What a kind's `decode` hook is given: the walk of the rest, and where to report. */
export interface DecodeContext {
  /** Decodes `value` (undefined when absent or null) as `schema` at `path`. */
  walk(schema: SchemaBase<unknown>, value: unknown, path: string): unknown;
  /** A decode failure found before the value was read (a container of the wrong kind); the code is `INVALID_JSON` unless a value type has its own. */
  wrong(path: string, message?: string, code?: string): undefined;
  /**
   * A decode failure found after the whole value was read (a scalar of the wrong type): when the
   * document was cut off inside that value, the cut is the failure instead.
   */
  wrongAfterReading(path: string, value: unknown, message?: string): undefined;
  violate(path: string, code: string, message: string): void;
  /** True once a decode failure was found: return at once. */
  readonly stopped: boolean;
  readonly violationCount: number;
  /** The members of an object in the order the document wrote them. */
  keys(value: Readonly<Record<string, unknown>>): readonly string[];
  /** True for a value the document was cut off in. */
  cut(value: unknown): boolean;
  /**
   * The text of the number at `path` when the document wrote it with a fraction or an exponent, or
   * too large to be held exactly; undefined otherwise, and for a value that was not read from text.
   */
  numberText(path: string): string | undefined;
  /** Runs `fn` on a fresh context (a union's trial of one variant): its failures stay its own. */
  trial<T>(fn: (cx: DecodeContext) => T): { readonly value: T; readonly clean: boolean };
}

export const INVALID_JSON = "INVALID_JSON";
const WRONG = "wrong type or format";

export function joinPath(base: string, key: string): string {
  return base === "" ? key : `${base}.${key}`;
}

export function indexPath(base: string, index: number): string {
  return `${base}[${index}]`;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Java's `Double.toString` for a whole number prints `1.0`; the messages of a double range follow. */
export function doubleText(n: number): string {
  return Number.isInteger(n) && Math.abs(n) < 1e7 ? `${n}.0` : String(n);
}

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

/** `OUT_OF_RANGE` unless min <= value <= max (bounds inclusive). */
export function checkRange(
  cx: DecodeContext,
  value: number,
  min: number | undefined,
  max: number | undefined,
  path: string,
  text: (n: number) => string = String,
): void {
  if ((min !== undefined && value < min) || (max !== undefined && value > max)) {
    const message =
      min !== undefined && max !== undefined
        ? `must be between ${text(min)} and ${text(max)}`
        : min !== undefined
          ? `must be at least ${text(min)}`
          : `must be at most ${text(max as number)}`;
    cx.violate(path, "OUT_OF_RANGE", message);
  }
}

/** `TOO_SHORT` and `TOO_LONG`, in UTF-16 code units as Java and Go's validate count, bounds inclusive. */
export function checkLength(cx: DecodeContext, value: string, min: number | undefined, max: number | undefined, path: string): void {
  if (min !== undefined && value.length < min) cx.violate(path, "TOO_SHORT", `must be at least ${min} characters`);
  if (max !== undefined && value.length > max) cx.violate(path, "TOO_LONG", `must be at most ${max} characters`);
}

/** `SIZE` unless min <= length <= max. */
export function checkSize(cx: DecodeContext, length: number, min: number | undefined, max: number | undefined, path: string): void {
  if ((min !== undefined && length < min) || (max !== undefined && length > max)) {
    const message =
      min !== undefined && max !== undefined
        ? `must have between ${min} and ${max} items`
        : min !== undefined
          ? `must have at least ${min} items`
          : `must have at most ${max} items`;
    cx.violate(path, "SIZE", message);
  }
}

/** True unless the document wrote the number at `path` with a fraction or an exponent (`1.0`, `1e2`), which Go refuses for an integer. */
export function integerText(cx: DecodeContext, path: string): boolean {
  const text = cx.numberText(path);
  return text === undefined || !/[.eE]/.test(text);
}

/** `NOT_NULL` for an absent value of a kind the walker does not know. */
export function required(cx: DecodeContext, path: string): undefined {
  cx.violate(path, "NOT_NULL", "is required");
  return undefined;
}

interface Base {
  readonly kind: string;
  readonly inner?: SchemaBase<unknown>;
  readonly item?: SchemaBase<unknown>;
  readonly variants?: readonly SchemaBase<unknown>[];
  readonly properties?: Readonly<Record<string, SchemaBase<unknown>>>;
  readonly additionalProperties?: boolean;
  readonly value?: unknown;
  readonly options?: {
    readonly minLength?: number;
    readonly maxLength?: number;
    readonly pattern?: RegExp;
    readonly minimum?: number;
    readonly maximum?: number;
    readonly minItems?: number;
    readonly maxItems?: number;
  };
}

class Walk implements DecodeContext {
  readonly #marks: JsonMarks | undefined;
  readonly found: DecodeIssue[] = [];
  stop: DecodeIssue | undefined;

  constructor(marks: JsonMarks | undefined) {
    this.#marks = marks;
  }

  get stopped(): boolean {
    return this.stop !== undefined;
  }

  get violationCount(): number {
    return this.found.length;
  }

  wrong(path: string, message = WRONG, code = INVALID_JSON): undefined {
    this.stop ??= { path, code, message };
    return undefined;
  }

  numberText(path: string): string | undefined {
    return this.#marks?.numbers.get(path);
  }

  wrongAfterReading(path: string, value: unknown, message = WRONG): undefined {
    return this.cut(value) ? undefined : this.wrong(path, message);
  }

  violate(path: string, code: string, message: string): void {
    this.found.push({ path, code, message });
  }

  /**
   * An integer literal past 2^53 that int64 holds: a declared bound refuses it as Go's would, and
   * otherwise Int's own range does (Int64 takes the whole int64 range).
   */
  #beyondSafe(v: number, path: string, min: number | undefined, max: number | undefined): undefined {
    const text = this.numberText(path);
    const n = text === undefined ? undefined : BigInt(text);
    if (n === undefined || n < INT64_MIN || n > INT64_MAX) return this.wrongAfterReading(path, v);
    const past = n > 0n ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY;
    if ((min !== undefined && past < min) || (max !== undefined && past > max)) checkRange(this, past, min, max, path);
    else if (n > 0n) this.violate(path, "OUT_OF_RANGE", `must be at most ${Number.MAX_SAFE_INTEGER}`);
    else this.violate(path, "OUT_OF_RANGE", `must be at least ${-Number.MAX_SAFE_INTEGER}`);
    return undefined;
  }

  keys(value: Readonly<Record<string, unknown>>): readonly string[] {
    return this.#marks?.order.get(value) ?? Object.keys(value);
  }

  cut(value: unknown): boolean {
    return value === PENDING || (typeof value === "object" && value !== null && this.#marks?.unfinished.has(value) === true);
  }

  trial<T>(fn: (cx: DecodeContext) => T): { readonly value: T; readonly clean: boolean } {
    const sub = new Walk(this.#marks);
    const value = fn(sub);
    return { value, clean: sub.stop === undefined && sub.found.length === 0 };
  }

  walk(schema: SchemaBase<unknown>, raw: unknown, path: string): unknown {
    if (this.stop !== undefined || raw === PENDING) return undefined;
    const value = raw === null ? undefined : raw;
    const own = (schema as { decode?: SchemaBase<unknown>["decode"] }).decode;
    if (own !== undefined) return own.call(schema, value, path, this);
    const s = schema as unknown as Base;
    const o = s.options ?? {};
    switch (s.kind) {
      case "optional":
        return value === undefined ? undefined : this.walk(s.inner!, value, path);
      case "string": {
        const v = value ?? "";
        if (typeof v !== "string") return this.wrongAfterReading(path, v);
        checkLength(this, v, o.minLength, o.maxLength, path);
        if (o.pattern !== undefined) {
          o.pattern.lastIndex = 0;
          if (!o.pattern.test(v)) this.violate(path, "PATTERN", "has an invalid format");
        }
        return v;
      }
      case "integer": {
        const v = value ?? 0;
        if (typeof v !== "number" || !integerText(this, path)) return this.wrongAfterReading(path, v);
        if (!Number.isSafeInteger(v)) return this.#beyondSafe(v, path, o.minimum, o.maximum);
        checkRange(this, v, o.minimum, o.maximum, path);
        return v;
      }
      case "number": {
        const v = value ?? 0;
        if (typeof v !== "number" || !Number.isFinite(v)) return this.wrongAfterReading(path, v);
        checkRange(this, v, o.minimum, o.maximum, path, doubleText);
        return v;
      }
      case "boolean": {
        const v = value ?? false;
        return typeof v === "boolean" ? v : this.wrong(path);
      }
      case "literal":
        // Go has no constant members (its decoder leaves an absent one at its zero value): the constant is read
        if (value === undefined) return s.value;
        return value === s.value ? value : this.wrongAfterReading(path, value);
      case "array": {
        const v = value ?? [];
        if (!Array.isArray(v)) return this.wrong(path);
        checkSize(this, v.length, o.minItems, o.maxItems, path);
        const out: unknown[] = [];
        for (let i = 0; i < v.length; i++) {
          out.push(this.walk(s.item!, v[i], indexPath(path, i)));
          if (this.stop !== undefined) return undefined;
        }
        return out;
      }
      case "union":
        return decodeUnion(this, s.variants!, value, path);
      case "object":
        return decodeObject(this, s.properties!, s.additionalProperties === true, value, path);
      default: {
        if (value === undefined) return required(this, path);
        const issues: SchemaIssue[] = [];
        schema.check?.(value, path || "$", issues);
        for (const i of issues) this.violate(i.path, i.code, i.message);
        return value;
      }
    }
  }
}

/** The first variant that decodes without a failure or a violation; an absent value only matches a `null` literal. */
export function decodeUnion(cx: DecodeContext, variants: readonly SchemaBase<unknown>[], value: unknown, path: string): unknown {
  // as Go reads an absent or null member of an interface type: nil, accepted
  if (value === undefined) return null;
  if (cx.cut(value)) return undefined;
  for (const variant of variants) {
    const t = cx.trial((sub) => sub.walk(variant, value, path));
    if (t.clean) return t.value;
  }
  return cx.wrong(path);
}

/**
 * The members of an object, in document order: an unknown one is a decode failure (unless the
 * object is open, when it is kept as sent), a missing one is read as absent.
 */
export function decodeObject(
  cx: DecodeContext,
  properties: Readonly<Record<string, SchemaBase<unknown>>>,
  open: boolean,
  value: unknown,
  path: string,
  skip?: string,
): Record<string, unknown> | undefined {
  const v = value ?? {};
  if (!isPlainObject(v)) return cx.wrong(path);
  const decoded = new Map<string, unknown>();
  const extra: [string, unknown][] = [];
  for (const key of cx.keys(v)) {
    if (key === skip) continue;
    if (!Object.hasOwn(properties, key)) {
      if (!open) return cx.wrong(joinPath(path, key), "unknown property");
      extra.push([key, v[key]]);
      continue;
    }
    decoded.set(key, cx.walk(properties[key]!, v[key], joinPath(path, key)));
    if (cx.stopped) return undefined;
  }
  const out: [string, unknown][] = [];
  for (const [key, prop] of Object.entries(properties)) {
    const d = decoded.has(key) ? decoded.get(key) : cx.walk(prop, undefined, joinPath(path, key));
    if (cx.stopped) return undefined;
    if (d !== undefined) out.push([key, d]);
  }
  return Object.fromEntries([...out, ...extra]);
}

function finish(w: Walk, value: unknown): Decoded {
  return w.stop !== undefined ? { value: undefined, stop: w.stop, violations: [] } : { value, violations: w.found };
}

/** Decodes and validates a value already in memory (an in-process call, a form). */
export function decodeValue(schema: SchemaBase<unknown>, input: unknown): Decoded {
  const w = new Walk(undefined);
  return finish(w, w.walk(schema, input, ""));
}

/**
 * Reads a JSON document and decodes it: the first failure in document order is the one error,
 * keyed by the member that was being read ("" when not inside one).
 */
export function decodeJson(schema: SchemaBase<unknown>, input: Uint8Array | string): Decoded {
  const read = readJson(input);
  const w = new Walk(read.marks);
  const value = w.walk(schema, read.ok ? read.value : read.partial, "");
  if (w.stop === undefined && !read.ok) {
    w.stop = { path: fieldPath(read.failure.at), code: INVALID_JSON, message: read.failure.message };
  }
  return finish(w, value);
}

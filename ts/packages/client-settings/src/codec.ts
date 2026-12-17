import { err, ok, type Result } from "@seroni/core";
import type { JsonValue } from "@seroni/usecase";
import {
  assembleJsonObject,
  isJsonNull,
  splitJsonArray,
  splitJsonObject,
  validateRawJson,
} from "./raw-json.ts";

/**
 * Runtime JSON codec for a typed `ClientSetting<T>`.
 *
 * Operates on exact RFC 8259 raw JSON slices as stored in PostgreSQL `JSONB`,
 * preserving full 64-bit integer precision (`bigint`) and avoiding driver-level
 * parsing discrepancies between Bun and Node.
 */
export interface SettingCodec<T> {
  /** Human-readable type name reported in decode errors (e.g. `"Integer"`, `"Sla"`). */
  readonly name: string;
  /** Decodes a raw JSON value slice into `T`, or returns a failure reason. */
  decode(rawJson: string): Result<T, string>;
  /** Encodes `value` into a valid JSON value slice, or returns a failure reason. */
  encode(value: T): Result<string, string>;
}

const JSON_NUMBER_RE = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;

const INT32_MIN = -2147483648n;
const INT32_MAX = 2147483647n;
const SAFE_INT_MIN = BigInt(Number.MIN_SAFE_INTEGER);
const SAFE_INT_MAX = BigInt(Number.MAX_SAFE_INTEGER);
const INT64_MIN = -9223372036854775808n;
const INT64_MAX = 9223372036854775807n;

/**
 * Parses a JSON number slice as an exact integer within `[min, max]`.
 * Accepts floats with a zero fractional part (`12.0`, `1.2e1`), matching
 * Java (Jackson), Go (`clientsettings`), and Rust (`seroni-client-settings`).
 * Rejects non-numbers (including quoted numeric strings like `"12"`),
 * non-zero fractions (`12.5`), and out-of-range values.
 */
export function parseJsonIntegral(
  rawJson: string,
  min: bigint,
  max: bigint,
): Result<bigint, string> {
  const text = rawJson.trim();
  const m = JSON_NUMBER_RE.exec(text);
  if (!m) {
    return err(`expected JSON number, got ${text}`);
  }
  const sign = m[1]!;
  const intPart = m[2]!;
  const fracPart = m[3] ?? "";
  const expStr = m[4];

  if (fracPart.length === 0 && expStr === undefined) {
    const val = BigInt(sign === "-" && intPart !== "0" ? `-${intPart}` : intPart);
    if (val < min || val > max) {
      return err(`JSON number ${text} is out of range`);
    }
    return ok(val);
  }

  let digits = `${intPart}${fracPart}`.replace(/^0+/, "");
  if (digits.length === 0) {
    return ok(0n);
  }

  const exp = expStr !== undefined ? Number(expStr) : 0;
  if (!Number.isSafeInteger(exp)) {
    return err(`JSON number ${text} exponent is out of range`);
  }

  let trailingZeros = 0;
  while (trailingZeros < digits.length && digits[digits.length - 1 - trailingZeros] === "0") {
    trailingZeros++;
  }
  if (trailingZeros > 0) {
    digits = digits.slice(0, digits.length - trailingZeros);
  }

  const effectiveScale = exp - fracPart.length + trailingZeros;
  if (effectiveScale < 0) {
    return err(`JSON number ${text} is not an integer`);
  }
  // Signed 64-bit integers have at most 19 decimal digits; fail fast before allocation.
  if (digits.length + effectiveScale > 20) {
    return err(`JSON number ${text} is out of range`);
  }

  const intText = `${sign}${digits}${"0".repeat(effectiveScale)}`;
  const val = BigInt(intText);
  if (val < min || val > max) {
    return err(`JSON number ${text} is out of range`);
  }
  return ok(val);
}

export interface ObjectFieldSpec<T> {
  readonly codec: SettingCodec<T>;
  /**
   * Default value used when the field is absent or JSON `null` in stored JSONB.
   * When omitted, an absent field is a decode error.
   */
  readonly missingDefault?: T;
}

// Type-erased carrier for heterogeneous record field specs.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyFieldEntry = SettingCodec<any> | ObjectFieldSpec<any>;

export type ObjectFieldsSpec = Readonly<Record<string, AnyFieldEntry>>;

type InferFieldType<E> = E extends SettingCodec<infer T>
  ? T
  : E extends ObjectFieldSpec<infer T>
    ? T
    : never;

export type InferObjectType<S extends ObjectFieldsSpec> = {
  readonly [K in keyof S]: InferFieldType<S[K]>;
};

export interface ObjectCodecOptions {
  readonly name?: string;
  /**
   * Ignore extra unknown properties present in stored JSONB (default: `true`,
   * matching Jackson / Go / Rust forward-compatible record decoding).
   */
  readonly ignoreUnknown?: boolean;
}

function isFieldSpec(entry: AnyFieldEntry): entry is ObjectFieldSpec<unknown> {
  return typeof entry === "object" && entry !== null && "codec" in entry;
}

function cloneDefault<T>(value: T): T {
  if (value === null || typeof value !== "object") {
    return value;
  }
  return structuredClone(value);
}

const STRING_CODEC: SettingCodec<string> = {
  name: "String",
  decode(rawJson: string): Result<string, string> {
    const trimmed = rawJson.trim();
    if (!trimmed.startsWith('"')) {
      return err(`expected JSON string, got ${trimmed}`);
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed !== "string") {
        return err("expected JSON string");
      }
      return ok(parsed);
    } catch (e: unknown) {
      return err(e instanceof Error ? e.message : String(e));
    }
  },
  encode(value: string): Result<string, string> {
    if (typeof value !== "string") {
      return err("value must be a string");
    }
    return ok(JSON.stringify(value));
  },
};

const BOOLEAN_CODEC: SettingCodec<boolean> = {
  name: "Boolean",
  decode(rawJson: string): Result<boolean, string> {
    const trimmed = rawJson.trim();
    if (trimmed === "true") return ok(true);
    if (trimmed === "false") return ok(false);
    return err(`expected JSON boolean, got ${trimmed}`);
  },
  encode(value: boolean): Result<string, string> {
    if (typeof value !== "boolean") {
      return err("value must be a boolean");
    }
    return ok(value ? "true" : "false");
  },
};

const INT32_CODEC: SettingCodec<number> = {
  name: "Integer",
  decode(rawJson: string): Result<number, string> {
    const res = parseJsonIntegral(rawJson, INT32_MIN, INT32_MAX);
    if (!res.ok) return res;
    return ok(Number(res.value));
  },
  encode(value: number): Result<string, string> {
    if (
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      value < -2147483648 ||
      value > 2147483647
    ) {
      return err(`value ${String(value)} is not a 32-bit signed integer`);
    }
    return ok(String(value === 0 ? 0 : value));
  },
};

const SAFE_INT_CODEC: SettingCodec<number> = {
  name: "Integer",
  decode(rawJson: string): Result<number, string> {
    const res = parseJsonIntegral(rawJson, SAFE_INT_MIN, SAFE_INT_MAX);
    if (!res.ok) return res;
    return ok(Number(res.value));
  },
  encode(value: number): Result<string, string> {
    if (typeof value !== "number" || !Number.isSafeInteger(value)) {
      return err(`value ${String(value)} is not a safe integer`);
    }
    return ok(String(value === 0 ? 0 : value));
  },
};

const INT64_CODEC: SettingCodec<bigint> = {
  name: "Long",
  decode(rawJson: string): Result<bigint, string> {
    return parseJsonIntegral(rawJson, INT64_MIN, INT64_MAX);
  },
  encode(value: bigint): Result<string, string> {
    if (typeof value !== "bigint") {
      return err("value must be a bigint");
    }
    if (value < INT64_MIN || value > INT64_MAX) {
      return err(`value ${value.toString()} is outside signed 64-bit integer range`);
    }
    return ok(value.toString());
  },
};

const FLOAT64_CODEC: SettingCodec<number> = {
  name: "Double",
  decode(rawJson: string): Result<number, string> {
    const trimmed = rawJson.trim();
    if (!JSON_NUMBER_RE.test(trimmed)) {
      return err(`expected JSON number, got ${trimmed}`);
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) {
      return err(`JSON number ${trimmed} is not finite`);
    }
    return ok(parsed === 0 ? 0 : parsed);
  },
  encode(value: number): Result<string, string> {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      return err(`value ${String(value)} is not a finite number`);
    }
    // Normalize -0 to 0 to match PostgreSQL JSONB / Java / Go canonical positive zero.
    const normalized = value === 0 ? 0 : value;
    return ok(JSON.stringify(normalized));
  },
};

export const SettingCodecs = {
  string(): SettingCodec<string> {
    return STRING_CODEC;
  },

  boolean(): SettingCodec<boolean> {
    return BOOLEAN_CODEC;
  },

  /** 32-bit signed integer (`-2147483648..2147483647`). Accepts zero-fraction floats (`12.0`). */
  int32(): SettingCodec<number> {
    return INT32_CODEC;
  },

  /** Alias for `int32()`. */
  integer(): SettingCodec<number> {
    return INT32_CODEC;
  },

  /** IEEE-754 safe integer (`Number.MIN_SAFE_INTEGER..Number.MAX_SAFE_INTEGER`). */
  safeInt(): SettingCodec<number> {
    return SAFE_INT_CODEC;
  },

  /** Exact signed 64-bit integer (`bigint`), preserving values beyond `Number.MAX_SAFE_INTEGER`. */
  int64(): SettingCodec<bigint> {
    return INT64_CODEC;
  },

  /** Finite IEEE-754 double (`number`). Accepts integer JSON numbers (`1` -> `1`). */
  number(): SettingCodec<number> {
    return FLOAT64_CODEC;
  },

  /** Alias for `number()`. */
  float64(): SettingCodec<number> {
    return FLOAT64_CODEC;
  },

  /** Closed set of string literals (enum). */
  enumValues<const V extends readonly [string, ...string[]]>(
    values: V,
    name = "Enum",
  ): SettingCodec<V[number]> {
    const allowed = new Set<string>(values);
    return {
      name,
      decode(rawJson: string): Result<V[number], string> {
        const strRes = STRING_CODEC.decode(rawJson);
        if (!strRes.ok) return strRes;
        if (!allowed.has(strRes.value)) {
          return err(`unknown value ${JSON.stringify(strRes.value)}; expected one of ${values.join(", ")}`);
        }
        return ok(strRes.value as V[number]);
      },
      encode(value: V[number]): Result<string, string> {
        if (typeof value !== "string" || !allowed.has(value)) {
          return err(`unknown value ${JSON.stringify(value)}; expected one of ${values.join(", ")}`);
        }
        return ok(JSON.stringify(value));
      },
    };
  },

  /** Typed JSON array codec preserving raw element slices (works with `int64`, objects, etc.). */
  array<T>(itemCodec: SettingCodec<T>, name = `List<${itemCodec.name}>`): SettingCodec<readonly T[]> {
    return {
      name,
      decode(rawJson: string): Result<readonly T[], string> {
        const elems = splitJsonArray(rawJson);
        if (!elems.ok) return elems;
        const out: T[] = [];
        for (let i = 0; i < elems.value.length; i++) {
          const item = itemCodec.decode(elems.value[i]!);
          if (!item.ok) {
            return err(`element [${i}]: ${item.error}`);
          }
          out.push(item.value);
        }
        return ok(out);
      },
      encode(value: readonly T[]): Result<string, string> {
        if (!Array.isArray(value)) {
          return err("value must be an array");
        }
        const parts: string[] = [];
        for (let i = 0; i < value.length; i++) {
          const enc = itemCodec.encode(value[i]!);
          if (!enc.ok) {
            return err(`element [${i}]: ${enc.error}`);
          }
          parts.push(enc.value);
        }
        return ok(`[${parts.join(",")}]`);
      },
    };
  },

  /** Wraps a field codec with a default value used when the field is missing or `null` in stored JSON. */
  withDefault<T>(codec: SettingCodec<T>, missingDefault: T): ObjectFieldSpec<T> {
    return { codec, missingDefault };
  },

  /**
   * Typed JSON object/record codec.
   * Rejects arrays and primitives; ignores unknown fields by default (`ignoreUnknown: true`);
   * uses `missingDefault` when specified on a field spec.
   */
  object<S extends ObjectFieldsSpec>(
    fields: S,
    opts?: ObjectCodecOptions,
  ): SettingCodec<InferObjectType<S>> {
    const name = opts?.name ?? "Object";
    const ignoreUnknown = opts?.ignoreUnknown ?? true;
    const fieldEntries: readonly {
      readonly key: string;
      readonly codec: SettingCodec<unknown>;
      readonly hasDefault: boolean;
      readonly missingDefault: unknown;
    }[] = Object.entries(fields).map(([key, spec]) => {
      if (isFieldSpec(spec)) {
        return {
          key,
          codec: spec.codec,
          hasDefault: spec.missingDefault !== undefined,
          missingDefault: spec.missingDefault,
        };
      }
      return {
        key,
        codec: spec as SettingCodec<unknown>,
        hasDefault: false,
        missingDefault: undefined,
      };
    });
    const knownKeys = new Set(fieldEntries.map((f) => f.key));

    return {
      name,
      decode(rawJson: string): Result<InferObjectType<S>, string> {
        const objRes = splitJsonObject(rawJson);
        if (!objRes.ok) return objRes;
        const rawMap = objRes.value;

        if (!ignoreUnknown) {
          for (const k of rawMap.keys()) {
            if (!knownKeys.has(k)) {
              return err(`unknown field ${JSON.stringify(k)}`);
            }
          }
        }

        const out: Record<string, unknown> = {};
        for (const f of fieldEntries) {
          const rawVal = rawMap.get(f.key);
          if (rawVal === undefined || isJsonNull(rawVal)) {
            if (f.hasDefault) {
              out[f.key] = cloneDefault(f.missingDefault);
              continue;
            }
            return err(`missing required field ${JSON.stringify(f.key)}`);
          }
          const dec = f.codec.decode(rawVal);
          if (!dec.ok) {
            return err(`field ${JSON.stringify(f.key)}: ${dec.error}`);
          }
          out[f.key] = dec.value;
        }
        return ok(out as InferObjectType<S>);
      },
      encode(value: InferObjectType<S>): Result<string, string> {
        if (typeof value !== "object" || value === null || Array.isArray(value)) {
          return err("value must be an object");
        }
        const record = value as Record<string, unknown>;
        const encoded = new Map<string, string>();
        for (const f of fieldEntries) {
          const fieldVal = record[f.key];
          if (fieldVal === undefined) {
            return err(`missing field ${JSON.stringify(f.key)}`);
          }
          const enc = f.codec.encode(fieldVal);
          if (!enc.ok) {
            return err(`field ${JSON.stringify(f.key)}: ${enc.error}`);
          }
          encoded.set(f.key, enc.value);
        }
        return ok(assembleJsonObject(encoded));
      },
    };
  },

  /** Arbitrary JSON value codec. */
  json(name = "Json"): SettingCodec<JsonValue> {
    return {
      name,
      decode(rawJson: string): Result<JsonValue, string> {
        const valid = validateRawJson(rawJson);
        if (!valid.ok) return valid;
        try {
          return ok(JSON.parse(valid.value) as JsonValue);
        } catch (e: unknown) {
          return err(e instanceof Error ? e.message : String(e));
        }
      },
      encode(value: JsonValue): Result<string, string> {
        if (value === undefined) {
          return err("value cannot be undefined");
        }
        try {
          const text = JSON.stringify(value);
          if (text === undefined) {
            return err("value is not JSON-serializable");
          }
          return ok(text);
        } catch (e: unknown) {
          return err(e instanceof Error ? e.message : String(e));
        }
      },
    };
  },

  /** Defines a custom codec over raw JSON slices. */
  custom<T>(codec: SettingCodec<T>): SettingCodec<T> {
    return codec;
  },
} as const;

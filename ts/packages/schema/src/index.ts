import {
  err,
  ok,
  type Result,
  type Violations,
} from "@seroni/core";
import { decodeValue, type DecodeContext } from "./decode.ts";

export * from "./decode.ts";
export { PENDING, fieldPath, readJson, type JsonFailure, type JsonMarks, type JsonRead } from "./json.ts";

export interface SchemaBase<T> {
  readonly kind: string;
  readonly _type?: T;
  readonly optional?: boolean;
  /**
   * Validation for a kind this package does not know: called by `validateSchema` (also inside
   * objects, arrays, unions and optionals) with the value, its path and a sink for issues.
   */
  check?(value: unknown, path: string, issues: SchemaIssue[]): void;
  /**
   * The whole decoding of a kind this package does not know (HTTP contract section 7.1), preferred
   * to `check`: `value` is undefined when the member is absent or null.
   */
  decode?(value: unknown, path: string, cx: DecodeContext): unknown;
  toJsonSchema(): Readonly<Record<string, unknown>>;
}

export type Static<S extends SchemaBase<unknown>> = NonNullable<S["_type"]> extends never
  ? S extends SchemaBase<infer T>
    ? T
    : never
  : S extends SchemaBase<infer T>
    ? T
    : never;

export interface StrOptions {
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly pattern?: RegExp;
}

export interface StrSchema extends SchemaBase<string> {
  readonly kind: "string";
  readonly options: StrOptions;
}

export function Str(options: StrOptions = {}): StrSchema {
  return {
    kind: "string",
    options,
    toJsonSchema() {
      const s: Record<string, unknown> = { type: "string" };
      if (options.minLength !== undefined) s["minLength"] = options.minLength;
      if (options.maxLength !== undefined) s["maxLength"] = options.maxLength;
      if (options.pattern !== undefined) s["pattern"] = options.pattern.source;
      return s;
    },
  };
}

export interface NumOptions {
  readonly minimum?: number;
  readonly maximum?: number;
}

export interface IntSchema extends SchemaBase<number> {
  readonly kind: "integer";
  readonly options: NumOptions;
}

/**
 * A whole number held exactly as a JS number: from -(2^53 - 1) to 2^53 - 1. A larger integer that
 * int64 holds is OUT_OF_RANGE; a member that takes Go's whole int64 range is `Int64` (@seroni/openapi).
 */
export function Int(options: NumOptions = {}): IntSchema {
  return {
    kind: "integer",
    options,
    toJsonSchema() {
      const s: Record<string, unknown> = { type: "integer" };
      if (options.minimum !== undefined) s["minimum"] = options.minimum;
      if (options.maximum !== undefined) s["maximum"] = options.maximum;
      return s;
    },
  };
}

export interface NumSchema extends SchemaBase<number> {
  readonly kind: "number";
  readonly options: NumOptions;
}

export function Num(options: NumOptions = {}): NumSchema {
  return {
    kind: "number",
    options,
    toJsonSchema() {
      const s: Record<string, unknown> = { type: "number" };
      if (options.minimum !== undefined) s["minimum"] = options.minimum;
      if (options.maximum !== undefined) s["maximum"] = options.maximum;
      return s;
    },
  };
}

export interface BoolSchema extends SchemaBase<boolean> {
  readonly kind: "boolean";
}

export function Bool(): BoolSchema {
  return {
    kind: "boolean",
    toJsonSchema() {
      return { type: "boolean" };
    },
  };
}

export interface LitSchema<V extends string | number | boolean | null> extends SchemaBase<V> {
  readonly kind: "literal";
  readonly value: V;
}

export function Lit<const V extends string | number | boolean | null>(value: V): LitSchema<V> {
  return {
    kind: "literal",
    value,
    toJsonSchema() {
      return { const: value };
    },
  };
}

export interface OptSchema<S extends SchemaBase<unknown>>
  extends SchemaBase<Static<S> | undefined> {
  readonly kind: "optional";
  readonly inner: S;
  readonly optional: true;
}

export function Opt<S extends SchemaBase<unknown>>(inner: S): OptSchema<S> {
  return {
    kind: "optional",
    inner,
    optional: true,
    toJsonSchema() {
      return inner.toJsonSchema();
    },
  };
}

export interface ArrOptions {
  readonly minItems?: number;
  readonly maxItems?: number;
}

export interface ArrSchema<S extends SchemaBase<unknown>> extends SchemaBase<readonly Static<S>[]> {
  readonly kind: "array";
  readonly item: S;
  readonly options: ArrOptions;
}

export function Arr<S extends SchemaBase<unknown>>(
  item: S,
  options: ArrOptions = {},
): ArrSchema<S> {
  return {
    kind: "array",
    item,
    options,
    toJsonSchema() {
      const s: Record<string, unknown> = {
        type: "array",
        items: item.toJsonSchema(),
      };
      if (options.minItems !== undefined) s["minItems"] = options.minItems;
      if (options.maxItems !== undefined) s["maxItems"] = options.maxItems;
      return s;
    },
  };
}

/** One of the variants; null when the member is absent or null. */
export interface UnionSchema<T extends readonly SchemaBase<unknown>[]>
  extends SchemaBase<Static<T[number]> | null> {
  readonly kind: "union";
  readonly variants: T;
}

export function Union<const T extends readonly SchemaBase<unknown>[]>(variants: T): UnionSchema<T> {
  return {
    kind: "union",
    variants,
    toJsonSchema() {
      return {
        anyOf: variants.map((v) => v.toJsonSchema()),
      };
    },
  };
}

type OptionalKeys<P extends Record<string, SchemaBase<unknown>>> = {
  [K in keyof P]: P[K] extends OptSchema<SchemaBase<unknown>> ? K : never;
}[keyof P];

type RequiredKeys<P extends Record<string, SchemaBase<unknown>>> = Exclude<keyof P, OptionalKeys<P>>;

type ObjStatic<P extends Record<string, SchemaBase<unknown>>> = {
  readonly [K in RequiredKeys<P>]: Static<P[K]>;
} & {
  readonly [K in OptionalKeys<P>]?: Exclude<Static<P[K]>, undefined>;
};

export interface ObjOptions {
  readonly additionalProperties?: boolean;
}

export interface ObjSchema<P extends Record<string, SchemaBase<unknown>>>
  extends SchemaBase<ObjStatic<P>> {
  readonly kind: "object";
  readonly properties: P;
  readonly additionalProperties: boolean;
}

/**
 * Closed-by-default wire object schema (`additionalProperties: false`).
 */
export function Obj<P extends Record<string, SchemaBase<unknown>>>(
  properties: P,
  options: ObjOptions = {},
): ObjSchema<P> {
  const additionalProperties = options.additionalProperties ?? false;
  return {
    kind: "object",
    properties,
    additionalProperties,
    toJsonSchema() {
      const props: Record<string, unknown> = {};
      const required: string[] = [];
      for (const [k, v] of Object.entries(properties)) {
        props[k] = v.toJsonSchema();
        if (v.kind !== "optional") {
          required.push(k);
        }
      }
      const schema: Record<string, unknown> = {
        type: "object",
        properties: props,
        additionalProperties,
      };
      if (required.length > 0) {
        schema["required"] = required;
      }
      return schema;
    },
  };
}

export type AnySchema =
  | StrSchema
  | IntSchema
  | NumSchema
  | BoolSchema
  | LitSchema<string | number | boolean | null>
  | OptSchema<SchemaBase<unknown>>
  | ArrSchema<SchemaBase<unknown>>
  | UnionSchema<readonly SchemaBase<unknown>[]>
  | ObjSchema<Record<string, SchemaBase<unknown>>>;

export interface SchemaIssue {
  readonly path: string;
  readonly code: string;
  readonly message: string;
}

/** Validates a value in memory: a decode failure is the one issue, else every rule that failed. The root's path is `$`. */
export function validateSchema<S extends SchemaBase<unknown>>(
  schema: S,
  input: unknown,
): Result<Static<S>, readonly SchemaIssue[]> {
  const d = decodeValue(schema, input);
  const found = d.stop !== undefined ? [d.stop] : d.violations;
  if (found.length > 0) return err(found.map((i) => (i.path === "" ? { ...i, path: "$" } : i)));
  return ok(d.value as Static<S>);
}

/**
 * Converts schema issues to Seroni's Violations map (field path -> "<code>: <message>", first error per field).
 */
export function issuesToViolations(issues: readonly SchemaIssue[]): Violations {
  const out: Record<string, string> = {};
  for (const issue of issues) {
    if (out[issue.path] === undefined) {
      out[issue.path] = `${issue.code}: ${issue.message}`;
    }
  }
  return out;
}

export function parseWithSchema<S extends SchemaBase<unknown>>(
  schema: S,
  input: unknown,
): Result<Static<S>, Violations> {
  const res = validateSchema(schema, input);
  if (!res.ok) {
    return err(issuesToViolations(res.error));
  }
  return res;
}

/**
 * Standard Schema v1 interface (https://standardschema.dev).
 */
export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (
      value: unknown,
    ) =>
      | { readonly value: Output; readonly issues?: undefined }
      | {
          readonly issues: readonly {
            readonly message: string;
            readonly path?: readonly (string | number)[];
          }[];
        };
  };
}

function splitIssuePath(path: string): readonly (string | number)[] {
  if (path === "$" || path.length === 0) return [];
  const segments: (string | number)[] = [];
  for (const part of path.split(".")) {
    const bracketRe = /([^[\]]+)|\[(\d+)\]/g;
    let m: RegExpExecArray | null;
    while ((m = bracketRe.exec(part)) !== null) {
      if (m[1] !== undefined) segments.push(m[1]);
      else if (m[2] !== undefined) segments.push(Number(m[2]));
    }
  }
  return segments;
}

/**
 * Adapts any `@seroni/schema` builder to Standard Schema v1 (for Nuxt UI / browser forms).
 */
export function toStandardSchema<S extends SchemaBase<unknown>>(
  schema: S,
): StandardSchemaV1<Static<S>, Static<S>> {
  return {
    "~standard": {
      version: 1,
      vendor: "seroni",
      validate(value: unknown) {
        const res = validateSchema(schema, value);
        if (res.ok) {
          return { value: res.value };
        }
        return {
          issues: res.error.map((i) => ({
            message: `${i.code}: ${i.message}`,
            path: splitIssuePath(i.path),
          })),
        };
      },
    },
  };
}

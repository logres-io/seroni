import type {
  AnySchema,
  DecodeContext,
  ObjSchema,
  SchemaBase,
  SchemaIssue,
  Static,
} from "@seroni/schema";
import { decodeIssues, decodeKind } from "./decode.ts";
import { inlineSchema } from "./emit.ts";

/** A rule the declaration cannot express: it runs after the type's own rules and documents nothing. */
export interface CustomRule<T> {
  readonly code: string;
  readonly message: string;
  readonly valid: (value: T) => boolean;
}

/** A custom rule whose test is a type guard: the value the handler sees is `N`. */
export interface NarrowingRule<T, N extends T> extends CustomRule<T> {
  readonly valid: (value: T) => value is N;
}

export interface TextOptions {
  readonly notBlank?: boolean;
  readonly minLength?: number;
  readonly maxLength?: number;
  /** Whole-string regular expression; the document carries `^(?:source)$`. */
  readonly pattern?: string;
  /** Written to the document as it is and tested unanchored (a registered value type's schema). */
  readonly rawPattern?: string;
  readonly oneOf?: readonly string[];
}

export interface TextSchema extends SchemaBase<string> {
  readonly kind: "text";
  readonly options: TextOptions;
  readonly regex?: RegExp;
  readonly rawRegex?: RegExp;
  readonly problems: readonly string[];
}

export interface Int32Options {
  readonly minimum?: number;
  readonly maximum?: number;
}

export interface Int32Schema extends SchemaBase<number> {
  readonly kind: "int32";
  readonly options: Int32Options;
}

export interface Int64Options {
  readonly minimum?: bigint | number;
  readonly maximum?: bigint | number;
}

/** A 64-bit integer as a `bigint`: the whole range Go's int64 accepts, read and written exactly. */
export interface Int64Schema extends SchemaBase<bigint> {
  readonly kind: "int64";
  readonly options: Int64Options;
}

export type FormatName = "date-time" | "date" | "duration" | "uuid" | "decimal" | "bytes";

export interface FormatSchema extends SchemaBase<string> {
  readonly kind: "format";
  readonly format: FormatName;
}

/**
 * One of the declared values, or `""` when a body leaves the member out or sends null (Go's zero
 * value). A rule that refuses `""` narrows the type: `Check(e, { ..., valid: (v) => v !== "" })`. A
 * path or query parameter is always one of the values.
 */
export interface EnumSchema<V extends string> extends SchemaBase<V | ""> {
  readonly kind: "enum";
  readonly values: readonly V[];
}

export interface MapSchema<S extends SchemaBase<unknown>>
  extends SchemaBase<Readonly<Record<string, Static<S>>>> {
  readonly kind: "map";
  readonly value: S;
}

export interface JsonSchema extends SchemaBase<unknown> {
  readonly kind: "json";
}

export interface UniqueSchema<S extends SchemaBase<unknown>> extends SchemaBase<readonly Static<S>[]> {
  readonly kind: "unique";
  readonly item: S;
  readonly options: { readonly minItems?: number; readonly maxItems?: number };
}

export interface RecOptions {
  readonly description?: string;
}

export interface RecSchema<P extends Record<string, SchemaBase<unknown>>>
  extends SchemaBase<Static<ObjSchema<P>>> {
  readonly kind: "record";
  readonly name: string;
  readonly properties: P;
  readonly options: RecOptions;
  /** Set on the copy a `Disc` makes of a variant. */
  readonly discriminator?: { readonly property: string; readonly value: string };
}

export type AnyRec = RecSchema<Record<string, SchemaBase<unknown>>>;

type VariantStatic<D extends string, V extends Record<string, AnyRec>> = {
  [K in keyof V & string]: { readonly [P in D]: K } & Static<V[K]>;
}[keyof V & string];

/** A tagged union; null when a body leaves it out or sends null (Go's nil interface). */
export interface DiscSchema<D extends string, V extends Record<string, AnyRec>>
  extends SchemaBase<VariantStatic<D, V> | null> {
  readonly kind: "disc";
  readonly name: string;
  readonly property: D;
  readonly variants: Readonly<Record<string, AnyRec>>;
}

/** One of the variants, tried in order; null when a body leaves it out or sends null (Go's nil interface). */
export interface OneOfSchema<V extends readonly SchemaBase<unknown>[]> extends SchemaBase<Static<V[number]> | null> {
  readonly kind: "oneof";
  readonly name: string;
  readonly variants: V;
}

export interface LazySchema<T> extends SchemaBase<T> {
  readonly kind: "lazy";
  readonly get: () => SchemaBase<T>;
}

export interface DefaultSchema<S extends SchemaBase<unknown>> extends SchemaBase<Static<S>> {
  readonly kind: "default";
  readonly inner: S;
  readonly value: Static<S>;
}

export interface DocSchema<S extends SchemaBase<unknown>> extends SchemaBase<Static<S>> {
  readonly kind: "doc";
  readonly inner: S;
  readonly description: string;
}

export interface CheckSchema<S extends SchemaBase<unknown>, T extends Static<S> = Static<S>> extends SchemaBase<T> {
  readonly kind: "check";
  readonly inner: S;
  readonly rule: CustomRule<Static<S>>;
}

export type Known =
  | AnySchema
  | TextSchema
  | Int32Schema
  | Int64Schema
  | FormatSchema
  | EnumSchema<string>
  | MapSchema<SchemaBase<unknown>>
  | JsonSchema
  | UniqueSchema<SchemaBase<unknown>>
  | AnyRec
  | DiscSchema<string, Record<string, AnyRec>>
  | OneOfSchema<readonly SchemaBase<unknown>[]>
  | LazySchema<unknown>
  | DefaultSchema<SchemaBase<unknown>>
  | DocSchema<SchemaBase<unknown>>
  | CheckSchema<SchemaBase<unknown>>;

function build<S extends SchemaBase<unknown>>(fields: Omit<S, "check" | "decode" | "toJsonSchema">): S {
  const self: Record<string, unknown> = { ...fields };
  self["check"] = (value: unknown, path: string, issues: SchemaIssue[]): void => {
    for (const issue of decodeIssues(self as unknown as S, value, path)) issues.push(issue);
  };
  self["decode"] = (value: unknown, path: string, cx: DecodeContext): unknown => decodeKind(self as unknown as S, value, path, cx);
  self["toJsonSchema"] = (): Readonly<Record<string, unknown>> => inlineSchema(self as unknown as S);
  return self as unknown as S;
}

function compile(source: string, whole: boolean, label: string, problems: string[]): RegExp | undefined {
  try {
    return new RegExp(whole ? `^(?:${source})$` : source);
  } catch {
    problems.push(`${label} '${source}' is not a valid regular expression`);
    return undefined;
  }
}

/** A string with rules: not blank, length bounds, a whole-string pattern, a closed set of values. */
export function Text(options: TextOptions = {}): TextSchema {
  const problems: string[] = [];
  const regex =
    options.pattern !== undefined ? compile(options.pattern, true, "the pattern", problems) : undefined;
  const rawRegex =
    options.rawPattern !== undefined ? compile(options.rawPattern, false, "the raw pattern", problems) : undefined;
  return build<TextSchema>({
    kind: "text",
    options,
    problems,
    ...(regex !== undefined ? { regex } : {}),
    ...(rawRegex !== undefined ? { rawRegex } : {}),
  });
}

/** A 32-bit integer (`int32`); `Int` from `@seroni/schema` is the 64-bit one (safe integers only). */
export function Int32(options: Int32Options = {}): Int32Schema {
  return build<Int32Schema>({ kind: "int32", options });
}

/**
 * A 64-bit integer as a `bigint` (`int64`), for values past 2^53 (ids, amounts in minor units).
 * `Int` from `@seroni/schema` is the same on the wire but a `number`, for ordinary counts.
 */
export function Int64(options: Int64Options = {}): Int64Schema {
  return build<Int64Schema>({ kind: "int64", options });
}

function format(name: FormatName): FormatSchema {
  return build<FormatSchema>({ kind: "format", format: name });
}

/** An ISO-8601 instant on the wire; the value stays the string. */
export const DateTime = (): FormatSchema => format("date-time");
export const DateOnly = (): FormatSchema => format("date");
/** An ISO-8601 duration such as `PT5M`. */
export const Duration = (): FormatSchema => format("duration");
export const Uuid = (): FormatSchema => format("uuid");
/** A decimal written as a JSON string in Go's plain form (`-?digits[.digits]`); other text is `DECIMAL_INVALID`, a JSON number is refused. */
export const Decimal = (): FormatSchema => format("decimal");
/** Base64 text (`contentEncoding: base64`). */
export const Bytes = (): FormatSchema => format("bytes");

export function Enum<const V extends readonly [string, ...string[]]>(values: V): EnumSchema<V[number]> {
  return build<EnumSchema<V[number]>>({ kind: "enum", values });
}

export function MapOf<S extends SchemaBase<unknown>>(value: S): MapSchema<S> {
  return build<MapSchema<S>>({ kind: "map", value });
}

/** Any JSON value (`{}` in the document). */
export function Json(): JsonSchema {
  return build<JsonSchema>({ kind: "json" });
}

/** An array whose items are unique (`uniqueItems: true`). */
export function UniqueArr<S extends SchemaBase<unknown>>(
  item: S,
  options: { readonly minItems?: number; readonly maxItems?: number } = {},
): UniqueSchema<S> {
  return build<UniqueSchema<S>>({ kind: "unique", item, options });
}

/**
 * A named record: one component of the document, closed to unknown properties. An absent or null
 * `Opt` property is left out. An anonymous `Obj` is refused in a document because it has no name.
 */
export function Rec<const P extends Record<string, SchemaBase<unknown>>>(
  name: string,
  properties: P,
  options: RecOptions = {},
): RecSchema<P> {
  return build<RecSchema<P>>({ kind: "record", name, properties, options });
}

/**
 * A union discriminated by a property: the component `name` is a `oneOf` of the variants, each a
 * component whose first property is the discriminator. Variants are keyed by the discriminator value.
 */
export function Disc<const D extends string, const V extends Record<string, AnyRec>>(
  name: string,
  property: D,
  variants: V,
): DiscSchema<D, V> {
  const copies: Record<string, AnyRec> = {};
  for (const [value, rec] of Object.entries(variants)) {
    copies[value] = build<AnyRec>({
      kind: "record",
      name: rec.name,
      properties: rec.properties,
      options: rec.options,
      discriminator: { property, value },
    });
  }
  return build<DiscSchema<D, V>>({ kind: "disc", name, property, variants: copies });
}

/**
 * A union without a discriminator, the component `name`: a `oneOf` of the variants in the given order,
 * records (the session answer) or scalars (`OneOf("FlagValue", [Bool(), Str()])`, as Go's `openapi.OneOf`).
 * A value is read as the first variant that takes it whole.
 */
export function OneOf<const V extends readonly SchemaBase<unknown>[]>(name: string, variants: V): OneOfSchema<V> {
  return build<OneOfSchema<V>>({ kind: "oneof", name, variants });
}

/** A late reference, for a record that contains itself. Annotate the constant's type. */
export function Lazy<T>(get: () => SchemaBase<T>): LazySchema<T> {
  return build<LazySchema<T>>({ kind: "lazy", get });
}

/** A query parameter's default, documented as the schema's `default`. Not for record properties. */
export function Dflt<S extends SchemaBase<unknown>>(inner: S, value: Static<S>): DefaultSchema<S> {
  return build<DefaultSchema<S>>({ kind: "default", inner, value });
}

/** Adds a `description` to the schema (beside the `$ref` for a component). */
export function Doc<S extends SchemaBase<unknown>>(inner: S, description: string): DocSchema<S> {
  return build<DocSchema<S>>({ kind: "doc", inner, description });
}

/**
 * Adds a rule the document cannot describe; it runs when the value is otherwise valid. A rule whose
 * test is a type guard gives the narrower type.
 */
export function Check<S extends SchemaBase<unknown>, N extends Static<S>>(inner: S, rule: NarrowingRule<Static<S>, N>): CheckSchema<S, N>;
export function Check<S extends SchemaBase<unknown>>(inner: S, rule: CustomRule<Static<S>>): CheckSchema<S>;
export function Check<S extends SchemaBase<unknown>>(inner: S, rule: CustomRule<Static<S>>): CheckSchema<S> {
  return build<CheckSchema<S>>({ kind: "check", inner, rule });
}

/** The framework's id value types, as the document writes them. */
export const ClientIdText = (): TextSchema => Text({ rawPattern: "^[A-Za-z0-9._-]{1,100}$" });
export const ApplicationCodeText = (): TextSchema => Text({ rawPattern: "^[a-z][a-z0-9-]*$" });
export const PrincipalIdText = (): TextSchema => Text({ notBlank: true });
export const CorrelationIdText = (): TextSchema => Text({ notBlank: true });

/** The component name of a generic record: `genericName("CursorPage", Widget)` is `CursorPageWidget`. */
export function genericName(base: string, ...args: readonly (SchemaBase<unknown> | string)[]): string {
  return base + args.map((a) => (typeof a === "string" ? a : label(a as Known))).join("");
}

function label(s: Known): string {
  switch (s.kind) {
    case "record":
    case "disc":
    case "oneof":
      return s.name;
    case "array":
    case "unique":
      return `List${label(s.item as Known)}`;
    case "map":
      return `Map${label(s.value as Known)}`;
    case "optional":
      return label(s.inner as Known);
    case "doc":
    case "check":
    case "default":
      return label(s.inner as Known);
    case "lazy":
      return label(s.get() as Known);
    case "string":
    case "text":
      return "String";
    case "integer":
    case "int64":
      return "Int64";
    case "int32":
      return "Int32";
    case "number":
      return "Double";
    case "boolean":
      return "Boolean";
    case "enum":
      return "Enum";
    case "format":
      return s.format === "date-time" ? "DateTime" : s.format[0]!.toUpperCase() + s.format.slice(1);
    default:
      return "Value";
  }
}

export { Arr, Bool, Int, Lit, Num, Opt, Str } from "@seroni/schema";

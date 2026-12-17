import { err, ok, startupError, type Result, type StartupError } from "@seroni/core";
import { stringifyJson } from "@seroni/http";
import type { SchemaBase } from "@seroni/schema";
import { decode } from "./decode.ts";
import type { AnyRec, Known } from "./kinds.ts";

export type Node = Record<string, unknown>;

export interface DeclaredError {
  readonly status: number;
  readonly code: string;
  readonly message: string;
}

/** What the emitter reads of an operation (OpenAPI contract sections 2 and 4). */
export interface OperationData {
  readonly id: string;
  readonly method: string;
  readonly path: string;
  readonly summary?: string;
  readonly description?: string;
  readonly tags: readonly string[];
  readonly params: Readonly<Record<string, SchemaBase<unknown>>>;
  readonly query: Readonly<Record<string, SchemaBase<unknown>>>;
  readonly body?: SchemaBase<unknown>;
  readonly response?: SchemaBase<unknown>;
  readonly status: number;
  readonly secured: boolean;
  readonly permission?: string;
  readonly operatorsOnly: boolean;
  /** The prefix of the group the operation was declared in. */
  readonly group?: string;
  readonly errors: readonly DeclaredError[];
  /** Descriptor mistakes found when the operation was made. */
  readonly problems: readonly string[];
}

export type SecurityKind = "cookie" | "header" | "bearer" | "basic" | "dpop";

export interface SecurityScheme {
  readonly kind: SecurityKind;
  readonly name?: string;
  readonly format?: string;
}

/** An API key in the named cookie. */
export const cookie = (name: string): SecurityScheme => ({ kind: "cookie", name });
/** An API key in the named header. */
export const header = (name: string): SecurityScheme => ({ kind: "header", name });
/** HTTP bearer authentication with a token format such as `JWT`. */
export const bearer = (format: string): SecurityScheme => ({ kind: "bearer", format });
export const httpBasic = (): SecurityScheme => ({ kind: "basic" });
/** The `DPoP` scheme (RFC 9449) carrying a field access token. */
export const dpop = (): SecurityScheme => ({ kind: "dpop" });

export interface SecurityDecl {
  readonly name: string;
  readonly scheme: SecurityScheme;
  readonly module?: string;
}

export interface DocumentSpec {
  readonly info?: { readonly title: string; readonly version: string };
  readonly operations: readonly OperationData[];
  readonly security?: readonly SecurityDecl[];
  /**
   * Leave out the two checks of the whole document (no info; a context operation with no scheme):
   * for a server's start-up check, which commonly has neither.
   */
  readonly operationsOnly?: boolean;
}

const KEYWORDS = [
  "$ref", "type", "const", "enum", "format", "contentEncoding", "pattern", "minLength", "maxLength",
  "minimum", "maximum", "items", "minItems", "maxItems", "uniqueItems", "properties", "required",
  "additionalProperties", "oneOf", "discriminator", "default", "description",
] as const;

const METHOD_ORDER = ["GET", "PUT", "POST", "DELETE", "PATCH"];
const SCHEME_NAME = /^[A-Za-z][A-Za-z0-9_-]*$/;
const COMPONENT_NAME = /^[A-Za-z][A-Za-z0-9_.-]*$/;
const PATH_NAME = /\{([a-z][A-Za-z0-9]*)\}/g;
const REF_PREFIX = "#/components/schemas/";
const ERROR_COMPONENT = "Error";
const DPOP_DESCRIPTION =
  "A FlowCatalyst field access token as `Authorization: DPoP <token>`, with a `DPoP` proof header (RFC 9449, ES256). The application answers `401` with a `DPoP-Nonce` header when the proof needs its nonce.";

export function codePointCompare(a: string, b: string): number {
  const x = Array.from(a);
  const y = Array.from(b);
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) {
    const d = (x[i] as string).codePointAt(0)! - (y[i] as string).codePointAt(0)!;
    if (d !== 0) return d;
  }
  return x.length - y.length;
}

function sortedKeys(m: ReadonlyMap<string, unknown> | ReadonlySet<string>): string[] {
  return [...(m instanceof Map ? m.keys() : (m as ReadonlySet<string>))].sort(codePointCompare);
}

/** Why a regular expression cannot be written into a JSON Schema pattern, or "" (OpenAPI contract section 5.4). */
export function ecmaProblem(source: string): string {
  let inClass = false;
  for (let i = 0; i < source.length; i++) {
    const c = source[i] as string;
    if (c === "\\") {
      const n = source[i + 1];
      if (n === undefined) return "it ends with a lone backslash";
      if ("AzQECZGhHVRXeaN".includes(n)) return `it uses \\${n}, which ECMA-262 lacks or reads differently`;
      if (n === "p" || n === "P") return `it uses \\${n}, a Unicode class ECMA-262 reads only with the u flag`;
      i++;
      continue;
    }
    if (inClass) {
      if (c === "[" && source[i + 1] === ":") return "it uses a POSIX class [[:...:]], which ECMA-262 lacks";
      if (c === "]") inClass = false;
      continue;
    }
    if (c === "[") {
      inClass = true;
      if (source[i + 1] === "^") i++;
      if (source[i + 1] === "]") return "it starts a character class with ']', which ECMA-262 reads as an empty class";
      continue;
    }
    if (c === "(" && source[i + 1] === "?") {
      const rest = source.slice(i + 2);
      if (rest.startsWith(":") || rest.startsWith("=") || rest.startsWith("!")) continue;
      if (rest.startsWith("P<")) return "it uses a named group (?P<...>), which ECMA-262 writes (?<...>)";
      if (rest.startsWith("<")) continue;
      return "it uses inline flags (?...)";
    }
  }
  return "";
}

function canonical(schema: Node): Node {
  const out: Node = {};
  for (const k of Object.keys(schema)) {
    if (!(KEYWORDS as readonly string[]).includes(k)) {
      throw new Error(`openapi: schema keyword '${k}' has no place in the keyword order`);
    }
  }
  for (const k of KEYWORDS) {
    if (!Object.hasOwn(schema, k)) continue;
    const v = schema[k];
    switch (k) {
      case "items":
        out[k] = canonical(v as Node);
        break;
      case "additionalProperties":
        out[k] = typeof v === "object" ? canonical(v as Node) : v;
        break;
      case "properties": {
        const props: Node = {};
        for (const [name, p] of Object.entries(v as Node)) props[name] = canonical(p as Node);
        out[k] = props;
        break;
      }
      case "oneOf":
        out[k] = (v as Node[]).map(canonical);
        break;
      case "discriminator": {
        const d = v as { propertyName: string; mapping: Record<string, string> };
        const mapping: Record<string, string> = {};
        for (const name of Object.keys(d.mapping).sort(codePointCompare)) mapping[name] = d.mapping[name] as string;
        out[k] = { propertyName: d.propertyName, mapping };
        break;
      }
      default:
        out[k] = v;
    }
  }
  return out;
}

function ref(name: string): Node {
  return { $ref: REF_PREFIX + name };
}

function errorSchema(): Node {
  return {
    type: "object",
    properties: {
      error: { type: "string" },
      message: { type: "string" },
      details: { type: "object", additionalProperties: { type: "string" } },
    },
    required: ["error", "message"],
    additionalProperties: false,
  };
}

interface Component {
  node: Node;
  text: string;
}

export interface Emitter {
  /** `read`: the schema describes what a request carries, so a bound of the reader is documented. */
  schema(s: SchemaBase<unknown>, path: string, read?: boolean): Node;
  readonly components: ReadonlyMap<string, Component>;
}

/**
 * `Int` holds a JS number, so a request's integer past 2^53 is OUT_OF_RANGE; a schema that is read
 * from a request says so. Where only a response holds one, the bare int64 stays (Go's document).
 */
const SAFE = Number.MAX_SAFE_INTEGER;

/** The components a request reaches: an emitter given them documents Int's range in exactly those. */
function requestComponents(read: readonly SchemaBase<unknown>[]): ReadonlySet<string> {
  const em = createEmitter([]);
  for (const s of read) em.schema(s, "", true);
  return new Set(em.components.keys());
}

/** The kind of a schema through the wrappers that add no shape of their own (doc, check, lazy). */
export function bareKind(s: SchemaBase<unknown>): Known {
  let cur = s as Known;
  for (let n = 0; n < 64; n++) {
    if (cur.kind === "doc" || cur.kind === "check") cur = cur.inner as Known;
    else if (cur.kind === "lazy") cur = cur.get() as Known;
    else break;
  }
  return cur;
}

export function createEmitter(problems: string[], read?: ReadonlySet<string>): Emitter {
  const components = new Map<string, Component>();
  let reading = false;
  const byIdentity = new Map<SchemaBase<unknown>, string>();
  const errorNode = canonical(errorSchema());
  components.set(ERROR_COMPONENT, { node: errorNode, text: stringifyJson(errorNode) });

  const problem = (message: string): void => {
    problems.push(message);
  };

  function component(s: SchemaBase<unknown>, name: string, path: string, body: () => Node): Node {
    const known = byIdentity.get(s);
    if (known !== undefined) return ref(known);
    if (!COMPONENT_NAME.test(name)) {
      problem(`${path}: '${name}' cannot be a component name (it must match [A-Za-z][A-Za-z0-9_.-]*)`);
      return {};
    }
    byIdentity.set(s, name);
    const existing = components.get(name);
    if (existing === undefined) components.set(name, { node: {}, text: "" });
    const outer = reading;
    if (read !== undefined) reading = read.has(name);
    const built = canonical(body());
    reading = outer;
    const text = stringifyJson(built);
    if (existing !== undefined) {
      if (existing.text !== text) {
        problem(
          `${path}: two types produce the component name ${name} with different shapes (rename one)`,
        );
      }
    } else {
      components.set(name, { node: built, text });
    }
    return ref(name);
  }

  function recBody(rec: AnyRec, path: string): Node {
    const properties: Node = {};
    const required: string[] = [];
    if (rec.discriminator !== undefined) {
      properties[rec.discriminator.property] = { type: "string", const: rec.discriminator.value };
      required.push(rec.discriminator.property);
    }
    for (const [key, prop] of Object.entries(rec.properties)) {
      const here = `${path}.${key}`;
      if (/^\d+$/.test(key)) {
        problem(`${here}: a property name of digits would change the order of the properties`);
        continue;
      }
      if (rec.discriminator?.property === key) {
        problem(`${here}: the field has the name of the discriminator property '${key}'`);
        continue;
      }
      const optional = (prop as Known).kind === "optional";
      properties[key] = node(prop, here);
      if (!optional) required.push(key);
    }
    const body: Node = { type: "object", properties };
    if (required.length > 0) body["required"] = required;
    body["additionalProperties"] = false;
    if (rec.options.description !== undefined) body["description"] = rec.options.description;
    return body;
  }

  function textNode(s: Extract<Known, { kind: "text" }>, path: string): Node {
    const o = s.options;
    const out: Node = { type: "string" };
    const pretty = (src: string | undefined, compileProblem: string | undefined): string | undefined => {
      if (src === undefined) return undefined;
      const why = ecmaProblem(src);
      if (why !== "") return `the pattern ${src} cannot be documented: ${why}; use Check`;
      return compileProblem;
    };
    for (const p of s.problems) {
      const src = p.includes("raw pattern") ? o.rawPattern : o.pattern;
      problem(`${path}: ${pretty(src, p) ?? p}`);
    }
    if (o.oneOf !== undefined) out["enum"] = [...o.oneOf];
    if (o.pattern !== undefined && o.rawPattern !== undefined) {
      problem(`${path}: two patterns apply to one value (${o.pattern} and ${o.rawPattern})`);
    }
    if (o.pattern !== undefined) {
      const why = ecmaProblem(o.pattern);
      if (why !== "") {
        if (s.problems.length === 0) problem(`${path}: the pattern ${o.pattern} cannot be documented: ${why}; use Check`);
      } else out["pattern"] = `^(?:${o.pattern})$`;
    } else if (o.rawPattern !== undefined) {
      out["pattern"] = o.rawPattern;
    } else if (o.notBlank === true) {
      out["pattern"] = "\\S";
    }
    const minLength = Math.max(o.notBlank === true ? 1 : 0, o.minLength ?? 0);
    if (o.notBlank === true || o.minLength !== undefined) out["minLength"] = minLength;
    if (o.maxLength !== undefined) out["maxLength"] = o.maxLength;
    return out;
  }

  function schema(input: SchemaBase<unknown>, path: string, read = false): Node {
    const outer = reading;
    reading = read;
    try {
      return node(input, path);
    } finally {
      reading = outer;
    }
  }

  function node(input: SchemaBase<unknown>, path: string): Node {
    const s = input as Known;
    switch (s.kind) {
      case "string": {
        const out: Node = { type: "string" };
        if (s.options.minLength !== undefined) out["minLength"] = s.options.minLength;
        if (s.options.maxLength !== undefined) out["maxLength"] = s.options.maxLength;
        if (s.options.pattern !== undefined) out["pattern"] = s.options.pattern.source;
        return out;
      }
      case "text":
        return textNode(s, path);
      case "integer": {
        const out: Node = { type: "integer", format: "int64" };
        const { minimum, maximum } = s.options;
        if (reading) {
          out["minimum"] = Math.max(minimum ?? -SAFE, -SAFE);
          out["maximum"] = Math.min(maximum ?? SAFE, SAFE);
        } else {
          if (minimum !== undefined) out["minimum"] = minimum;
          if (maximum !== undefined) out["maximum"] = maximum;
        }
        return out;
      }
      case "int64": {
        const out: Node = { type: "integer", format: "int64" };
        if (s.options.minimum !== undefined) out["minimum"] = s.options.minimum;
        if (s.options.maximum !== undefined) out["maximum"] = s.options.maximum;
        return out;
      }
      case "int32": {
        const out: Node = { type: "integer", format: "int32" };
        if (s.options.minimum !== undefined) out["minimum"] = s.options.minimum;
        if (s.options.maximum !== undefined) out["maximum"] = s.options.maximum;
        return out;
      }
      case "number": {
        const out: Node = { type: "number", format: "double" };
        if (s.options.minimum !== undefined) out["minimum"] = s.options.minimum;
        if (s.options.maximum !== undefined) out["maximum"] = s.options.maximum;
        return out;
      }
      case "boolean":
        return { type: "boolean" };
      case "literal": {
        if (s.value === null) {
          problem(`${path}: a null literal is not documented (nothing is nullable)`);
          return {};
        }
        const type = typeof s.value === "number" ? (Number.isInteger(s.value) ? "integer" : "number") : typeof s.value;
        return { type, const: s.value };
      }
      case "format":
        if (s.format === "bytes") return { type: "string", contentEncoding: "base64" };
        return { type: "string", format: s.format };
      case "enum":
        return { type: "string", enum: [...s.values] };
      case "json":
        return {};
      case "array":
      case "unique": {
        const out: Node = { type: "array", items: node(s.item, `${path}[]`) };
        if (s.options.minItems !== undefined) out["minItems"] = s.options.minItems;
        if (s.options.maxItems !== undefined) out["maxItems"] = s.options.maxItems;
        if (s.kind === "unique") out["uniqueItems"] = true;
        return out;
      }
      case "map":
        return { type: "object", additionalProperties: node(s.value, `${path}{}`) };
      case "optional":
        return node(s.inner, path);
      case "doc": {
        const out = node(s.inner, path);
        out["description"] = s.description;
        return out;
      }
      case "check":
        return node(s.inner, path);
      case "lazy":
        return node(s.get(), path);
      case "default":
        problem(`${path}: a default belongs to a query parameter, not to a record property`);
        return node(s.inner, path);
      case "record":
        return component(s, s.name, path, () => recBody(s, path));
      case "disc":
        return component(s, s.name, path, () => {
          const names = Object.keys(s.variants).sort(codePointCompare);
          if (names.length < 2) problem(`${path}: a discriminated union needs at least two variants`);
          const oneOf: Node[] = [];
          const mapping: Record<string, string> = {};
          for (const value of names) {
            const variant = s.variants[value] as AnyRec;
            const r = component(variant, variant.name, `${path}.${variant.name}`, () =>
              recBody(variant, `${path}.${variant.name}`),
            );
            oneOf.push(r);
            mapping[value] = r["$ref"] as string;
          }
          return { oneOf, discriminator: { propertyName: s.property, mapping } };
        });
      case "oneof":
        return component(s, s.name, path, () => {
          if (s.variants.length < 2) problem(`${path}: a oneOf needs at least two variants`);
          return {
            oneOf: s.variants.map((v, i) => {
              const k = v as Known;
              return k.kind === "record" ? node(k, `${path}.${k.name}`) : node(k, `${path}[${i}]`);
            }),
          };
        });
      case "object":
        problem(`${path}: an anonymous object has no component name; declare it with Rec(name, ...)`);
        return {};
      case "union":
        problem(`${path}: Union is not described; use Disc (a discriminator) or OneOf`);
        return {};
      default:
        problem(`${path}: the schema kind '${(s as { kind: string }).kind}' cannot be described`);
        return {};
    }
  }

  return { schema, components };
}

/** The schema with its references into `#/components/schemas`; for a component, the component's body. */
export function inlineSchema(s: SchemaBase<unknown>): Node {
  const problems: string[] = [];
  const em = createEmitter(problems);
  const node = canonical(em.schema(s, "", true));
  const name = typeof node["$ref"] === "string" ? (node["$ref"] as string).slice(REF_PREFIX.length) : undefined;
  return name !== undefined ? (em.components.get(name)?.node ?? node) : node;
}

// ---- operations -------------------------------------------------------------------------------------

export interface ParamModel {
  readonly name: string;
  readonly required: boolean;
  readonly list: boolean;
  readonly schema: Node;
}

export interface OperationModel {
  readonly path: readonly ParamModel[];
  readonly query: readonly ParamModel[];
  readonly body?: Node;
  readonly response?: Node;
  /** Every component the schemas above reach, by name. */
  readonly components: Readonly<Record<string, Node>>;
}

export interface QueryShape {
  readonly element: SchemaBase<unknown>;
  readonly required: boolean;
  readonly list: boolean;
  readonly hasDefault: boolean;
  readonly defaultValue?: unknown;
}

export function queryShape(s: SchemaBase<unknown>): QueryShape {
  let cur = s as Known;
  let required = true;
  let hasDefault = false;
  let defaultValue: unknown;
  for (let n = 0; n < 8; n++) {
    if (cur.kind === "optional") {
      required = false;
      cur = cur.inner as Known;
    } else if (cur.kind === "default") {
      required = false;
      hasDefault = true;
      defaultValue = cur.value;
      cur = cur.inner as Known;
    } else if (cur.kind === "doc" || cur.kind === "check") {
      cur = cur.inner as Known;
    } else break;
  }
  const bare = bareKind(cur);
  if (bare.kind === "array") {
    return { element: bare.item, required, list: true, hasDefault, defaultValue };
  }
  return { element: cur, required, list: false, hasDefault, defaultValue };
}

const SCALAR_KINDS = new Set(["string", "text", "int32", "integer", "int64", "enum", "boolean"]);

export function isScalarParam(s: SchemaBase<unknown>): boolean {
  return SCALAR_KINDS.has(bareKind(s).kind);
}

/** What a request of the operation carries: its parameters and its body. */
function readSchemas(op: OperationData): SchemaBase<unknown>[] {
  return [...Object.values(op.params), ...Object.values(op.query), ...(op.body !== undefined ? [op.body] : [])];
}

function patternNames(path: string): string[] {
  return [...path.matchAll(PATH_NAME)].map((m) => m[1] as string);
}

export function buildOperation(
  em: Emitter,
  op: OperationData,
  schemes: readonly string[],
  problems: string[],
): Node {
  const label = op.id !== "" ? op.id : `${op.method} ${op.path}`;
  const o: Node = { operationId: op.id };
  if (op.summary !== undefined && op.summary !== "") o["summary"] = op.summary;
  if (op.description !== undefined && op.description !== "") o["description"] = op.description;
  if (op.tags.length > 0) o["tags"] = [...op.tags];
  const parameters: Node[] = [];
  for (const name of patternNames(op.path)) {
    const p = op.params[name];
    if (p === undefined) continue;
    if (!isScalarParam(p)) {
      problems.push(`${label}.path.${name}: a path parameter is a string, an int32, an int64 or an enum`);
      continue;
    }
    parameters.push({ name, in: "path", required: true, schema: canonical(em.schema(p, `${label}.path.${name}`, true)) });
  }
  for (const [name, q] of Object.entries(op.query)) {
    const shape = queryShape(q);
    const here = `${label}.query.${name}`;
    if (!isScalarParam(shape.element)) {
      problems.push(`${here}: a query parameter is a string, an int32, an int64, a boolean or an enum, or a list of one`);
      continue;
    }
    const element = em.schema(shape.element, here, true);
    const param: Node = { name, in: "query", required: shape.required && !shape.list };
    if (shape.list) {
      param["style"] = "form";
      param["explode"] = true;
      param["schema"] = canonical({ type: "array", items: element });
    } else {
      if (shape.hasDefault) {
        const check = decode(shape.element, shape.defaultValue);
        if (check.stop !== undefined || check.violations.length > 0) {
          problems.push(`${here}: the default is not a value of the parameter`);
        } else {
          element["default"] = shape.defaultValue;
        }
      }
      param["schema"] = canonical(element);
    }
    parameters.push(param);
  }
  if (parameters.length > 0) o["parameters"] = parameters;
  if (op.body !== undefined) {
    const s = em.schema(op.body, `${label}.body`, true);
    if (Object.keys(s).length > 0 && s["$ref"] === undefined) {
      problems.push(`${label}.body: a request body is a record or a union`);
    }
    o["requestBody"] = { required: true, content: { "application/json": { schema: canonical(s) } } };
  }
  const responses: Node = {};
  if (op.response !== undefined) {
    const s = em.schema(op.response, `${label}.response`);
    if (Object.keys(s).length > 0 && s["$ref"] === undefined) {
      problems.push(`${label}.response: a response is a record, a union or nothing (204); never a map, a list or a primitive at the top level`);
    }
    responses[String(op.status)] = {
      description: op.status === 201 ? "Created" : op.status === 202 ? "Accepted" : "OK",
      content: { "application/json": { schema: canonical(s) } },
    };
  } else {
    responses["204"] = { description: "No Content" };
  }
  const declared = new Map<number, DeclaredError[]>();
  for (const e of op.errors) declared.set(e.status, [...(declared.get(e.status) ?? []), e]);
  const statuses = new Set<number>();
  const hasParams = Object.keys(op.params).length > 0 || Object.keys(op.query).length > 0;
  if (op.body !== undefined || hasParams) statuses.add(400);
  if (op.secured) {
    statuses.add(401);
    statuses.add(403);
  }
  if (op.body !== undefined) {
    statuses.add(413);
    statuses.add(415);
  }
  for (const e of op.errors) statuses.add(e.status);
  for (const status of [...statuses].sort((a, b) => a - b)) {
    const errs = declared.get(status);
    if (errs === undefined) {
      responses[String(status)] = { $ref: "#/components/responses/Error" };
      continue;
    }
    const lines = errs.map((e) => `${e.code}: ${e.message}`).sort(codePointCompare);
    responses[String(status)] = {
      description: lines.join("\n"),
      content: { "application/json": { schema: ref(ERROR_COMPONENT) } },
    };
  }
  responses["default"] = { $ref: "#/components/responses/Error" };
  o["responses"] = responses;
  if (op.secured && schemes.length > 0) o["security"] = schemes.map((n) => ({ [n]: [] }));
  if (op.permission !== undefined) o["x-fw-permission"] = op.permission;
  if (op.operatorsOnly) o["x-fw-operators-only"] = true;
  return o;
}

function schemeNode(s: SecurityScheme): Node {
  switch (s.kind) {
    case "cookie":
      return { type: "apiKey", in: "cookie", name: s.name };
    case "header":
      return { type: "apiKey", in: "header", name: s.name };
    case "bearer":
      return { type: "http", scheme: "bearer", bearerFormat: s.format };
    case "basic":
      return { type: "http", scheme: "basic" };
    case "dpop":
      return { type: "http", scheme: "DPoP", bearerFormat: "fc-field+jwt", description: DPOP_DESCRIPTION };
  }
}

function schemeOrder(names: readonly string[]): string[] {
  const out: string[] = [];
  if (names.includes("session")) out.push("session");
  if (names.includes("bearer")) out.push("bearer");
  return [...out, ...names.filter((n) => n !== "session" && n !== "bearer").sort(codePointCompare)];
}

function shapeKey(op: OperationData): string {
  return `${op.method} ${op.path.replace(PATH_NAME, "{}")}`;
}

/** Writes the OpenAPI 3.1 document, or every problem found (OpenAPI contract sections 4 to 8). */
export function emitDocument(spec: DocumentSpec): Result<string, StartupError> {
  const problems: string[] = [];
  const securityByName = new Map<string, SecurityScheme>();
  for (const d of spec.security ?? []) {
    if (!SCHEME_NAME.test(d.name)) {
      problems.push(`security scheme '${d.name}' must match [A-Za-z][A-Za-z0-9_-]*`);
    } else if (securityByName.has(d.name)) {
      problems.push(`security scheme '${d.name}' is contributed twice (module '${d.module ?? ""}')`);
    } else {
      securityByName.set(d.name, d.scheme);
    }
  }
  if (spec.info === undefined && spec.operationsOnly !== true) {
    problems.push("the document has no info: give a title and a version");
  }
  const em = createEmitter(problems, requestComponents(spec.operations.flatMap(readSchemas)));
  const order = schemeOrder([...securityByName.keys()]);
  const paths = new Map<string, Map<string, Node>>();
  const ids = new Map<string, OperationData>();
  const shapes = new Map<string, OperationData>();
  const tags = new Set<string>();
  for (const op of spec.operations) {
    const label = op.id !== "" ? op.id : `${op.method} ${op.path}`;
    for (const p of op.problems) problems.push(`${label}: ${p}`);
    if (op.id !== "") {
      const first = ids.get(op.id);
      if (first !== undefined) {
        problems.push(
          first === op
            ? `${op.id}: the operation is declared twice`
            : `${op.id}: two operations have this id (${first.method} ${first.path} and ${op.method} ${op.path})`,
        );
        continue;
      }
      ids.set(op.id, op);
    }
    const key = shapeKey(op);
    const same = shapes.get(key);
    if (same !== undefined) {
      problems.push(`${label}: ${op.method} ${op.path} collides with ${same.id !== "" ? same.id : `${same.method} ${same.path}`}`);
      continue;
    }
    shapes.set(key, op);
    if (op.problems.length > 0) continue;
    if (op.secured && securityByName.size === 0 && spec.operationsOnly !== true) {
      problems.push(
        `${label}: the operation requires a context but no security scheme was contributed; say how callers authenticate (the module that resolves the context contributes them)`,
      );
    }
    for (const t of op.tags) tags.add(t);
    const methods = paths.get(op.path) ?? new Map<string, Node>();
    paths.set(op.path, methods);
    methods.set(op.method, buildOperation(em, op, order, problems));
  }
  if (problems.length > 0) return err(startupError([...new Set(problems)]));

  const pathsNode: Node = {};
  for (const p of sortedKeys(paths)) {
    const item: Node = {};
    for (const m of METHOD_ORDER) {
      const o = paths.get(p)?.get(m);
      if (o !== undefined) item[m.toLowerCase()] = o;
    }
    pathsNode[p] = item;
  }
  const schemas: Node = {};
  for (const name of sortedKeys(em.components)) schemas[name] = em.components.get(name)?.node;
  const components: Node = {
    schemas,
    responses: {
      [ERROR_COMPONENT]: {
        description: "Error",
        content: { "application/json": { schema: ref(ERROR_COMPONENT) } },
      },
    },
  };
  if (order.length > 0) {
    const schemes: Node = {};
    for (const n of order) schemes[n] = schemeNode(securityByName.get(n) as SecurityScheme);
    components["securitySchemes"] = schemes;
  }
  const doc: Node = {
    openapi: "3.1.0",
    info: { title: spec.info?.title ?? "", version: spec.info?.version ?? "" },
    paths: pathsNode,
    components,
  };
  if (tags.size > 0) doc["tags"] = sortedKeys(tags).map((name) => ({ name }));
  return ok(`${stringifyJson(doc, 2)}\n`);
}

/**
 * The schemas of one operation as an adapter needs them (the MCP tool's arguments): each part's
 * schema with references into `#/components/schemas/X`, and the components they reach.
 */
export function describeOperation(op: OperationData): Result<OperationModel, StartupError> {
  const problems: string[] = [...op.problems];
  const em = createEmitter(problems, requestComponents(readSchemas(op)));
  const label = op.id !== "" ? op.id : `${op.method} ${op.path}`;
  const path: ParamModel[] = [];
  for (const name of patternNames(op.path)) {
    const p = op.params[name];
    if (p === undefined) continue;
    path.push({ name, required: true, list: false, schema: canonical(em.schema(p, `${label}.path.${name}`, true)) });
  }
  const query: ParamModel[] = [];
  for (const [name, q] of Object.entries(op.query)) {
    const shape = queryShape(q);
    const element = em.schema(shape.element, `${label}.query.${name}`, true);
    if (shape.hasDefault) element["default"] = shape.defaultValue;
    query.push({
      name,
      required: shape.required && !shape.list,
      list: shape.list,
      schema: canonical(shape.list ? { type: "array", items: element } : element),
    });
  }
  const body = op.body !== undefined ? canonical(em.schema(op.body, `${label}.body`, true)) : undefined;
  const response = op.response !== undefined ? canonical(em.schema(op.response, `${label}.response`)) : undefined;
  if (problems.length > 0) return err(startupError([...new Set(problems)]));
  const reached: Record<string, Node> = {};
  for (const name of sortedKeys(em.components)) {
    if (name !== ERROR_COMPONENT) reached[name] = em.components.get(name)?.node as Node;
  }
  return ok({ path, query, ...(body !== undefined ? { body } : {}), ...(response !== undefined ? { response } : {}), components: reached });
}

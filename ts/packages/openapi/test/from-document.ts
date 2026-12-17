import { permission } from "@seroni/core";
import type { SchemaBase } from "@seroni/schema";
import {
  Arr,
  Bool,
  Bytes,
  DateOnly,
  DateTime,
  Decimal,
  Dflt,
  Disc,
  Doc,
  Duration,
  Enum,
  Int32,
  Int64,
  Json,
  Lit,
  MapOf,
  Num,
  OneOf,
  Opt,
  Rec,
  Str,
  Text,
  UniqueArr,
  Uuid,
  bearer,
  cookie,
  dpop,
  header,
  httpBasic,
  operation,
  type AnyRec,
  type SecurityDecl,
  type OperationData,
} from "../src/index.ts";

type J = Record<string, unknown>;

/**
 * Reads an emitted document back into operations and security schemes, so the emitter can be
 * run over documents too large to write out by hand (the orders-demo admin document).
 */
export function fromDocument(doc: J): {
  info: { title: string; version: string };
  operations: OperationData[];
  security: SecurityDecl[];
} {
  const components = (doc["components"] as J)["schemas"] as Record<string, J>;
  const memo = new Map<string, SchemaBase<unknown>>();

  function component(name: string): SchemaBase<unknown> {
    const known = memo.get(name);
    if (known !== undefined) return known;
    const node = components[name] as J;
    let built: SchemaBase<unknown>;
    if (node["oneOf"] !== undefined) {
      const refs = (node["oneOf"] as J[]).map((r) => String(r["$ref"]).split("/").pop() as string);
      const disc = node["discriminator"] as { propertyName: string; mapping: Record<string, string> } | undefined;
      if (disc !== undefined) {
        const variants: Record<string, AnyRec> = {};
        for (const [value, target] of Object.entries(disc.mapping)) {
          variants[value] = record(target.split("/").pop() as string, disc.propertyName);
        }
        built = Disc(name, disc.propertyName, variants);
      } else {
        built = OneOf(name, refs.map((r) => record(r)) as [AnyRec, AnyRec]);
      }
    } else {
      built = record(name);
    }
    memo.set(name, built);
    return built;
  }

  function record(name: string, skip?: string): AnyRec {
    const node = components[name] as J;
    const required = new Set((node["required"] as string[] | undefined) ?? []);
    const props: Record<string, SchemaBase<unknown>> = {};
    for (const [key, p] of Object.entries(node["properties"] as Record<string, J>)) {
      if (key === skip) continue;
      const s = schema(p);
      props[key] = required.has(key) ? s : Opt(s);
    }
    return Rec(name, props) as unknown as AnyRec;
  }

  function schema(n: J): SchemaBase<unknown> {
    let out = inner(n);
    if (typeof n["description"] === "string" && n["$ref"] === undefined) out = Doc(out, n["description"]);
    return out;
  }

  function bounds(n: J): { minimum?: number; maximum?: number } {
    return {
      ...(n["minimum"] !== undefined ? { minimum: n["minimum"] as number } : {}),
      ...(n["maximum"] !== undefined ? { maximum: n["maximum"] as number } : {}),
    };
  }

  function inner(n: J): SchemaBase<unknown> {
    if (typeof n["$ref"] === "string") return component(n["$ref"].split("/").pop() as string);
    if (n["const"] !== undefined) return Lit(n["const"] as string | number | boolean);
    if (n["enum"] !== undefined && n["type"] === "string" && n["pattern"] === undefined) {
      return Enum(n["enum"] as [string, ...string[]]);
    }
    switch (n["type"]) {
      case undefined:
        return Json();
      case "boolean":
        return Bool();
      case "integer":
        // the document's int64 is Go's: the whole range, so Int64 (Int documents its own range in a request)
        return n["format"] === "int32" ? Int32(bounds(n)) : Int64(bounds(n));
      case "number":
        return Num(bounds(n));
      case "array": {
        const o = {
          ...(n["minItems"] !== undefined ? { minItems: n["minItems"] as number } : {}),
          ...(n["maxItems"] !== undefined ? { maxItems: n["maxItems"] as number } : {}),
        };
        const item = schema(n["items"] as J);
        return n["uniqueItems"] === true ? UniqueArr(item, o) : Arr(item, o);
      }
      case "object":
        return MapOf(schema(n["additionalProperties"] as J));
      default:
        return stringSchema(n);
    }
  }

  function stringSchema(n: J): SchemaBase<unknown> {
    switch (n["format"]) {
      case "date-time":
        return DateTime();
      case "date":
        return DateOnly();
      case "duration":
        return Duration();
      case "uuid":
        return Uuid();
      case "decimal":
        return Decimal();
    }
    if (n["contentEncoding"] === "base64") return Bytes();
    const pattern = n["pattern"] as string | undefined;
    const minLength = n["minLength"] as number | undefined;
    const maxLength = n["maxLength"] as number | undefined;
    if (pattern === undefined && minLength === undefined && maxLength === undefined && n["enum"] === undefined) {
      return Str();
    }
    const options: {
      notBlank?: boolean;
      minLength?: number;
      maxLength?: number;
      pattern?: string;
      rawPattern?: string;
      oneOf?: string[];
    } = {};
    if (pattern === "\\S" && minLength === 1) options.notBlank = true;
    else if (pattern !== undefined && pattern.startsWith("^(?:") && pattern.endsWith(")$")) {
      options.pattern = pattern.slice(4, -2);
      if (minLength !== undefined) options.minLength = minLength;
    } else {
      if (pattern !== undefined) options.rawPattern = pattern;
      if (minLength !== undefined) options.minLength = minLength;
    }
    if (maxLength !== undefined) options.maxLength = maxLength;
    if (n["enum"] !== undefined) options.oneOf = n["enum"] as string[];
    return Text(options);
  }

  const schemes = ((doc["components"] as J)["securitySchemes"] ?? {}) as Record<string, J>;
  const security: SecurityDecl[] = Object.entries(schemes).map(([name, s]) => {
    if (s["type"] === "apiKey") {
      return { name, scheme: s["in"] === "cookie" ? cookie(s["name"] as string) : header(s["name"] as string) };
    }
    if (s["scheme"] === "bearer") return { name, scheme: bearer(s["bearerFormat"] as string) };
    if (s["scheme"] === "DPoP") return { name, scheme: dpop() };
    return { name, scheme: httpBasic() };
  });

  const bodyOf = (m: J | undefined): SchemaBase<unknown> | undefined => {
    const content = m?.["content"] as J | undefined;
    const s = (content?.["application/json"] as J | undefined)?.["schema"] as J | undefined;
    return s === undefined ? undefined : schema(s);
  };

  const operations: OperationData[] = [];
  for (const [path, item] of Object.entries(doc["paths"] as Record<string, Record<string, J>>)) {
    for (const [method, o] of Object.entries(item)) {
      const params: Record<string, SchemaBase<unknown>> = {};
      const query: Record<string, SchemaBase<unknown>> = {};
      for (const p of (o["parameters"] as J[] | undefined) ?? []) {
        const s = p["schema"] as J;
        if (p["in"] === "path") {
          params[p["name"] as string] = schema(s);
        } else if (p["style"] === "form") {
          query[p["name"] as string] = Arr(schema(s["items"] as J));
        } else if (s["default"] !== undefined) {
          const { default: value, ...rest } = s;
          query[p["name"] as string] = Dflt(schema(rest), value as never);
        } else {
          query[p["name"] as string] = p["required"] === true ? schema(s) : Opt(schema(s));
        }
      }
      const responses = o["responses"] as Record<string, J>;
      const success = Object.keys(responses).find((k) => /^2/.test(k)) as string;
      const errors: { status: number; code: string; message: string }[] = [];
      for (const [status, r] of Object.entries(responses)) {
        if (/^[45]/.test(status) && typeof r["description"] === "string") {
          for (const line of r["description"].split("\n")) {
            const at = line.indexOf(": ");
            errors.push({ status: Number(status), code: line.slice(0, at), message: line.slice(at + 2) });
          }
        }
      }
      const perm = o["x-fw-permission"] as string | undefined;
      const response = bodyOf(responses[success]);
      const body = bodyOf(o["requestBody"] as J | undefined);
      const spec = {
        id: o["operationId"] as string,
        method: method.toUpperCase() as "GET",
        path,
        ...(o["summary"] !== undefined ? { summary: o["summary"] as string } : {}),
        ...(o["description"] !== undefined ? { description: o["description"] as string } : {}),
        ...(o["tags"] !== undefined ? { tags: o["tags"] as string[] } : {}),
        params,
        query,
        ...(body !== undefined ? { body } : {}),
        ...(response !== undefined ? { response } : {}),
        status: Number(success) as 200,
        ...(o["security"] !== undefined
          ? {
              auth: {
                context: true as const,
                ...(perm !== undefined ? { permission: permission(perm) } : {}),
                ...(o["x-fw-operators-only"] === true ? { operatorsOnly: true as const } : {}),
              },
            }
          : {}),
        errors,
      };
      operations.push(operation(spec as never) as OperationData);
    }
  }
  return { info: doc["info"] as { title: string; version: string }, operations, security };
}

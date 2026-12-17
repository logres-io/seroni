import {
  err,
  ok,
  serviceError,
  type Result,
  type ServiceError,
  type StartupProblem,
} from "@seroni/core";
import type { HttpMethod, Route } from "./types.ts";

export type SegmentKind = "static" | "param" | "wildcard";

export interface ParsedSegment {
  readonly kind: SegmentKind;
  readonly value: string;
}

export interface CompiledRoute {
  readonly route: Route;
  readonly segments: readonly ParsedSegment[];
  readonly paramNames: readonly string[];
  readonly shapeKey: string;
}

const PARAM_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_]*$/;

export function parseRoutePattern(path: string): Result<
  {
    readonly segments: readonly ParsedSegment[];
    readonly paramNames: readonly string[];
    readonly shapeKey: string;
  },
  string
> {
  if (!path.startsWith("/")) {
    return err(`Route path '${path}' must start with '/'`);
  }
  const rawSegments = path.slice(1).split("/");
  const segments: ParsedSegment[] = [];
  const paramNames: string[] = [];
  const seenParams = new Set<string>();
  const shapeParts: string[] = [];

  for (let i = 0; i < rawSegments.length; i++) {
    const raw = rawSegments[i]!;
    if (raw === "*") {
      if (i !== rawSegments.length - 1) {
        return err(`Route path '${path}': wildcard '*' is only allowed as the trailing segment`);
      }
      segments.push({ kind: "wildcard", value: "*" });
      shapeParts.push("*");
      continue;
    }

    let paramName: string | undefined;
    if (raw.startsWith(":") && raw.length > 1) {
      paramName = raw.slice(1);
    } else if (raw.startsWith("{") && raw.endsWith("}") && raw.length > 2) {
      paramName = raw.slice(1, -1);
    }

    if (paramName !== undefined) {
      if (!PARAM_NAME_RE.test(paramName)) {
        return err(`Route path '${path}': invalid parameter name '${paramName}'`);
      }
      if (seenParams.has(paramName)) {
        return err(`Route path '${path}': duplicate parameter name '${paramName}'`);
      }
      seenParams.add(paramName);
      paramNames.push(paramName);
      segments.push({ kind: "param", value: paramName });
      shapeParts.push(":param");
    } else {
      segments.push({ kind: "static", value: raw });
      shapeParts.push(raw);
    }
  }

  return ok({
    segments,
    paramNames,
    shapeKey: `/${shapeParts.join("/")}`,
  });
}

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const UTF8_ENCODER = new TextEncoder();

function hexVal(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 70) return code - 55;
  if (code >= 97 && code <= 102) return code - 87;
  return -1;
}

/**
 * Decodes the percent-escapes of one path segment or, with `plusIsSpace`, of one query component. Undefined
 * for a malformed escape or bytes that are not UTF-8.
 */
export function decodePercent(raw: string, plusIsSpace = false): string | undefined {
  const text = plusIsSpace ? raw.replaceAll("+", " ") : raw;
  if (!text.includes("%")) return text;
  const source = UTF8_ENCODER.encode(text);
  const bytes = new Uint8Array(source.length);
  let n = 0;
  for (let i = 0; i < source.length; i++) {
    const b = source[i] ?? 0;
    if (b !== 37) {
      bytes[n++] = b;
      continue;
    }
    const hi = hexVal(source[i + 1] ?? 0);
    const lo = hexVal(source[i + 2] ?? 0);
    if (hi < 0 || lo < 0) return undefined;
    bytes[n++] = (hi << 4) | lo;
    i += 2;
  }
  try {
    return UTF8_DECODER.decode(bytes.subarray(0, n));
  } catch {
    return undefined;
  }
}

export function decodePercentSegment(raw: string): Result<string, ServiceError> {
  const decoded = decodePercent(raw);
  return decoded !== undefined
    ? ok(decoded)
    : err(
        serviceError(400, "VALIDATION", "request is invalid", {
          path: "INVALID_ENCODING: contains an invalid percent-escape",
        }),
      );
}

export function splitAndDecodePath(rawPath: string): Result<readonly string[], ServiceError> {
  if (!rawPath.startsWith("/")) {
    return err(serviceError(404, "NOT_FOUND", "no route for this path"));
  }
  const parts = rawPath.slice(1).split("/");
  const decoded: string[] = [];
  for (const part of parts) {
    const res = decodePercentSegment(part);
    if (!res.ok) return res;
    decoded.push(res.value);
  }
  return ok(decoded);
}

interface TrieNode {
  readonly literals: Map<string, TrieNode>;
  param?: TrieNode;
  wildcard?: TrieNode;
  readonly routes: Map<HttpMethod, CompiledRoute>;
}

function createNode(): TrieNode {
  return {
    literals: new Map(),
    routes: new Map(),
  };
}

export type RouteMatch =
  | { readonly kind: "found"; readonly route: CompiledRoute; readonly params: Readonly<Record<string, string>> }
  | { readonly kind: "method-not-allowed"; readonly allowed: readonly HttpMethod[] }
  | { readonly kind: "options"; readonly allowed: readonly HttpMethod[] }
  | { readonly kind: "not-found" };

interface Candidate {
  readonly node: TrieNode;
  readonly values: readonly string[];
  readonly wildcardValue?: string;
}

export class SegmentTrieRouter {
  readonly #root: TrieNode = createNode();
  readonly routes: readonly CompiledRoute[];

  private constructor(compiled: readonly CompiledRoute[]) {
    this.routes = compiled;
    for (const c of compiled) {
      let node = this.#root;
      for (const seg of c.segments) {
        if (seg.kind === "static") {
          let next = node.literals.get(seg.value);
          if (!next) {
            next = createNode();
            node.literals.set(seg.value, next);
          }
          node = next;
        } else if (seg.kind === "param") {
          if (!node.param) {
            node.param = createNode();
          }
          node = node.param;
        } else {
          if (!node.wildcard) {
            node.wildcard = createNode();
          }
          node = node.wildcard;
        }
      }
      node.routes.set(c.route.method, c);
    }
  }

  static compile(routes: readonly Route[]): Result<SegmentTrieRouter, readonly StartupProblem[]> {
    const problems: StartupProblem[] = [];
    const compiled: CompiledRoute[] = [];
    const seen = new Map<string, CompiledRoute>();

    for (const r of routes) {
      const parsed = parseRoutePattern(r.path);
      if (!parsed.ok) {
        problems.push({ module: r.module, message: `http[${r.module}]: ${parsed.error}` });
        continue;
      }
      const entry: CompiledRoute = {
        route: r,
        segments: parsed.value.segments,
        paramNames: parsed.value.paramNames,
        shapeKey: parsed.value.shapeKey,
      };
      const dupKey = `${r.method} ${entry.shapeKey}`;
      const existing = seen.get(dupKey);
      if (existing) {
        problems.push({
          module: r.module,
          message: `http: duplicate route ${r.method} ${r.path} (module '${r.module}') conflicts with ${existing.route.method} ${existing.route.path} (module '${existing.route.module}')`,
        });
        continue;
      }
      seen.set(dupKey, entry);
      compiled.push(entry);
    }

    if (problems.length > 0) {
      return err(problems);
    }
    return ok(new SegmentTrieRouter(compiled));
  }

  match(method: HttpMethod, segments: readonly string[]): RouteMatch {
    const candidates: Candidate[] = [];
    this.#collect(this.#root, segments, 0, [], candidates);
    if (candidates.length === 0) {
      return { kind: "not-found" };
    }

    for (const c of candidates) {
      let found = c.node.routes.get(method);
      if (!found && method === "HEAD") {
        found = c.node.routes.get("GET");
      }
      if (found) {
        const params: Record<string, string> = {};
        for (let i = 0; i < found.paramNames.length; i++) {
          params[found.paramNames[i]!] = c.values[i] ?? "";
        }
        if (c.wildcardValue !== undefined) {
          params["*"] = c.wildcardValue;
        }
        return { kind: "found", route: found, params };
      }
    }

    const allowedSet = new Set<HttpMethod>(["OPTIONS"]);
    for (const c of candidates) {
      for (const m of c.node.routes.keys()) {
        allowedSet.add(m);
      }
    }
    if (allowedSet.has("GET")) {
      allowedSet.add("HEAD");
    }
    const allowed = [...allowedSet].sort();
    return method === "OPTIONS"
      ? { kind: "options", allowed }
      : { kind: "method-not-allowed", allowed };
  }

  #collect(
    node: TrieNode,
    segments: readonly string[],
    idx: number,
    values: string[],
    out: Candidate[],
  ): void {
    if (idx === segments.length) {
      if (node.routes.size > 0) {
        out.push({ node, values: [...values] });
      }
      if (node.wildcard && node.wildcard.routes.size > 0) {
        out.push({ node: node.wildcard, values: [...values], wildcardValue: "" });
      }
      return;
    }

    const seg = segments[idx]!;
    // Precedence: 1) static literal, 2) :param (non-empty), 3) trailing *
    const lit = node.literals.get(seg);
    if (lit) {
      this.#collect(lit, segments, idx + 1, values, out);
    }
    if (node.param && seg.length > 0) {
      values.push(seg);
      this.#collect(node.param, segments, idx + 1, values, out);
      values.pop();
    }
    if (node.wildcard && node.wildcard.routes.size > 0) {
      out.push({
        node: node.wildcard,
        values: [...values],
        wildcardValue: segments.slice(idx).join("/"),
      });
    }
  }
}

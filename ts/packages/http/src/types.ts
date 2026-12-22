import {
  serviceError,
  type Context,
  type CorrelationId,
  type Logger,
  type Middleware,
  type Permission,
  type Result,
  type ServiceError,
  type StartupError,
  type Violations,
} from "@seroni/core";
import { Obj, type ObjSchema, type SchemaBase, type Static } from "@seroni/schema";
import { inheritPermission, resolvePlace, type Place } from "./group.ts";

export type HttpMethod = "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS";

export const HTTP_METHODS: readonly HttpMethod[] = [
  "DELETE",
  "GET",
  "HEAD",
  "OPTIONS",
  "PATCH",
  "POST",
  "PUT",
];

export interface ConnInfo {
  readonly remoteAddress?: string;
  /** Optional raw request target (path + optional ?query) before WHATWG URL normalization. */
  readonly rawTarget?: string;
}

export type AppHandler = (request: Request, info: ConnInfo) => Promise<Response>;

export interface ListenOptions {
  readonly host?: string;
  readonly port?: number;
  /**
   * A limit of the server's own, for a handler that is not a compiled application. `compileApp` has its own
   * limits, per route, so the server gives it every request, however long, and there is no default here.
   */
  readonly maxBodyBytes?: number;
  /** How long a request may take to arrive, and an idle connection is kept. Never a limit on the answer: a stream may last. */
  readonly requestTimeoutMs?: number;
  /**
   * The most connections open at a time, idle ones too; 0 or absent for no limit. One more is closed as it
   * arrives. It counts for this process. A server that cannot limit them refuses to start.
   */
  readonly maxConnections?: number;
  /**
   * Allow multiple worker processes to bind the same TCP port (`SO_REUSEPORT`).
   * Used by multi-worker HTTP clusters (`runCluster` / `serveCluster`).
   */
  readonly reusePort?: boolean;
  /** Where the server says what an operator should know of it; the HTTP module gives the application's. */
  readonly logger?: Logger;
}

export interface ListeningServer {
  readonly engine: string;
  readonly host: string;
  readonly port: number;
  readonly url: string;
  close(drainMs?: number): Promise<void>;
}

export interface ServerAdapter {
  readonly engine: string;
  listen(handler: AppHandler, opts?: ListenOptions): Promise<Result<ListeningServer, StartupError>>;
}

export interface TraceParent {
  readonly traceId: string;
  readonly parentId: string;
  readonly flags: string;
}

export interface HttpRequestState {
  readonly request: Request;
  readonly method: HttpMethod;
  readonly rawPath: string;
  readonly rawQuery: string;
  readonly remoteAddress?: string;
  /** Aborted when the server begins to shut down. */
  readonly drainSignal?: AbortSignal;
  correlationId: CorrelationId;
  traceParent?: TraceParent;
  matchedRoute: string;
  context?: Context;
  params: Readonly<Record<string, string>>;
  /** The body limit in force: the matched route's, else the application's. */
  maxBodyBytes?: number;
  /** The matched route's `acceptForms` and `openToHeldClients`, set before its Context is resolved. */
  acceptForms?: boolean;
  openToHeldClients?: boolean;
  /** The `error` value for the access line, of an answer that was not made by `problem`. */
  errorCode?: string;
  errorOrigin?: string;
  bodyBytes?: Uint8Array;
}

export type HttpMiddleware = Middleware<HttpRequestState, Response>;

export interface ContextResolver {
  resolve(
    request: Request,
    correlationId: CorrelationId,
    state: HttpRequestState,
  ): Promise<Result<Context, ServiceError>>;
}

/**
 * The audience a route's bearer tokens must name when the route is a protected resource of its own
 * (RFC 8707 resource indicators; MCP contract section 4.4), such as the MCP endpoint.
 */
export interface ResourceAudience {
  /** The resource's canonical URI: a token is accepted when its `aud` is this string. */
  readonly resource: string;
  /**
   * Names the transition setting while it is on: a token issued for the platform (its `aud` the
   * issuer) is accepted too. Empty otherwise.
   */
  readonly issuerAllowedBy: string;
}

/**
 * A `ContextResolver` that also resolves the Context of a route marked `forResource`. The auth
 * module's resolver is one. Only a platform bearer token opens such a route; a session cookie or
 * a field credential is 401.
 */
export interface ResourceResolver extends ContextResolver {
  resolveResource(
    request: Request,
    correlationId: CorrelationId,
    state: HttpRequestState,
    audience: ResourceAudience,
  ): Promise<Result<Context, ServiceError>>;
}

export function isResourceResolver(r: ContextResolver | undefined): r is ResourceResolver {
  return r !== undefined && typeof (r as { resolveResource?: unknown }).resolveResource === "function";
}

export type RouteAuth =
  | "public"
  | { readonly context: true; readonly permission?: Permission; readonly operatorsOnly?: true };

export interface HandlerContext<P, Q, B, A extends RouteAuth = RouteAuth> {
  readonly params: P;
  readonly query: Q;
  readonly body: B;
  readonly correlation: CorrelationId;
  readonly traceParent?: TraceParent;
  readonly remote?: string;
  /** The query string as sent; `parseQuery` decodes it with every value of a name. */
  readonly rawQuery: string;
  /** This route's body limit; `readBody(request, maxBodyBytes)` enforces it. */
  readonly maxBodyBytes: number;
  /** Aborted when the server begins to shut down: a handler that keeps its answer open ends then. */
  readonly drainSignal: AbortSignal;
  readonly ctx: A extends { readonly context: true } ? Context : Context | undefined;
}

export type RouteHandler<P, Q, B, A extends RouteAuth = RouteAuth> = (
  req: Request,
  c: HandlerContext<P, Q, B, A>,
) => Promise<Response | Result<Response, ServiceError>> | Response | Result<Response, ServiceError>;

export interface RouteSpec<
  P extends string = string,
  PS extends ObjSchema<Record<string, SchemaBase<unknown>>> | undefined = undefined,
  QS extends ObjSchema<Record<string, SchemaBase<unknown>>> | undefined = undefined,
  BS extends SchemaBase<unknown> | undefined = undefined,
  A extends RouteAuth = "public",
  G extends Readonly<Record<string, SchemaBase<unknown>>> = Readonly<Record<never, never>>,
> {
  readonly method: HttpMethod;
  /** Give `path` or `at`. */
  readonly path?: P;
  /** The place in a group (`group.at("/cancel")`); the full path is resolved here, never at mount time. */
  readonly at?: Place<G>;
  readonly module?: string;
  readonly params?: PS;
  readonly query?: QS;
  readonly body?: BS;
  readonly response?: Readonly<Record<number, SchemaBase<unknown>>>;
  readonly auth?: A;
  /** Marks a protected resource: it requires a Context, resolved by `ResourceResolver.resolveResource`. */
  readonly forResource?: ResourceAudience;
  readonly middleware?: readonly HttpMiddleware[];
  readonly maxBodyBytes?: number;
  /**
   * Server-rendered pages post to this route: the session cookie's cross-origin check takes a form body
   * (`application/x-www-form-urlencoded`, `multipart/form-data`) here besides JSON. The provenance rules
   * come first and stay the same.
   */
  readonly acceptForms?: boolean;
  /**
   * A client the application holds (suspended, or announced to leave) may still call this route: the
   * gate of the client lifecycle reads it. Without a gate it changes nothing.
   */
  readonly openToHeldClients?: boolean;
  readonly bypassGlobalMiddleware?: boolean;
  readonly handler: RouteHandler<
    (PS extends SchemaBase<unknown> ? Static<PS> : Readonly<Record<string, string>>) &
      Static<ObjSchema<G>>,
    QS extends SchemaBase<unknown> ? Static<QS> : Readonly<Record<string, string>>,
    BS extends SchemaBase<unknown> ? Static<BS> : unknown,
    A
  >;
}

export interface Route {
  readonly method: HttpMethod;
  readonly path: string;
  readonly module: string;
  readonly params?: ObjSchema<Record<string, SchemaBase<unknown>>>;
  readonly query?: ObjSchema<Record<string, SchemaBase<unknown>>>;
  readonly body?: SchemaBase<unknown>;
  readonly response?: Readonly<Record<number, SchemaBase<unknown>>>;
  readonly auth: RouteAuth;
  /** Set by the `forResource` route option. */
  readonly forResource?: ResourceAudience;
  readonly middleware: readonly HttpMiddleware[];
  readonly maxBodyBytes?: number;
  readonly acceptForms?: boolean;
  readonly openToHeldClients?: boolean;
  readonly bypassGlobalMiddleware?: boolean;
  /** Mistakes found when the route was made; `compileApp` reports them with the other start-up problems. */
  readonly problems?: readonly string[];
  readonly handler: RouteHandler<unknown, unknown, unknown, RouteAuth>;
}

export function route<
  const P extends string,
  PS extends ObjSchema<Record<string, SchemaBase<unknown>>> | undefined = undefined,
  QS extends ObjSchema<Record<string, SchemaBase<unknown>>> | undefined = undefined,
  BS extends SchemaBase<unknown> | undefined = undefined,
  A extends RouteAuth = "public",
  G extends Readonly<Record<string, SchemaBase<unknown>>> = Readonly<Record<never, never>>,
>(spec: RouteSpec<P, PS, QS, BS, A, G>): Route {
  const problems: string[] = [];
  let path = spec.path ?? "";
  let params: ObjSchema<Record<string, SchemaBase<unknown>>> | undefined = spec.params;
  let auth: RouteAuth = spec.auth ?? "public";
  let middleware: readonly HttpMiddleware[] = spec.middleware ?? [];
  let maxBodyBytes = spec.maxBodyBytes;
  let acceptForms = spec.acceptForms;
  let openToHeld = spec.openToHeldClients;
  let module = spec.module;
  if (spec.at !== undefined) {
    if (spec.path !== undefined) problems.push("give path or at, not both");
    const r = resolvePlace(spec.at);
    const g = r.group;
    path = r.path;
    problems.push(...r.problems);
    if (Object.keys(g.params).length > 0) {
      params = Obj({ ...g.params, ...(spec.params?.properties ?? {}) });
    }
    for (const name of r.undeclared) {
      if (spec.params === undefined || !Object.hasOwn(spec.params.properties, name)) {
        problems.push(`{${name}} in the prefix ${g.prefix} is not declared (params of the group)`);
      }
    }
    const own = auth === "public" ? undefined : auth;
    const inherited = inheritPermission(spec.method, r.path, own?.permission, g);
    if (inherited.problem !== undefined) problems.push(inherited.problem);
    if (own !== undefined || g.secured || g.permission !== undefined || g.operatorsOnly) {
      auth = {
        context: true,
        ...(inherited.permission !== undefined ? { permission: inherited.permission } : {}),
        ...(own?.operatorsOnly === true || g.operatorsOnly ? { operatorsOnly: true } : {}),
      };
    }
    middleware = [...g.middleware, ...middleware];
    maxBodyBytes ??= g.maxBodyBytes;
    acceptForms ??= g.acceptForms;
    openToHeld ??= g.openToHeldClients;
    module ??= g.module;
  } else if (spec.path === undefined) {
    problems.push("give path or at");
  }
  if (spec.forResource !== undefined) {
    if (spec.forResource.resource.trim() === "") problems.push("forResource: the resource is empty");
    if (auth === "public") auth = { context: true };
  }
  return {
    method: spec.method,
    path,
    module: module ?? "app",
    ...(params !== undefined ? { params } : {}),
    ...(spec.query !== undefined ? { query: spec.query } : {}),
    ...(spec.body !== undefined ? { body: spec.body } : {}),
    ...(spec.response !== undefined ? { response: spec.response } : {}),
    auth,
    ...(spec.forResource !== undefined ? { forResource: spec.forResource } : {}),
    middleware: [...middleware],
    ...(maxBodyBytes !== undefined ? { maxBodyBytes } : {}),
    ...(acceptForms === true ? { acceptForms } : {}),
    ...(openToHeld === true ? { openToHeldClients: true } : {}),
    ...(spec.bypassGlobalMiddleware !== undefined
      ? { bypassGlobalMiddleware: spec.bypassGlobalMiddleware }
      : {}),
    ...(problems.length > 0 ? { problems } : {}),
    handler: spec.handler as RouteHandler<unknown, unknown, unknown, RouteAuth>,
  };
}

export interface ScopeOptions {
  readonly prefix?: string;
  readonly middleware?: readonly HttpMiddleware[];
  readonly auth?: RouteAuth;
  readonly module?: string;
}

function joinRoutePrefix(prefix: string | undefined, path: string): string {
  if (!prefix || prefix === "/") return path;
  const cleanPrefix = prefix.endsWith("/") ? prefix.slice(0, -1) : prefix;
  if (path === "/") return cleanPrefix;
  return path.startsWith("/") ? `${cleanPrefix}${path}` : `${cleanPrefix}/${path}`;
}

/**
 * Pure route composition: returns a new array with prefix prepended,
 * middleware wrapped outside each route's own middleware, and auth attached.
 */
/** @deprecated Prefixing a list of routes at mount time is replaced by groups: `group({ prefix })` and `route({ at: g.at("/x") })`. */
export function scope(opts: ScopeOptions, routes: readonly Route[]): readonly Route[] {
  return routes.map((r) => ({
    ...r,
    path: joinRoutePrefix(opts.prefix, r.path),
    module: opts.module ?? r.module,
    auth: r.auth !== "public" ? r.auth : (opts.auth ?? "public"),
    middleware: [...(opts.middleware ?? []), ...r.middleware],
  }));
}

export type HttpHeadersInit = RequestInit["headers"];
export type HttpBodyInit = RequestInit["body"];

const FAST_TEXT_BODY = Symbol.for("seroni.http.fastTextBody");
const STREAMED = Symbol.for("seroni.http.streamed");
const FAILURE = Symbol.for("seroni.http.failure");
const WHOLE = Symbol.for("seroni.http.whole");
const JSON_CONTENT_TYPE_HEADERS = Object.freeze({ "Content-Type": "application/json" });
const TEXT_CONTENT_TYPE_HEADERS = Object.freeze({ "Content-Type": "text/plain; charset=utf-8" });

function attachFastTextBody(res: Response, body: string): Response {
  Object.defineProperty(res, FAST_TEXT_BODY, { value: body, enumerable: false, configurable: true });
  return res;
}

const rawJson = (JSON as unknown as { rawJSON(text: string): unknown }).rawJSON;

/** `JSON.stringify` that writes a `bigint` as the exact JSON number it is (a 64-bit id or amount). */
export function stringifyJson(value: unknown, indent?: number): string {
  try {
    return JSON.stringify(value, null, indent);
  } catch (e: unknown) {
    if (!(e instanceof TypeError) || !/bigint/i.test(e.message)) throw e;
    return JSON.stringify(value, (_k, v: unknown) => (typeof v === "bigint" ? rawJson(v.toString()) : v), indent);
  }
}

export function json(
  status: number,
  body: unknown,
  headers?: HttpHeadersInit,
): Response {
  const payload = stringifyJson(body);
  if (headers === undefined) {
    return attachFastTextBody(new Response(payload, { status, headers: JSON_CONTENT_TYPE_HEADERS }), payload);
  }
  const h = new Headers(headers);
  if (!h.has("Content-Type")) {
    h.set("Content-Type", "application/json");
  }
  return attachFastTextBody(new Response(payload, { status, headers: h }), payload);
}

export function text(
  status: number,
  body: string,
  headers?: HttpHeadersInit,
): Response {
  if (headers === undefined) {
    return attachFastTextBody(new Response(body, { status, headers: TEXT_CONTENT_TYPE_HEADERS }), body);
  }
  const h = new Headers(headers);
  if (!h.has("Content-Type")) {
    h.set("Content-Type", "text/plain; charset=utf-8");
  }
  return attachFastTextBody(new Response(body, { status, headers: h }), body);
}

export function noContent(headers?: HttpHeadersInit): Response {
  return new Response(null, { status: 204, headers: new Headers(headers) });
}

export function redirect(location: string, status = 302): Response {
  if (location.includes("\r") || location.includes("\n")) {
    throw new Error("Redirect location must not contain CR or LF");
  }
  return new Response(null, { status, headers: { Location: location } });
}

export function validationError(violations: Violations, message = "request is invalid"): ServiceError {
  return serviceError(400, "VALIDATION", message, violations, { kind: "VALIDATION" });
}

/** JSON text as the other languages write it: the escapes of control characters in capitals. */
function envelopeText(payload: unknown): string {
  return JSON.stringify(payload).replace(/\\(?:u[0-9a-f]{4}|.)/g, (m) =>
    m.length === 6 ? `\\u${m.slice(2).toUpperCase()}` : m,
  );
}

/**
 * The error envelope. A 413 closes the connection, for its body is not read; an error that says when to try
 * again is answered with `Retry-After`.
 */
export function problem(error: ServiceError, extraHeaders?: HttpHeadersInit): Response {
  const payload: Record<string, unknown> = {
    error: error.code,
    message: error.message,
  };
  if (Object.keys(error.details).length > 0) {
    payload["details"] = error.details;
  }
  const h = new Headers(extraHeaders);
  h.set("Content-Type", "application/json");
  if (error.httpStatus === 413) h.set("Connection", "close");
  if (error.retryAfterSeconds !== undefined && !h.has("Retry-After")) {
    h.set("Retry-After", String(Math.max(1, Math.ceil(error.retryAfterSeconds))));
  }
  const body = envelopeText(payload);
  const res = attachFastTextBody(new Response(body, { status: error.httpStatus, headers: h }), body);
  return Object.defineProperty(res, FAILURE, { value: error, enumerable: false, configurable: true });
}

/** Marks an answer that lasts by design: `isStreamed` is then true for it. */
export function markStreamed(res: Response): Response {
  return Object.defineProperty(res, STREAMED, { value: true, enumerable: false, configurable: true });
}

/** True for a live stream: an event stream, or a response marked with `markStreamed`. */
export function isStreamed(res: Response): boolean {
  return (res as { readonly [STREAMED]?: boolean })[STREAMED] === true || /^text\/event-stream\b/i.test(res.headers.get("Content-Type") ?? "");
}

/** The error a response was made from by `problem`, for the access line. */
export function failureOf(res: Response): ServiceError | undefined {
  return (res as { readonly [FAILURE]?: ServiceError })[FAILURE];
}

/** Marks an answer whose body is complete, so nothing waits for its end. */
export function wholeBody(res: Response): Response {
  return Object.defineProperty(res, WHOLE, { value: true, enumerable: false, configurable: true });
}

/** True when the framework made the body whole: `json`, `text`, `problem`, or `wholeBody`. */
export function fixedBody(res: Response): boolean {
  const marks = res as { readonly [WHOLE]?: boolean; readonly [FAST_TEXT_BODY]?: string };
  return marks[WHOLE] === true || marks[FAST_TEXT_BODY] !== undefined;
}

/** A copy with another body, or the same one. What says how the body was made is kept only with that body. */
export function rebuilt(res: Response, body: ReadableStream<Uint8Array> | Uint8Array | null): Response {
  const copy = new Response(body as HttpBodyInit, { status: res.status, statusText: res.statusText, headers: res.headers });
  for (const mark of body === res.body ? [FAST_TEXT_BODY, WHOLE, STREAMED, FAILURE] : [STREAMED, FAILURE]) {
    const d = Object.getOwnPropertyDescriptor(res, mark);
    if (d !== undefined) Object.defineProperty(copy, mark, d);
  }
  return copy;
}

/** Changes a response's headers in place, or on a copy when they are immutable (a redirect, a fetched answer). */
export function withHeaders(res: Response, change: (headers: Headers) => void): Response {
  try {
    change(res.headers);
    return res;
  } catch {
    const copy = rebuilt(res, res.body);
    change(copy.headers);
    return copy;
  }
}

import {
  serviceError,
  type Context,
  type CorrelationId,
  type Middleware,
  type Permission,
  type Result,
  type ServiceError,
  type StartupError,
  type Violations,
} from "@seroni/core";
import type { ObjSchema, SchemaBase, Static } from "@seroni/schema";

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
  readonly maxBodyBytes?: number;
  readonly requestTimeoutMs?: number;
  /**
   * Allow multiple worker processes to bind the same TCP port (`SO_REUSEPORT`).
   * Used by multi-worker HTTP clusters (`runCluster` / `serveCluster`).
   */
  readonly reusePort?: boolean;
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
  correlationId: CorrelationId;
  traceParent?: TraceParent;
  matchedRoute: string;
  context?: Context;
  params: Readonly<Record<string, string>>;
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

export type RouteAuth =
  | "public"
  | { readonly context: true; readonly permission?: Permission };

export interface HandlerContext<P, Q, B, A extends RouteAuth = RouteAuth> {
  readonly params: P;
  readonly query: Q;
  readonly body: B;
  readonly correlation: CorrelationId;
  readonly traceParent?: TraceParent;
  readonly remote?: string;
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
> {
  readonly method: HttpMethod;
  readonly path: P;
  readonly module?: string;
  readonly params?: PS;
  readonly query?: QS;
  readonly body?: BS;
  readonly response?: Readonly<Record<number, SchemaBase<unknown>>>;
  readonly auth?: A;
  readonly middleware?: readonly HttpMiddleware[];
  readonly maxBodyBytes?: number;
  readonly handler: RouteHandler<
    PS extends SchemaBase<unknown> ? Static<PS> : Readonly<Record<string, string>>,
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
  readonly middleware: readonly HttpMiddleware[];
  readonly maxBodyBytes?: number;
  readonly handler: RouteHandler<unknown, unknown, unknown, RouteAuth>;
}

export function route<
  const P extends string,
  PS extends ObjSchema<Record<string, SchemaBase<unknown>>> | undefined = undefined,
  QS extends ObjSchema<Record<string, SchemaBase<unknown>>> | undefined = undefined,
  BS extends SchemaBase<unknown> | undefined = undefined,
  A extends RouteAuth = "public",
>(spec: RouteSpec<P, PS, QS, BS, A>): Route {
  return {
    method: spec.method,
    path: spec.path,
    module: spec.module ?? "app",
    ...(spec.params !== undefined ? { params: spec.params } : {}),
    ...(spec.query !== undefined ? { query: spec.query } : {}),
    ...(spec.body !== undefined ? { body: spec.body } : {}),
    ...(spec.response !== undefined ? { response: spec.response } : {}),
    auth: spec.auth ?? "public",
    middleware: spec.middleware ? [...spec.middleware] : [],
    ...(spec.maxBodyBytes !== undefined ? { maxBodyBytes: spec.maxBodyBytes } : {}),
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
const JSON_CONTENT_TYPE_HEADERS = Object.freeze({ "Content-Type": "application/json" });
const TEXT_CONTENT_TYPE_HEADERS = Object.freeze({ "Content-Type": "text/plain; charset=utf-8" });

function attachFastTextBody(res: Response, body: string): Response {
  Object.defineProperty(res, FAST_TEXT_BODY, { value: body, enumerable: false, configurable: true });
  return res;
}

export function json(
  status: number,
  body: unknown,
  headers?: HttpHeadersInit,
): Response {
  const payload = JSON.stringify(body);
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
  return new Response(JSON.stringify(payload), {
    status: error.httpStatus,
    headers: h,
  });
}

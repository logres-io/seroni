import {
  childSpan,
  composePipeline,
  err,
  hasPermission,
  ok,
  serviceError,
  startupError,
  type Context,
  type CorrelationId,
  type Logger,
  type Permission,
  type Result,
  type ServiceError,
  type StartupError,
} from "@seroni/core";
import {
  json,
  noContent,
  problem,
  inheritPermission,
  isPlatformOperator,
  resolvePlace,
  validationError,
  type Place,
  type HttpMethod,
  type HttpMiddleware,
  type HttpRequestState,
  type Route,
  type TraceParent,
} from "@seroni/http";
import type { ObjSchema, SchemaBase, Static } from "@seroni/schema";
import { decode } from "./decode.ts";
import {
  bareKind,
  emitDocument,
  isScalarParam,
  queryShape,
  type DeclaredError,
  type OperationData,
} from "./emit.ts";

export type Method = "GET" | "PUT" | "POST" | "DELETE" | "PATCH";
type ParamMap = Readonly<Record<string, SchemaBase<unknown>>>;
type NoParams = Readonly<Record<never, never>>;

export type OpAuth =
  | "public"
  | { readonly context: true; readonly permission?: Permission; readonly operatorsOnly?: true };

export interface OperationSpec<
  P extends ParamMap,
  Q extends ParamMap,
  B extends SchemaBase<unknown> | undefined,
  R extends SchemaBase<unknown> | undefined,
  A extends OpAuth,
  G extends ParamMap = NoParams,
  GS extends boolean = false,
> {
  /** `[a-z][A-Za-z0-9]*`, unique in the application (it becomes the generated client's function name). */
  readonly id: string;
  readonly method: Method;
  /** `/api/orders/{orderId}`: every `{name}` is declared in `params`. */
  readonly path?: string;
  /** The place in a group (`orders.at("/cancel")`) in place of `path`: the group's prefix, tags, permission, errors and middleware apply (OpenAPI contract section 14). */
  readonly at?: Place<G, GS>;
  readonly summary?: string;
  readonly description?: string;
  /** `[a-z][a-z0-9-]*` each. */
  readonly tags?: readonly string[];
  /** Path parameters: a string, an `Int32`, an `Int` (int64) or an `Enum`. */
  readonly params?: P;
  /** Query parameters: required, `Opt`, `Dflt`, or a list as `Arr`. */
  readonly query?: Q;
  /** A named record or a union; absent for `GET` and `DELETE`. */
  readonly body?: B;
  /** A named record or a union; absent means `204 No Content`. */
  readonly response?: R;
  /** 200 (default), 201, 202, or 204 (if and only if there is no response). */
  readonly status?: 200 | 201 | 202 | 204;
  /** `public` (default), or a context with an optional permission and the operators-only mark. */
  readonly auth?: A;
  /** Expected failures, documented in the OpenAPI document. */
  readonly errors?: readonly DeclaredError[];
  /** Route middleware, run after the context is resolved and before the permission check. */
  readonly middleware?: readonly HttpMiddleware[];
  readonly maxBodyBytes?: number;
}

/** A typed operation: a value written once, declared for the document and bound to a handler. */
export interface Operation<
  P extends ParamMap = ParamMap,
  Q extends ParamMap = ParamMap,
  B extends SchemaBase<unknown> | undefined = SchemaBase<unknown> | undefined,
  R extends SchemaBase<unknown> | undefined = SchemaBase<unknown> | undefined,
  S extends boolean = boolean,
> extends OperationData {
  readonly method: Method;
  readonly params: P;
  readonly query: Q;
  readonly body?: B & SchemaBase<unknown>;
  readonly response?: R & SchemaBase<unknown>;
  readonly secured: S;
  readonly permission?: Permission;
  readonly middleware: readonly HttpMiddleware[];
  readonly maxBodyBytes?: number;
}

const ID_RE = /^[a-z][A-Za-z0-9]*$/;
const TAG_RE = /^[a-z][a-z0-9-]*$/;
const CODE_RE = /^[A-Z][A-Z0-9_]*$/;
const QUERY_NAME_RE = /^[A-Za-z][A-Za-z0-9_.-]*$/;
const PATH_NAME_RE = /^[a-z][A-Za-z0-9]*$/;
const LITERAL_SEGMENT_RE = /^[A-Za-z0-9._~-]+$/;
const METHODS: readonly string[] = ["GET", "PUT", "POST", "DELETE", "PATCH"];

function patternParams(path: string, problems: string[]): string[] {
  const names: string[] = [];
  if (!path.startsWith("/")) {
    problems.push(`the path '${path}' must start with '/'`);
    return names;
  }
  if (path.length > 1 && path.endsWith("/")) problems.push(`the path '${path}' must not end with '/'`);
  for (const seg of path.slice(1).split("/")) {
    if (seg.startsWith("{") && seg.endsWith("}")) {
      const name = seg.slice(1, -1);
      if (!PATH_NAME_RE.test(name)) problems.push(`a path parameter name must match [a-z][A-Za-z0-9]*: ${name}`);
      else if (names.includes(name)) problems.push(`{${name}} appears twice in the path ${path}`);
      names.push(name);
    } else if (seg !== "" && !LITERAL_SEGMENT_RE.test(seg)) {
      problems.push(`the path '${path}' has a segment '${seg}' that is neither literal characters nor {name}`);
    } else if (seg === "" && path !== "/") {
      problems.push(`the path '${path}' has an empty segment`);
    }
  }
  return names;
}

function descriptorProblems(
  spec: OperationSpec<ParamMap, ParamMap, SchemaBase<unknown> | undefined, SchemaBase<unknown> | undefined, OpAuth>,
  status: number,
): string[] {
  const out: string[] = [];
  if (spec.id === "") out.push('an operation needs an id (id: "listOrders")');
  else if (!ID_RE.test(spec.id)) out.push(`operation id '${spec.id}' must match [a-z][A-Za-z0-9]*`);
  if (!METHODS.includes(spec.method)) out.push(`the method '${spec.method}' is not GET, PUT, POST, DELETE or PATCH`);
  for (const t of spec.tags ?? []) {
    if (!TAG_RE.test(t)) out.push(`tag '${t}' must match [a-z][a-z0-9-]*`);
  }
  const specPath = spec.path ?? "";
  const names = patternParams(specPath, out);
  const params = spec.params ?? {};
  for (const name of Object.keys(params)) {
    if (!PATH_NAME_RE.test(name)) out.push(`a path parameter name must match [a-z][A-Za-z0-9]*: ${name}`);
    else if (!names.includes(name)) out.push(`path parameter '${name}' is not in the pattern ${specPath}`);
    const p = params[name];
    if (p !== undefined && !isScalarParam(p)) {
      out.push(`path parameter '${name}': a path parameter is a string, an int32, an int64 or an enum`);
    }
  }
  for (const n of names) {
    if (!Object.hasOwn(params, n)) out.push(`{${n}} in the pattern ${specPath} is not declared (params: { ${n}: ... })`);
  }
  for (const [name, q] of Object.entries(spec.query ?? {})) {
    if (!QUERY_NAME_RE.test(name)) out.push(`a query parameter name must match [A-Za-z][A-Za-z0-9_.-]*: ${name}`);
    if (Object.hasOwn(params, name)) out.push(`query parameter '${name}' has the name of a path parameter`);
    if (!isScalarParam(queryShape(q).element)) {
      out.push(`query parameter '${name}': a query parameter is a string, an int32, an int64, a boolean or an enum, or a list of one`);
    }
  }
  if ((spec.method === "GET" || spec.method === "DELETE") && spec.body !== undefined) {
    out.push(`a ${spec.method} operation has no request body`);
  }
  const noContent = spec.response === undefined;
  if (spec.status !== undefined && ![200, 201, 202, 204].includes(spec.status)) {
    out.push(`the success status is 200, 201, 202 or 204, not ${spec.status}`);
  } else if (spec.status === 204 && !noContent) {
    out.push("status 204 needs no response");
  } else if (noContent && spec.status !== undefined && status !== 204) {
    out.push(`an operation without a response is answered 204, not ${spec.status}`);
  }
  const seen = new Set<string>();
  for (const e of spec.errors ?? []) {
    if (!Number.isInteger(e.status) || e.status < 400 || e.status > 599) {
      out.push(`error ${e.code} has status ${e.status}; an error status is 400 to 599`);
    }
    if (!CODE_RE.test(e.code)) out.push(`error code '${e.code}' must match [A-Z][A-Z0-9_]*`);
    const key = `${e.status} ${e.code}`;
    if (seen.has(key)) out.push(`error ${key} is declared twice`);
    seen.add(key);
    if (e.message.trim() === "") out.push(`error ${e.code} needs a message`);
  }
  if (spec.maxBodyBytes !== undefined && (!Number.isInteger(spec.maxBodyBytes) || spec.maxBodyBytes < 0)) {
    out.push("maxBodyBytes must be a non-negative integer");
  }
  return out;
}

/**
 * Makes an operation. It never throws for a descriptor mistake: they are listed in `problems` and
 * reported with every other start-up problem, so a module-level constant never fails to load.
 */
export function operation<
  const P extends ParamMap = NoParams,
  const Q extends ParamMap = NoParams,
  const B extends SchemaBase<unknown> | undefined = undefined,
  const R extends SchemaBase<unknown> | undefined = undefined,
  const A extends OpAuth = "public",
  const G extends ParamMap = NoParams,
  const GS extends boolean = false,
>(
  spec: OperationSpec<P, Q, B, R, A, G, GS>,
): Operation<P & G, Q, B, R, GS extends true ? true : A extends "public" ? false : true> {
  const status = spec.status ?? (spec.response === undefined ? 204 : 200);
  const own: OpAuth = spec.auth ?? "public";
  const problems: string[] = [];
  let path = spec.path ?? "";
  let tags = [...(spec.tags ?? [])];
  let params: ParamMap = spec.params ?? {};
  let errors = [...(spec.errors ?? [])];
  let middleware = [...(spec.middleware ?? [])];
  let maxBodyBytes = spec.maxBodyBytes;
  let secured = own !== "public";
  let permission = own !== "public" ? own.permission : undefined;
  let operatorsOnly = own !== "public" && own.operatorsOnly === true;
  let group: string | undefined;
  if (spec.at !== undefined) {
    if (spec.path !== undefined) problems.push("give path or at, not both");
    const r = resolvePlace(spec.at);
    const g = r.group;
    path = r.path;
    group = g.prefix;
    problems.push(...r.problems);
    tags = [...g.tags, ...tags.filter((x) => !g.tags.includes(x))];
    params = { ...g.params, ...params };
    secured = secured || g.secured || g.permission !== undefined;
    const inherited = inheritPermission(spec.method, r.path, permission, g);
    if (inherited.problem !== undefined) problems.push(inherited.problem);
    permission = inherited.permission;
    operatorsOnly = operatorsOnly || g.operatorsOnly;
    if (operatorsOnly) secured = true;
    errors = [
      ...g.errors.filter((ge) => !errors.some((e) => e.status === ge.status && e.code === ge.code)),
      ...errors,
    ];
    middleware = [...g.middleware, ...middleware];
    maxBodyBytes ??= g.maxBodyBytes;
  } else if (spec.path === undefined) {
    problems.push("give path or at");
  }
  const resolved = { ...spec, path, tags, params, errors } as unknown as OperationSpec<
    ParamMap,
    ParamMap,
    SchemaBase<unknown> | undefined,
    SchemaBase<unknown> | undefined,
    OpAuth
  >;
  const out = {
    id: spec.id,
    method: spec.method,
    path,
    ...(spec.summary !== undefined ? { summary: spec.summary } : {}),
    ...(spec.description !== undefined ? { description: spec.description } : {}),
    tags,
    params,
    query: (spec.query ?? {}) as Q,
    ...(spec.body !== undefined ? { body: spec.body } : {}),
    ...(spec.response !== undefined ? { response: spec.response } : {}),
    status,
    secured,
    ...(permission !== undefined ? { permission } : {}),
    operatorsOnly,
    errors,
    problems: [...problems, ...descriptorProblems(resolved, status)],
    middleware,
    ...(group !== undefined ? { group } : {}),
    ...(maxBodyBytes !== undefined ? { maxBodyBytes } : {}),
  };
  return Object.freeze(out) as unknown as Operation<P & G, Q, B, R, GS extends true ? true : A extends "public" ? false : true>;
}

// ---- handlers ----------------------------------------------------------------------------------------

export type ParamsOf<P extends ParamMap> = Static<ObjSchema<P>>;
export type ResponseOf<R> = R extends SchemaBase<unknown> ? Static<R> : void;
export type BodyOf<B> = B extends SchemaBase<unknown> ? Static<B> : undefined;

export interface HandlerInput<
  P extends ParamMap,
  Q extends ParamMap,
  B,
  S extends boolean,
> {
  readonly params: ParamsOf<P>;
  readonly query: ParamsOf<Q>;
  readonly body: BodyOf<B>;
  /** The resolved context of a secured operation; `undefined` of a public one. */
  readonly ctx: S extends true ? Context : Context | undefined;
  readonly correlation: CorrelationId;
  readonly request: Request;
  readonly traceParent?: TraceParent;
  readonly remote?: string;
}

/** A success value with response headers (`Location`, `Set-Cookie`). */
export interface Reply<R> {
  readonly reply: true;
  readonly value: R;
  readonly headers: Headers;
}

export function reply<R>(value: R, headers: ConstructorParameters<typeof Headers>[0]): Reply<R> {
  return { reply: true, value, headers: new Headers(headers) };
}

export type HandlerResult<R> = Result<R | Reply<R>, ServiceError>;

export type Handler<O> =
  O extends Operation<infer P, infer Q, infer B, infer R, infer S>
    ? (input: HandlerInput<P, Q, B, S>) => Promise<HandlerResult<ResponseOf<R>>> | HandlerResult<ResponseOf<R>>
    : never;

export interface BindOptions {
  /** Warns once per operation and status that is not in the document. */
  readonly logger?: Logger;
  readonly module?: string;
}

export interface CallInput {
  /** The context the caller resolved; required by a secured operation (authentication is not run). */
  readonly context?: Context;
  /** Path arguments by name: a string, number or boolean is used as its text. */
  readonly path?: Readonly<Record<string, unknown>>;
  /** Query arguments by name; a list parameter takes an array. */
  readonly query?: Readonly<Record<string, unknown>>;
  /** The request body as a JSON value. */
  readonly body?: unknown;
  /** The request the caller is serving: its Authorization, User-Agent and X-Forwarded-For are passed on. */
  readonly request?: Request;
  /** Larger response bodies are dropped (`tooLarge`); the operation has run all the same. */
  readonly maxResponseBytes?: number;
}

export interface OperationResult {
  readonly status: number;
  readonly headers: Headers;
  readonly body: string;
  readonly tooLarge: boolean;
}

/** An operation tied to its handler. */
export interface BoundOperation {
  readonly operation: OperationData;
  /** The route for `compileApp`. */
  readonly route: Route;
  /**
   * Runs the operation in process: its permission check, the parameters, the body and its middleware,
   * then the handler, with a context the caller already resolved. Authentication is not run.
   */
  call(input: CallInput): Promise<OperationResult>;
}

const DEFAULT_MAX_BODY = 5 * 1024 * 1024;

type Violations = Record<string, string>;

export { isPlatformOperator };

const INT_TEXT = /^[+-]?\d+$/;

function parseScalar(schema: SchemaBase<unknown>, raw: string): Result<unknown, string> {
  const s = bareKind(schema);
  switch (s.kind) {
    case "enum":
      return s.values.includes(raw) ? ok(raw) : err(`INVALID: must be one of: ${s.values.join(", ")}`);
    case "int32":
    case "integer": {
      const n = INT_TEXT.test(raw) ? Number(raw) : Number.NaN;
      const fits = s.kind === "int32" ? Number.isInteger(n) && n >= -2147483648 && n <= 2147483647 : Number.isSafeInteger(n);
      if (!fits) return err("INVALID: must be an integer");
      const d = decode(schema, n);
      return d.stop !== undefined || d.violations.length > 0
        ? err(`INVALID: ${(d.stop ?? d.violations[0])?.message ?? "is invalid"}`)
        : ok(n);
    }
    case "boolean":
      return raw === "true" ? ok(true) : raw === "false" ? ok(false) : err("INVALID: must be true or false");
    default: {
      const d = decode(schema, raw);
      return d.stop !== undefined || d.violations.length > 0
        ? err(`INVALID: ${(d.stop ?? d.violations[0])?.message ?? "is invalid"}`)
        : ok(raw);
    }
  }
}

interface Parsed {
  readonly params: Record<string, unknown>;
  readonly query: Record<string, unknown>;
  readonly errors: Violations;
}

function parseParams(
  op: OperationData,
  pathValues: Readonly<Record<string, string | undefined>>,
  queryValues: Readonly<Record<string, readonly string[]>>,
  errors: Violations,
): Parsed {
  const params: Record<string, unknown> = {};
  const query: Record<string, unknown> = {};
  for (const [name, schema] of Object.entries(op.params)) {
    const raw = pathValues[name];
    if (raw === undefined) {
      errors[name] ??= "REQUIRED: is required";
      continue;
    }
    const r = parseScalar(schema, raw);
    if (r.ok) params[name] = r.value;
    else errors[name] ??= r.error;
  }
  for (const [name, schema] of Object.entries(op.query)) {
    const shape = queryShape(schema);
    const values = queryValues[name] ?? [];
    if (shape.list) {
      const list: unknown[] = [];
      for (const raw of values) {
        const r = parseScalar(shape.element, raw);
        if (r.ok) list.push(r.value);
        else errors[name] ??= r.error;
      }
      query[name] = list;
      continue;
    }
    const first = values[0];
    if (first === undefined) {
      if (shape.hasDefault) query[name] = shape.defaultValue;
      else if (shape.required) errors[name] ??= "REQUIRED: is required";
      continue;
    }
    const r = parseScalar(shape.element, first);
    if (r.ok) query[name] = r.value;
    else errors[name] ??= r.error;
  }
  return { params, query, errors };
}

function bodyViolations(op: OperationData, input: unknown): Result<unknown, Violations> {
  if (op.body === undefined) return ok(undefined);
  const d = decode(op.body, input);
  const found = d.stop !== undefined ? [d.stop] : d.violations;
  if (found.length === 0) return ok(d.value);
  const out: Violations = {};
  for (const i of found) {
    const field = i.path === "" ? "body" : i.path;
    out[field] ??= `${i.code}: ${i.message}`;
  }
  return err(out);
}

async function readBodyText(req: Request, limit: number): Promise<Result<string, ServiceError>> {
  const declared = Number(req.headers.get("Content-Length"));
  if (req.headers.has("Content-Length") && Number.isFinite(declared) && declared > limit) {
    return err(serviceError(413, "PAYLOAD_TOO_LARGE", "request body exceeds maximum size"));
  }
  if (req.body === null) return ok("");
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        return err(serviceError(413, "PAYLOAD_TOO_LARGE", "request body exceeds maximum size"));
      }
      chunks.push(value);
    }
  } catch {
    return err(serviceError(400, "BAD_REQUEST", "failed to read request body"));
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.byteLength;
  }
  try {
    return ok(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return err(validationError({ body: "INVALID_JSON: malformed JSON" }));
  }
}

async function readJsonBody(req: Request, limit: number): Promise<Result<unknown, ServiceError>> {
  const contentType = (req.headers.get("Content-Type") ?? "").toLowerCase();
  if (!contentType.includes("application/json")) {
    return err(serviceError(415, "UNSUPPORTED_MEDIA_TYPE", "Content-Type must be application/json"));
  }
  const text = await readBodyText(req, limit);
  if (!text.ok) return text;
  if (text.value.trim() === "") return err(validationError({ body: "INVALID_JSON: unexpected end of input" }));
  try {
    return ok(JSON.parse(text.value) as unknown);
  } catch {
    return err(validationError({ body: "INVALID_JSON: malformed JSON" }));
  }
}

interface Invocation {
  readonly ctx: Context | undefined;
  readonly pathValues: Readonly<Record<string, string | undefined>>;
  readonly queryValues: Readonly<Record<string, readonly string[]>>;
  readonly preErrors: Violations;
  readonly readBody: () => Promise<Result<unknown, ServiceError>>;
  readonly correlation: CorrelationId;
  readonly request: Request;
  readonly traceParent?: TraceParent;
  readonly remote?: string;
}

function documentedStatuses(op: OperationData): Set<number> {
  const set = new Set<number>([op.status]);
  if (op.body !== undefined || Object.keys(op.params).length > 0 || Object.keys(op.query).length > 0) set.add(400);
  if (op.secured) {
    set.add(401);
    set.add(403);
  }
  if (op.body !== undefined) {
    set.add(413);
    set.add(415);
  }
  for (const e of op.errors) set.add(e.status);
  return set;
}

function isReply(value: unknown): value is Reply<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { reply?: unknown }).reply === true &&
    (value as { headers?: unknown }).headers instanceof Headers
  );
}

function isServiceErrorLike(e: unknown): e is ServiceError {
  return (
    typeof e === "object" &&
    e !== null &&
    typeof (e as ServiceError).httpStatus === "number" &&
    typeof (e as ServiceError).code === "string" &&
    typeof (e as ServiceError).message === "string"
  );
}

/** Binds an operation to its handler (OpenAPI contract section 3). */
export function bind<O extends Operation>(op: O, handler: Handler<O>, options: BindOptions = {}): BoundOperation {
  const documented = documentedStatuses(op);
  const warned = new Set<number>();
  const run = handler as unknown as (input: unknown) => Promise<HandlerResult<unknown>> | HandlerResult<unknown>;
  const limit = op.maxBodyBytes ?? DEFAULT_MAX_BODY;
  const label = op.id !== "" ? op.id : `${op.method} ${op.path}`;

  async function execute(inv: Invocation): Promise<Result<Response, ServiceError>> {
    if (op.secured && inv.ctx === undefined) {
      return err(serviceError(401, "UNAUTHENTICATED", "authentication required"));
    }
    if (op.permission !== undefined && (inv.ctx === undefined || !hasPermission(inv.ctx, op.permission))) {
      return err(serviceError(403, "FORBIDDEN", `this needs the permission ${op.permission}`));
    }
    if (op.operatorsOnly && !isPlatformOperator(inv.ctx)) {
      return err(serviceError(403, "FORBIDDEN", "this is for platform operators only"));
    }
    const parsed = parseParams(op, inv.pathValues, inv.queryValues, { ...inv.preErrors });
    if (Object.keys(parsed.errors).length > 0) return err(validationError(parsed.errors));
    let body: unknown;
    if (op.body !== undefined) {
      const raw = await inv.readBody();
      if (!raw.ok) return raw;
      const checked = bodyViolations(op, raw.value);
      if (!checked.ok) return err(validationError(checked.error));
      body = checked.value;
    }
    const out = await run({
      params: parsed.params,
      query: parsed.query,
      body,
      ctx: inv.ctx,
      correlation: inv.correlation,
      request: inv.request,
      ...(inv.traceParent !== undefined ? { traceParent: inv.traceParent } : {}),
      ...(inv.remote !== undefined ? { remote: inv.remote } : {}),
    });
    if (!out.ok) {
      if (!documented.has(out.error.httpStatus) && !warned.has(out.error.httpStatus)) {
        warned.add(out.error.httpStatus);
        options.logger?.warn("status is not in the document", { operation: label, status: out.error.httpStatus });
      }
      return out;
    }
    const value = out.value;
    const headers = isReply(value) ? value.headers : undefined;
    const payload = isReply(value) ? value.value : value;
    if (op.response === undefined) return ok(noContent(headers));
    return ok(json(op.status, payload, headers));
  }

  function toResponse(r: Result<Response, ServiceError>): Response {
    return r.ok ? r.value : problem(r.error);
  }

  const route: Route = {
    method: op.method as HttpMethod,
    path: op.path,
    module: options.module ?? "app",
    auth: op.secured ? { context: true } : "public",
    middleware: op.middleware,
    ...(op.maxBodyBytes !== undefined ? { maxBodyBytes: op.maxBodyBytes } : {}),
    handler: async (req, c) => {
      const queryValues: Record<string, string[]> = {};
      for (const [k, v] of new URL(req.url).searchParams.entries()) (queryValues[k] ??= []).push(v);
      return execute({
        ctx: c.ctx,
        pathValues: c.params as Readonly<Record<string, string>>,
        queryValues,
        preErrors: {},
        readBody: () => readJsonBody(req, limit),
        correlation: c.correlation,
        request: req,
        ...(c.traceParent !== undefined ? { traceParent: c.traceParent } : {}),
        ...(c.remote !== undefined ? { remote: c.remote } : {}),
      });
    },
  };

  /** The in-process invocation, in an INTERNAL span `call {METHOD} {pattern}` as Go's `httpfw.Call` makes it. */
  function call(input: CallInput): Promise<OperationResult> {
    return childSpan("INTERNAL", `call ${op.method} ${op.path}`, { "http.route": op.path }, async (span) => {
      const r = await invoke(input);
      span?.setAttributes({ "http.response.status_code": r.status });
      if (r.status >= 500) span?.markFailed(`answered ${r.status}`);
      return r;
    });
  }

  async function invoke(input: CallInput): Promise<OperationResult> {
    const ctx = input.context;
    const correlation = ctx?.correlation ?? ("in-process" as CorrelationId);
    const preErrors: Violations = {};
    const pathValues: Record<string, string> = {};
    for (const [name, v] of Object.entries(input.path ?? {})) {
      if (!Object.hasOwn(op.params, name)) preErrors[name] = "INVALID: is not a path parameter of this operation";
      else if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") pathValues[name] = String(v);
      else preErrors[name] = "INVALID: must be a string, a number or a boolean";
    }
    const queryValues: Record<string, string[]> = {};
    for (const [name, v] of Object.entries(input.query ?? {})) {
      if (!Object.hasOwn(op.query, name)) {
        preErrors[name] = "INVALID: is not a query parameter of this operation";
        continue;
      }
      if (v === undefined) continue;
      const items = Array.isArray(v) ? (v as unknown[]) : [v];
      const texts: string[] = [];
      for (const item of items) {
        if (typeof item === "string" || typeof item === "number" || typeof item === "boolean") texts.push(String(item));
        else preErrors[name] = "INVALID: must be a string, a number or a boolean";
      }
      queryValues[name] = texts;
    }
    const segments = op.path.slice(1).split("/").map((seg) =>
      seg.startsWith("{") ? encodeURIComponent(pathValues[seg.slice(1, -1)] ?? "") : seg,
    );
    const search = new URLSearchParams();
    for (const [k, vs] of Object.entries(queryValues)) for (const v of vs) search.append(k, v);
    const rawPath = `/${segments.join("/")}`;
    const rawQuery = search.toString();
    const headers = new Headers();
    for (const name of ["Authorization", "User-Agent", "X-Forwarded-For"]) {
      const v = input.request?.headers.get(name);
      if (v !== null && v !== undefined) headers.set(name, v);
    }
    const hasBody = op.body !== undefined;
    if (hasBody) headers.set("Content-Type", "application/json");
    const request = new Request(`http://in-process${rawPath}${rawQuery === "" ? "" : `?${rawQuery}`}`, {
      method: op.method,
      headers,
      ...(hasBody && input.body !== undefined ? { body: JSON.stringify(input.body) } : {}),
    });
    const state: HttpRequestState = {
      request,
      method: op.method as HttpMethod,
      rawPath,
      rawQuery,
      correlationId: correlation,
      matchedRoute: op.path,
      params: pathValues,
      ...(ctx !== undefined ? { context: ctx } : {}),
    };
    const terminal = async (): Promise<Response> =>
      toResponse(
        await execute({
          ctx,
          pathValues,
          queryValues,
          preErrors,
          readBody: async () =>
            input.body === undefined ? err(validationError({ body: "NOT_NULL: is required" })) : ok(input.body),
          correlation,
          request,
        }),
      );
    let res: Response;
    try {
      res = await composePipeline(op.middleware, terminal)(state);
    } catch (thrown: unknown) {
      if (isServiceErrorLike(thrown)) {
        res = problem(thrown);
      } else {
        options.logger?.error("unhandled error", {
          operation: label,
          error: thrown instanceof Error ? thrown.message : String(thrown),
        });
        res = problem(serviceError(500, "INTERNAL", "internal error"));
      }
    }
    const text = await res.text();
    const max = input.maxResponseBytes ?? Number.POSITIVE_INFINITY;
    const tooLarge = new TextEncoder().encode(text).byteLength > max;
    return { status: res.status, headers: res.headers, body: tooLarge ? "" : text, tooLarge };
  }

  return { operation: op, route, call };
}

/**
 * Checks what was declared against what was bound, and the document of the declared operations
 * (every problem of the operations and their types), and returns the routes to serve. A problem of
 * any kind fails start-up; all are listed at once.
 */
export function serveOperations(
  declared: readonly OperationData[],
  bound: readonly BoundOperation[],
): Result<readonly Route[], StartupError> {
  const problems: string[] = [];
  const doc = emitDocument({ operations: declared, operationsOnly: true });
  if (!doc.ok) problems.push(...doc.error.problems.map((p) => p.message));
  const seen = new Set<OperationData>();
  for (const b of bound) {
    const label = b.operation.id !== "" ? b.operation.id : `${b.operation.method} ${b.operation.path}`;
    if (seen.has(b.operation)) problems.push(`operation ${label} is bound twice`);
    seen.add(b.operation);
    if (!declared.includes(b.operation)) problems.push(`operation ${label} is bound but was not declared`);
  }
  for (const d of declared) {
    if (!seen.has(d)) {
      const label = d.id !== "" ? d.id : `${d.method} ${d.path}`;
      problems.push(
        d.group !== undefined
          ? `operation ${label} of the group ${d.group.replace(/:([A-Za-z][A-Za-z0-9]*)/g, "{$1}")} is declared but not bound: is the build of the module that declares it called?`
          : `operation ${label} is declared but not bound`,
      );
    }
  }
  if (problems.length > 0) return err(startupError([...new Set(problems)]));
  return ok(bound.map((b) => b.route));
}


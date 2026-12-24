import {
  CorrelationId,
  ErrorKey,
  Ids,
  NoopMetrics,
  composePipeline,
  err,
  errorFields,
  hasPermission,
  isReported,
  noopLogger,
  ok,
  originOf,
  serviceError,
  startupError,
  systemClock,
  unavailableError,
  withCorrelation,
  type Clock,
  type Logger,
  type Metrics,
  type Result,
  type ServiceError,
  type StartupError,
  type StartupProblem,
} from "@seroni/core";
import { decodeValue, type ObjSchema, type SchemaBase } from "@seroni/schema";
import {
  DEFAULT_MAX_BODY_BYTES,
  bodyTooLarge,
  declaredLength,
  decodeJsonBody,
  isJsonContentType,
  limitUndeclaredBody,
  readBody,
} from "./body.ts";
import { whenAnswered } from "./answered.ts";
import { bindFormRoute } from "./csrf.ts";
import { bindDrain } from "./drain.ts";
import { parseTraceParent } from "./middleware.ts";
import { firstValues, parseQuery } from "./query.ts";
import { isPlatformOperator } from "./group.ts";
import { SegmentTrieRouter, splitAndDecodePath } from "./router.ts";
import { SpaHandler, mountSpa, type SpaBundle } from "./spa.ts";
import {
  HTTP_METHODS,
  failureOf,
  isResourceResolver,
  isStreamed,
  noContent,
  problem,
  validationError,
  withHeaders,
  type AppHandler,
  type ConnInfo,
  type ContextResolver,
  type HandlerContext,
  type HttpBodyInit,
  type HttpHeadersInit,
  type HttpMethod,
  type HttpMiddleware,
  type HttpRequestState,
  type Route,
} from "./types.ts";

export interface CompileAppOptions {
  readonly routes: readonly Route[];
  readonly globalMiddleware?: readonly HttpMiddleware[];
  readonly corsMiddleware?: HttpMiddleware;
  readonly resolver?: ContextResolver;
  readonly spa?: SpaBundle;
  /** `APP_ENV`: a SPA with no index.html is a start-up problem unless this is `local` or `test` (a WARN, then 404). */
  readonly appEnv?: string;
  /** The body limit of a route without one of its own (default 5 MiB). */
  readonly maxBodyBytes?: number;
  readonly clock?: Clock;
  readonly ids?: Ids;
  readonly metrics?: Metrics;
  readonly logger?: Logger;
}

export interface CompiledHttpApp {
  readonly handler: AppHandler;
  readonly router: SegmentTrieRouter;
  beginDrain(): void;
  isDraining(): boolean;
}

function isResultResponse(
  val: Response | Result<Response, ServiceError>,
): val is Result<Response, ServiceError> {
  return !(val instanceof Response) && typeof val === "object" && val !== null && "ok" in val;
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

/** The errors of a chain, outermost first. */
function* chain(thrown: unknown): Generator<unknown, void> {
  const seen = new Set<unknown>();
  let cur: unknown = thrown;
  while (cur !== undefined && cur !== null && !seen.has(cur)) {
    seen.add(cur);
    yield cur;
    cur = typeof cur === "object" && "cause" in cur ? cur.cause : undefined;
  }
}

/** The expected failure in a thrown error's chain: a `ServiceError`, or a call a circuit breaker refused (`HttpClientError`). */
function serviceErrorIn(thrown: unknown): ServiceError | undefined {
  for (const e of chain(thrown)) {
    if (isServiceErrorLike(e)) return e;
    const c = e as { readonly kind?: unknown; readonly retryAfterMs?: unknown };
    if (c.kind === "circuit_open") return unavailableError(typeof c.retryAfterMs === "number" ? c.retryAfterMs : undefined);
  }
  return undefined;
}

/** True when the request failed because its client went away: nobody reads an answer. */
function clientGone(request: Request, failure: unknown): boolean {
  if (!request.signal.aborted) return false;
  for (const e of chain(failure)) {
    if (e === request.signal.reason || (e instanceof Error && e.name === "AbortError")) return true;
  }
  return false;
}

/** What the access log records for a request the client abandoned. */
const STATUS_CLIENT_GONE = 499;

const PENDING = CorrelationId.of("pending");

const ALL_METHODS: ReadonlySet<string> = new Set(HTTP_METHODS);

function extractRawTarget(req: Request, rawTarget?: string): { rawPath: string; rawQuery: string } {
  if (rawTarget !== undefined) {
    const qIdx = rawTarget.indexOf("?");
    if (qIdx < 0) return { rawPath: rawTarget || "/", rawQuery: "" };
    return { rawPath: rawTarget.slice(0, qIdx) || "/", rawQuery: rawTarget.slice(qIdx + 1) };
  }
  const rawUrl = req.url;
  // Preserve raw percent-encoded path without URL auto-normalization when possible
  const schemeIdx = rawUrl.indexOf("://");
  let pathStart: number;
  if (schemeIdx >= 0) {
    pathStart = rawUrl.indexOf("/", schemeIdx + 3);
    if (pathStart < 0) return { rawPath: "/", rawQuery: "" };
  } else {
    pathStart = 0;
  }
  const qIdx = rawUrl.indexOf("?", pathStart);
  if (qIdx < 0) {
    return { rawPath: rawUrl.slice(pathStart) || "/", rawQuery: "" };
  }
  return {
    rawPath: rawUrl.slice(pathStart, qIdx) || "/",
    rawQuery: rawUrl.slice(qIdx + 1),
  };
}

/** Which request failed, never its path or its query, then what failed. */
function failed(state: HttpRequestState, failure: unknown): Record<string, unknown> {
  return { correlation_id: state.correlationId, method: state.method, route: state.matchedRoute, ...errorFields(failure) };
}

/**
 * Answers a failure, returned or thrown, and logs it unless it is an expected outcome or was logged already
 * (http contract section 7). The compiled application does it for every route; a package that runs a
 * handler itself uses it too.
 */
export function answerFailure(logger: Logger, state: HttpRequestState, failure: unknown): Response {
  if (clientGone(state.request, failure)) {
    logger.debug("client disconnected", { correlation_id: state.correlationId });
    return new Response(null, { status: STATUS_CLIENT_GONE });
  }
  const expected = serviceErrorIn(failure);
  if (expected === undefined) {
    logger.error("unhandled error", failed(state, failure), state.context);
    return problem(serviceError(500, "INTERNAL", "internal error", {}, { origin: originOf(failure) }));
  }
  if (expected.unavailable === true) {
    logger.warn("service unavailable", failed(state, failure), state.context);
  } else if (expected.httpStatus >= 500 && !isReported(failure)) {
    logger.error("request failed", failed(state, failure), state.context);
  }
  return problem(expected);
}

/**
 * Compiles routes into a segment trie and wires Seroni's fixed outer middleware pipeline:
 * 1) Correlation ID + W3C traceparent + X-Content-Type-Options: nosniff
 * 2) Access log and request metrics, for every answer, failures and preflights included
 * 3) Optional CORS, so an error answer carries its headers
 * 4) Error envelope mapping, the one place a failure is logged (catches throws -> 500 INTERNAL without leaking cause)
 * 5) Global middleware -> route matching -> body limit -> context resolution -> permission check -> route middleware -> validation -> handler
 */
export function compileApp(opts: CompileAppOptions): Result<CompiledHttpApp, StartupError> {
  const compiledRes = SegmentTrieRouter.compile(opts.routes);
  const problems: StartupProblem[] = [];

  if (!compiledRes.ok) {
    problems.push(...compiledRes.error);
  }

  for (const r of opts.routes) {
    for (const message of r.problems ?? []) {
      problems.push({ module: r.module, message: `http[${r.module}]: route ${r.method} ${r.path}: ${message}` });
    }
    if (r.auth !== "public" && r.auth.context && !opts.resolver) {
      problems.push({
        module: r.module,
        message: `http[${r.module}]: route ${r.method} ${r.path} requires a Context but no ContextResolver was provided`,
      });
    }
    if (r.forResource !== undefined && opts.resolver !== undefined && !isResourceResolver(opts.resolver)) {
      problems.push({
        module: r.module,
        message: `http[${r.module}]: route ${r.method} ${r.path} accepts only tokens issued for its resource (forResource), but the ContextResolver has no resolveResource`,
      });
    }
  }

  if (problems.length > 0 || !compiledRes.ok) {
    return err(startupError(problems));
  }

  const router = compiledRes.value;
  const clock = opts.clock ?? systemClock();
  const ids = opts.ids ?? new Ids(clock);
  const hasLogger = opts.logger !== undefined;
  const logger = opts.logger ?? noopLogger();
  const metrics = opts.metrics ?? new NoopMetrics();
  const maxBodyBytes = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;

  const reqCounter = metrics.counter(
    "fw_http_server_requests_total",
    "Total HTTP requests handled",
    "method",
    "route",
    "status",
  );
  const reqDuration = metrics.timer(
    "fw_http_server_request_duration_seconds",
    "HTTP request duration in seconds",
    ["method", "route"],
  );

  let spaHandler: SpaHandler | undefined;
  if (opts.spa) {
    const mounted = mountSpa(opts.spa, router.routes);
    if (mounted.problems.length > 0) {
      return err(startupError(mounted.problems.map((message) => ({ module: "http", message }))));
    }
    if (opts.spa.index === undefined) {
      if (opts.appEnv === "local" || opts.appEnv === "test") {
        opts.logger?.warn("SPA not built: run the web build; serving 404", {});
      } else {
        return err(
          startupError([
            {
              module: "http",
              message: "the SPA has no index.html (frontend not built): run the web build and rebuild",
            },
          ]),
        );
      }
    }
    spaHandler = new SpaHandler(opts.spa, mounted.extraPrefixes);
  }

  let draining = false;
  const drainController = new AbortController();

  // Log registered routes at start-up
  for (const c of router.routes) {
    logger.info("registered route", {
      module: c.route.module,
      method: c.route.method,
      path: c.route.path,
    });
  }

  const terminal = async (state: HttpRequestState): Promise<Response> => {
    const segsRes = splitAndDecodePath(state.rawPath);
    if (!segsRes.ok) return problem(segsRes.error);
    const segments = segsRes.value;
    const match = router.match(state.method, segments);

    const limit = (match.kind === "found" ? match.route.route.maxBodyBytes : undefined) ?? maxBodyBytes;
    state.maxBodyBytes = limit;
    const declared = declaredLength(state.request);
    if (declared !== undefined && declared > limit) return problem(bodyTooLarge());

    if (match.kind === "not-found") {
      if (spaHandler) {
        const spaRes = spaHandler.answer(state.request, state.method, segments);
        if (spaRes) {
          state.matchedRoute = "(spa)";
          return spaRes;
        }
      }
      return problem(serviceError(404, "NOT_FOUND", "no route for this path"));
    }

    if (match.kind === "options") {
      return noContent({ Allow: match.allowed.join(", ") });
    }

    if (match.kind === "method-not-allowed") {
      return problem(serviceError(405, "METHOD_NOT_ALLOWED", "method not allowed for this path"), {
        Allow: match.allowed.join(", "),
      });
    }

    const compiled = match.route;
    const routeDef = compiled.route;
    state.matchedRoute = routeDef.path;
    state.params = match.params;
    state.acceptForms = routeDef.acceptForms === true;
    state.openToHeldClients = routeDef.openToHeldClients === true;
    if (state.acceptForms) bindFormRoute(state.request);

    // Context resolution
    if (routeDef.auth !== "public" && routeDef.auth.context) {
      if (!opts.resolver) return problem(serviceError(401, "UNAUTHENTICATED", "authentication required"));
      const ctxRes =
        routeDef.forResource !== undefined && isResourceResolver(opts.resolver)
          ? await opts.resolver.resolveResource(state.request, state.correlationId, state, routeDef.forResource)
          : await opts.resolver.resolve(state.request, state.correlationId, state);
      if (!ctxRes.ok) return answerFailure(logger, state, ctxRes.error);
      // Force the request's correlation id into the resolved Context per contract section 6
      const resolvedCtx = withCorrelation(ctxRes.value, state.correlationId);
      state.context = resolvedCtx;

      const needs = routeDef.auth.permission;
      if (needs !== undefined && !hasPermission(resolvedCtx, needs)) {
        return problem(serviceError(403, "FORBIDDEN", `this needs the permission ${needs}`));
      }
      if (routeDef.auth.operatorsOnly === true && !isPlatformOperator(resolvedCtx)) {
        return problem(serviceError(403, "FORBIDDEN", "this is for platform operators only"));
      }
    }

    const runRoute = async (s: HttpRequestState): Promise<Response> => {
      // Params validation
      let validatedParams: unknown = s.params;
      if (routeDef.params) {
        const pRes = checkParameters(routeDef.params, s.params);
        if (!pRes.ok) return problem(pRes.error);
        validatedParams = pRes.value;
      }

      // Without a schema the query is decoded when it is read: a handler that does not read it ignores a malformed one.
      // Without a query there is nothing to refuse, and a plain property is much cheaper than a getter for each request.
      let validatedQuery: unknown = routeDef.query === undefined && s.rawQuery === "" ? {} : undefined;
      if (routeDef.query) {
        const raw = parseQuery(s.rawQuery);
        if (!raw.ok) return problem(raw.error);
        const qRes = checkParameters(routeDef.query, firstValues(raw.value));
        if (!qRes.ok) return problem(qRes.error);
        validatedQuery = qRes.value;
      }
      const readQuery = (): unknown => {
        if (validatedQuery === undefined) {
          const raw = parseQuery(s.rawQuery);
          if (!raw.ok) throw raw.error;
          validatedQuery = firstValues(raw.value);
        }
        return validatedQuery;
      };

      // Body parsing & schema validation
      let validatedBody: unknown = undefined;
      if (routeDef.body) {
        if (!isJsonContentType(s.request.headers.get("Content-Type"))) {
          return problem(serviceError(415, "UNSUPPORTED_MEDIA_TYPE", "content type must be application/json"));
        }
        const bytes = await readBody(s.request, limit);
        if (!bytes.ok) return problem(bytes.error);
        s.bodyBytes = bytes.value;
        const decoded = decodeJsonBody(routeDef.body, bytes.value);
        if (!decoded.ok) return problem(decoded.error);
        validatedBody = decoded.value;
      }

      const c: { -readonly [K in keyof HandlerContext<unknown, unknown, unknown>]: HandlerContext<unknown, unknown, unknown>[K] } = {
        params: validatedParams,
        query: validatedQuery,
        body: validatedBody,
        rawQuery: s.rawQuery,
        maxBodyBytes: limit,
        drainSignal: drainController.signal,
        correlation: s.correlationId,
        ctx: s.context,
      };
      if (s.traceParent !== undefined) c.traceParent = s.traceParent;
      if (s.remoteAddress !== undefined) c.remote = s.remoteAddress;
      if (validatedQuery === undefined) Object.defineProperty(c, "query", { get: readQuery, enumerable: true, configurable: true });
      const out = await routeDef.handler(s.request, c);

      return !isResultResponse(out) ? out : out.ok ? out.value : answerFailure(logger, s, out.error);
    };

    if (routeDef.middleware.length > 0) {
      return composePipeline(routeDef.middleware, runRoute)(state);
    }
    return runRoute(state);
  };

  // Fixed outer middleware:
  // 1) Correlation ID + traceparent + nosniff
  const correlationMw: HttpMiddleware = async (state, next) => {
    const sent = CorrelationId.parse(state.request.headers.get("X-Correlation-Id") ?? "");
    state.correlationId = sent.ok ? sent.value : CorrelationId.of(ids.generate());
    const tp = parseTraceParent(state.request.headers.get("traceparent"));
    if (tp) {
      state.traceParent = tp;
    }

    const out = withHeaders(await next(state), (h) => {
      h.set("X-Correlation-Id", state.correlationId);
      h.set("X-Content-Type-Options", "nosniff");
    });
    // A HEAD has the headers of its GET and no body. A stream may never end, so it is ended and not measured.
    if (state.method === "HEAD" && out.body !== null) {
      if (out.headers.has("Content-Length") || isStreamed(out)) await out.body.cancel().catch(() => undefined);
      else out.headers.set("Content-Length", String((await out.arrayBuffer()).byteLength));
      return new Response(null, { status: out.status, headers: out.headers });
    }
    return out;
  };

  // 2) Error mapping
  const errorMappingMw: HttpMiddleware = async (state, next) => {
    try {
      return await next(state);
    } catch (thrown: unknown) {
      return answerFailure(logger, state, thrown);
    }
  };

  // 3) Access log & metrics, at the end of the answer: a stream's line says how long it lasted.
  const accessLogMw: HttpMiddleware = async (state, next) => {
    const startMs = clock.monotonicMs();
    const res = await next(state);
    const status = res.status;
    const failure = failureOf(res);
    return whenAnswered(res, () => state.request.signal, (broken) => {
      const tookMs = clock.monotonicMs() - startMs;
      reqCounter.labels(state.method, state.matchedRoute, String(status)).inc();
      reqDuration.labels(state.method, state.matchedRoute).recordMs(tookMs);

      const fault = broken !== undefined && !clientGone(state.request, broken.error) ? broken : undefined;
      if (fault !== undefined) {
        logger.error("error after the response began", failed(state, fault.error), state.context);
      }
      if (!hasLogger) return;
      const fields: Record<string, unknown> = {
        method: state.method,
        route: state.matchedRoute,
        status,
        took_ms: Math.trunc(tookMs),
        cid: state.correlationId,
      };
      if (state.traceParent) {
        fields["trace_id"] = state.traceParent.traceId;
        fields["span_id"] = state.traceParent.parentId;
      }
      const cause = fault === undefined ? failure : serviceErrorIn(fault.error);
      const code = fault !== undefined ? (cause?.code ?? "INTERNAL") : (state.errorCode ?? cause?.code);
      if (code !== undefined) fields[ErrorKey.code] = code;
      const origin = fault !== undefined ? originOf(fault.error) : (state.errorOrigin ?? originOf(cause));
      if (origin !== "") fields[ErrorKey.origin] = origin;
      logger.info("request", fields, state.context);
    });
  };

  const bypassGlobalRoutes = new Set<string>();
  for (const c of router.routes) {
    if (c.route.bypassGlobalMiddleware) {
      bypassGlobalRoutes.add(`${c.route.method} ${c.route.path}`);
      if (c.route.method === "GET") {
        bypassGlobalRoutes.add(`HEAD ${c.route.path}`);
      }
    }
  }

  const outerMiddlewares: HttpMiddleware[] = [correlationMw, accessLogMw];
  if (opts.corsMiddleware) {
    outerMiddlewares.push(opts.corsMiddleware);
  }
  outerMiddlewares.push(errorMappingMw);

  const globalMiddleware = opts.globalMiddleware ?? [];
  let pipeline: (state: HttpRequestState) => Promise<Response>;
  if (globalMiddleware.length > 0 && bypassGlobalRoutes.size > 0) {
    const withGlobal = composePipeline(globalMiddleware, terminal);
    const dispatchGlobal = (state: HttpRequestState): Promise<Response> =>
      bypassGlobalRoutes.has(`${state.method} ${state.rawPath}`)
        ? terminal(state)
        : withGlobal(state);
    pipeline = composePipeline(outerMiddlewares, dispatchGlobal);
  } else {
    pipeline = composePipeline([...outerMiddlewares, ...globalMiddleware], terminal);
  }

  const handler: AppHandler = async (request: Request, info: ConnInfo): Promise<Response> => {
    const { rawPath, rawQuery } = extractRawTarget(request, info.rawTarget);
    const method = request.method.toUpperCase();

    // What the pipeline does not see: a request that arrives during the drain, and a method the framework does not route.
    const outside = draining
      ? problem(serviceError(503, "UNAVAILABLE", "the server is shutting down"), { Connection: "close" })
      : !ALL_METHODS.has(method)
        ? problem(serviceError(405, "METHOD_NOT_ALLOWED", "method not allowed"), { Allow: HTTP_METHODS.join(", ") })
        : undefined;
    if (outside !== undefined) {
      const sent = request.headers.get("X-Correlation-Id");
      outside.headers.set("X-Correlation-Id", sent !== null && CorrelationId.isValid(sent) ? sent : ids.generate());
      outside.headers.set("X-Content-Type-Options", "nosniff");
      return outside;
    }

    // asked when the body is read, by which time the route's own limit is in force
    const limited = limitUndeclaredBody(request, () => state.maxBodyBytes ?? maxBodyBytes);
    bindDrain(limited, drainController.signal);
    const state: HttpRequestState = {
      request: limited,
      method: method as HttpMethod,
      rawPath,
      rawQuery,
      drainSignal: drainController.signal,
      correlationId: PENDING,
      matchedRoute: "<unmatched>",
      params: {},
      maxBodyBytes,
    };
    if (info.remoteAddress !== undefined) (state as { remoteAddress?: string }).remoteAddress = info.remoteAddress;
    return pipeline(state);
  };

  return ok({
    handler,
    router,
    beginDrain() {
      if (!draining) {
        draining = true;
        drainController.abort();
      }
    },
    isDraining() {
      return draining;
    },
  });
}

export interface TestRequestOptions {
  readonly method?: HttpMethod;
  readonly path: string;
  readonly headers?: HttpHeadersInit;
  readonly body?: HttpBodyInit;
  readonly json?: unknown;
  readonly remoteAddress?: string;
  readonly signal?: AbortSignal;
}

/**
 * In-process HTTP test client (no socket required).
 */
export class TestClient {
  readonly #handler: AppHandler;

  constructor(handlerOrApp: AppHandler | CompiledHttpApp) {
    this.#handler = typeof handlerOrApp === "function" ? handlerOrApp : handlerOrApp.handler;
  }

  async send(opts: TestRequestOptions): Promise<Response> {
    const method = opts.method ?? "GET";
    const headers = new Headers(opts.headers);
    let body: HttpBodyInit = opts.body ?? null;
    if (opts.json !== undefined) {
      if (!headers.has("Content-Type")) {
        headers.set("Content-Type", "application/json");
      }
      body = JSON.stringify(opts.json);
    }
    const url = `http://localhost${opts.path.startsWith("/") ? opts.path : `/${opts.path}`}`;
    const init: RequestInit = {
      method,
      headers,
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    };
    if (body !== null && body !== undefined && method !== "GET" && method !== "HEAD") {
      init.body = body;
      // a real client declares the length of a body it has whole
      const length =
        typeof body === "string" ? new TextEncoder().encode(body).length : body instanceof Uint8Array ? body.length : undefined;
      if (length !== undefined && !headers.has("Content-Length")) headers.set("Content-Length", String(length));
      if (body instanceof ReadableStream) (init as { duplex?: "half" }).duplex = "half";
    }
    const req = new Request(url, init);
    return this.#handler(req, {
      remoteAddress: opts.remoteAddress ?? "127.0.0.1",
      rawTarget: opts.path.startsWith("/") ? opts.path : `/${opts.path}`,
    });
  }

  get(path: string, headers?: HttpHeadersInit): Promise<Response> {
    return this.send({ method: "GET", path, ...(headers ? { headers } : {}) });
  }

  post(path: string, body?: unknown, headers?: HttpHeadersInit): Promise<Response> {
    return this.send({
      method: "POST",
      path,
      ...(body !== undefined ? { json: body } : {}),
      ...(headers ? { headers } : {}),
    });
  }
}

/**
 * Path or query values against a route's schema: a missing required one is `REQUIRED`, a bad one
 * `INVALID` (http contract section 7.1), the rules' codes otherwise; all of them in one 400.
 */
function checkParameters(
  schema: ObjSchema<Record<string, SchemaBase<unknown>>>,
  values: Readonly<Record<string, string | undefined>>,
): Result<unknown, ServiceError> {
  const details: Record<string, string> = {};
  for (const [name, prop] of Object.entries(schema.properties)) {
    if (prop.kind !== "optional" && values[name] === undefined) details[name] = "REQUIRED: is required";
  }
  const d = decodeValue(schema, values);
  if (d.stop !== undefined) details[d.stop.path === "" ? "query" : d.stop.path] ??= `INVALID: ${d.stop.message}`;
  for (const v of d.violations) details[v.path] ??= `${v.code}: ${v.message}`;
  return Object.keys(details).length > 0 ? err(validationError(details)) : ok(d.value);
}

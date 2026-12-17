import {
  CorrelationId,
  Ids,
  NoopMetrics,
  composePipeline,
  err,
  hasPermission,
  noopLogger,
  ok,
  serviceError,
  startupError,
  systemClock,
  withCorrelation,
  type Clock,
  type Logger,
  type Metrics,
  type Result,
  type ServiceError,
  type StartupError,
  type StartupProblem,
} from "@seroni/core";
import { parseWithSchema } from "@seroni/schema";
import { parseTraceParent } from "./middleware.ts";
import { isPlatformOperator } from "./group.ts";
import { SegmentTrieRouter, splitAndDecodePath } from "./router.ts";
import { SpaHandler, mountSpa, type SpaBundle } from "./spa.ts";
import {
  isResourceResolver,
  noContent,
  problem,
  validationError,
  type AppHandler,
  type ConnInfo,
  type ContextResolver,
  type HttpBodyInit,
  type HttpHeadersInit,
  type HttpMethod,
  type HttpMiddleware,
  type HttpRequestState,
  type Route,
} from "./types.ts";

const DEFAULT_MAX_BODY_BYTES = 5 * 1024 * 1024; // 5 MiB

export interface CompileAppOptions {
  readonly routes: readonly Route[];
  readonly globalMiddleware?: readonly HttpMiddleware[];
  readonly corsMiddleware?: HttpMiddleware;
  readonly resolver?: ContextResolver;
  readonly spa?: SpaBundle;
  /** `APP_ENV`: a SPA with no index.html is a start-up problem unless this is `local` or `test` (a WARN, then 404). */
  readonly appEnv?: string;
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

async function readBodyLimited(
  req: Request,
  maxBytes: number,
): Promise<Result<Uint8Array, ServiceError>> {
  const cl = req.headers.get("Content-Length");
  if (cl !== null) {
    const declared = Number(cl);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return err(serviceError(413, "PAYLOAD_TOO_LARGE", "request body exceeds maximum size"));
    }
  }
  if (!req.body) {
    return ok(new Uint8Array(0));
  }
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          return err(serviceError(413, "PAYLOAD_TOO_LARGE", "request body exceeds maximum size"));
        }
        chunks.push(value);
      }
    }
  } catch {
    return err(serviceError(400, "BAD_REQUEST", "failed to read request body"));
  }
  if (chunks.length === 0) return ok(new Uint8Array(0));
  if (chunks.length === 1) return ok(chunks[0]!);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return ok(out);
}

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

const EMPTY_QUERY: Readonly<Record<string, string>> = Object.freeze({});

function parseQueryRecord(rawQuery: string): Readonly<Record<string, string>> {
  if (!rawQuery) return EMPTY_QUERY;
  const out: Record<string, string> = {};
  const sp = new URLSearchParams(rawQuery);
  for (const [k, v] of sp.entries()) {
    if (out[k] === undefined) {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Compiles routes into a segment trie and wires Seroni's fixed outer middleware pipeline:
 * 1) Correlation ID + W3C traceparent + X-Content-Type-Options: nosniff
 * 2) Optional CORS
 * 3) Error envelope mapping (catches throws -> 500 INTERNAL without leaking cause)
 * 4) Access logging & built-in Prometheus metrics
 * 5) Global middleware -> route matching -> context resolution -> permission check -> route middleware -> validation -> handler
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
    if (!segsRes.ok) {
      state.errorCode = segsRes.error.code;
      return problem(segsRes.error);
    }
    const segments = segsRes.value;
    const match = router.match(state.method, segments);

    if (match.kind === "not-found") {
      if (spaHandler) {
        const spaRes = spaHandler.answer(state.request, state.method, segments);
        if (spaRes) {
          state.matchedRoute = "(spa)";
          return spaRes;
        }
      }
      state.errorCode = "NOT_FOUND";
      return problem(serviceError(404, "NOT_FOUND", "no route for this path"));
    }

    if (match.kind === "options") {
      return noContent({ Allow: match.allowed.join(", ") });
    }

    if (match.kind === "method-not-allowed") {
      state.errorCode = "METHOD_NOT_ALLOWED";
      return problem(
        serviceError(405, "METHOD_NOT_ALLOWED", "method not allowed for this path"),
        { Allow: match.allowed.join(", ") },
      );
    }

    const compiled = match.route;
    const routeDef = compiled.route;
    state.matchedRoute = routeDef.path;
    state.params = match.params;

    // Context resolution
    if (routeDef.auth !== "public" && routeDef.auth.context) {
      if (!opts.resolver) {
        state.errorCode = "UNAUTHENTICATED";
        return problem(serviceError(401, "UNAUTHENTICATED", "authentication required"));
      }
      const ctxRes =
        routeDef.forResource !== undefined && isResourceResolver(opts.resolver)
          ? await opts.resolver.resolveResource(state.request, state.correlationId, state, routeDef.forResource)
          : await opts.resolver.resolve(state.request, state.correlationId, state);
      if (!ctxRes.ok) {
        state.errorCode = ctxRes.error.code;
        return problem(ctxRes.error);
      }
      // Force the request's correlation id into the resolved Context per contract section 6
      const resolvedCtx = withCorrelation(ctxRes.value, state.correlationId);
      state.context = resolvedCtx;

      if (routeDef.auth.permission !== undefined && !hasPermission(resolvedCtx, routeDef.auth.permission)) {
        state.errorCode = "FORBIDDEN";
        return problem(serviceError(403, "FORBIDDEN", "insufficient permissions"));
      }
      if (routeDef.auth.operatorsOnly === true && !isPlatformOperator(resolvedCtx)) {
        state.errorCode = "FORBIDDEN";
        return problem(serviceError(403, "FORBIDDEN", "this is for platform operators only"));
      }
    }

    const runRoute = async (s: HttpRequestState): Promise<Response> => {
      // Params validation
      let validatedParams: unknown = s.params;
      if (routeDef.params) {
        const pRes = parseWithSchema(routeDef.params, s.params);
        if (!pRes.ok) {
          s.errorCode = "VALIDATION";
          return problem(validationError(pRes.error));
        }
        validatedParams = pRes.value;
      }

      // Query validation
      const rawQueryObj = parseQueryRecord(s.rawQuery);
      let validatedQuery: unknown = rawQueryObj;
      if (routeDef.query) {
        const qRes = parseWithSchema(routeDef.query, rawQueryObj);
        if (!qRes.ok) {
          s.errorCode = "VALIDATION";
          return problem(validationError(qRes.error));
        }
        validatedQuery = qRes.value;
      }

      // Body parsing & schema validation
      let validatedBody: unknown = undefined;
      if (routeDef.body) {
        const ct = (s.request.headers.get("Content-Type") ?? "").toLowerCase();
        if (!ct.includes("application/json")) {
          s.errorCode = "UNSUPPORTED_MEDIA_TYPE";
          return problem(
            serviceError(415, "UNSUPPORTED_MEDIA_TYPE", "Content-Type must be application/json"),
          );
        }
        const limit = routeDef.maxBodyBytes ?? maxBodyBytes;
        const bytesRes = await readBodyLimited(s.request, limit);
        if (!bytesRes.ok) {
          s.errorCode = bytesRes.error.code;
          return problem(
            bytesRes.error,
            bytesRes.error.httpStatus === 413 ? { Connection: "close" } : undefined,
          );
        }
        s.bodyBytes = bytesRes.value;
        let parsedJson: unknown;
        try {
          const textBody = new TextDecoder("utf-8", { fatal: true }).decode(bytesRes.value);
          parsedJson = JSON.parse(textBody);
        } catch {
          s.errorCode = "VALIDATION";
          return problem(validationError({ $: "INVALID_JSON: malformed JSON body" }));
        }
        const bRes = parseWithSchema(routeDef.body, parsedJson);
        if (!bRes.ok) {
          s.errorCode = "VALIDATION";
          return problem(validationError(bRes.error));
        }
        validatedBody = bRes.value;
      } else {
        // Still enforce body size limit on body-carrying methods even without body schema
        const limit = routeDef.maxBodyBytes ?? maxBodyBytes;
        const cl = s.request.headers.get("Content-Length");
        if (cl !== null && Number(cl) > limit) {
          s.errorCode = "PAYLOAD_TOO_LARGE";
          return problem(
            serviceError(413, "PAYLOAD_TOO_LARGE", "request body exceeds maximum size"),
            { Connection: "close" },
          );
        }
      }

      const out = await routeDef.handler(s.request, {
        params: validatedParams,
        query: validatedQuery,
        body: validatedBody,
        correlation: s.correlationId,
        ...(s.traceParent !== undefined ? { traceParent: s.traceParent } : {}),
        ...(s.remoteAddress !== undefined ? { remote: s.remoteAddress } : {}),
        ctx: s.context,
      });

      let res: Response;
      if (isResultResponse(out)) {
        if (out.ok) {
          res = out.value;
        } else {
          s.errorCode = out.error.code;
          s.errorOrigin = out.error.origin;
          res = problem(out.error);
        }
      } else {
        res = out;
      }

      // HEAD answered from GET: preserve Content-Length and drop body
      if (s.method === "HEAD" && routeDef.method === "GET") {
        const headers = new Headers(res.headers);
        if (!headers.has("Content-Length") && res.body !== null) {
          const buf = await res.arrayBuffer();
          headers.set("Content-Length", String(buf.byteLength));
        }
        return new Response(null, { status: res.status, headers });
      }
      return res;
    };

    if (routeDef.middleware.length > 0) {
      return composePipeline(routeDef.middleware, runRoute)(state);
    }
    return runRoute(state);
  };

  // Fixed outer middleware:
  // 1) Correlation ID + traceparent + nosniff
  const correlationMw: HttpMiddleware = async (state, next) => {
    const rawHeader = state.request.headers.get("X-Correlation-Id");
    if (rawHeader !== null && CorrelationId.isValid(rawHeader)) {
      state.correlationId = CorrelationId.of(rawHeader);
    } else {
      state.correlationId = CorrelationId.of(ids.generate());
    }
    const tp = parseTraceParent(state.request.headers.get("traceparent"));
    if (tp) {
      state.traceParent = tp;
    }

    const res = await next(state);
    let out = res;
    try {
      out.headers.set("X-Correlation-Id", state.correlationId);
      out.headers.set("X-Content-Type-Options", "nosniff");
    } catch {
      out = new Response(res.body, {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
      });
      out.headers.set("X-Correlation-Id", state.correlationId);
      out.headers.set("X-Content-Type-Options", "nosniff");
    }
    // Ensure HEAD on SPA / error responses drops body while keeping Content-Length
    if (state.method === "HEAD" && out.body !== null) {
      const buf = await out.arrayBuffer();
      if (!out.headers.has("Content-Length")) {
        out.headers.set("Content-Length", String(buf.byteLength));
      }
      return new Response(null, { status: out.status, headers: out.headers });
    }
    return out;
  };

  // 2) Error mapping
  const errorMappingMw: HttpMiddleware = async (state, next) => {
    try {
      return await next(state);
    } catch (thrown: unknown) {
      if (isServiceErrorLike(thrown)) {
        state.errorCode = thrown.code;
        state.errorOrigin = thrown.origin;
        if (thrown.httpStatus >= 500 && !thrown.logged) {
          logger.error("request failed", {
            method: state.method,
            route: state.matchedRoute,
            correlation_id: state.correlationId,
            error_code: thrown.code,
          });
        }
        return problem(thrown);
      }
      state.errorCode = "INTERNAL";
      logger.error("unhandled error", {
        method: state.method,
        route: state.matchedRoute,
        correlation_id: state.correlationId,
        error: thrown instanceof Error ? thrown.message : String(thrown),
      });
      return problem(serviceError(500, "INTERNAL", "internal error"));
    }
  };

  // 3) Access log & metrics
  const accessLogMw: HttpMiddleware = async (state, next) => {
    const startMs = clock.monotonicMs();
    const res = await next(state);
    const durationMs = clock.monotonicMs() - startMs;

    reqCounter.labels(state.method, state.matchedRoute, String(res.status)).inc();
    reqDuration.labels(state.method, state.matchedRoute).recordMs(durationMs);

    if (hasLogger) {
      const logFields: Record<string, unknown> = {
        method: state.method,
        route: state.matchedRoute,
        status: res.status,
        duration_ms: Math.round(durationMs * 100) / 100,
        correlation_id: state.correlationId,
      };
      if (state.traceParent) {
        logFields["trace_id"] = state.traceParent.traceId;
        logFields["span_id"] = state.traceParent.parentId;
      }
      if (state.errorCode) logFields["error_code"] = state.errorCode;
      if (state.errorOrigin) logFields["error_origin"] = state.errorOrigin;

      logger.info("http request", logFields, state.context);
    }
    return res;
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

  const outerMiddlewares: HttpMiddleware[] = [correlationMw];
  if (opts.corsMiddleware) {
    outerMiddlewares.push(opts.corsMiddleware);
  }
  outerMiddlewares.push(errorMappingMw, accessLogMw);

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
    const method = request.method.toUpperCase() as HttpMethod;

    if (draining) {
      const corr =
        request.headers.get("X-Correlation-Id") &&
        CorrelationId.isValid(request.headers.get("X-Correlation-Id")!)
          ? request.headers.get("X-Correlation-Id")!
          : ids.generate();
      return problem(serviceError(503, "UNAVAILABLE", "server is shutting down"), {
        Connection: "close",
        "X-Correlation-Id": corr,
        "X-Content-Type-Options": "nosniff",
      });
    }

    const state: HttpRequestState = {
      request,
      method,
      rawPath,
      rawQuery,
      ...(info.remoteAddress !== undefined ? { remoteAddress: info.remoteAddress } : {}),
      drainSignal: drainController.signal,
      correlationId: CorrelationId.of("pending"),
      matchedRoute: "<unmatched>",
      params: {},
    };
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

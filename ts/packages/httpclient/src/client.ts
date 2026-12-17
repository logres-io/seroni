import {
  NoopMetrics,
  err,
  noopLogger,
  ok,
  serviceError,
  startChildSpan,
  systemClock,
  type Clock,
  type Context,
  type CounterFamily,
  type GaugeFamily,
  type Health,
  type Logger,
  type Metrics,
  type Result,
  type ServiceError,
  type TimerFamily,
} from "@seroni/core";
import {
  CircuitBreaker,
  classifyFailureKindOutcome,
  classifyStatusOutcome,
  noCircuitBreaker,
  type CircuitBreakerPolicy,
  type CircuitState,
} from "./circuit-breaker.ts";

export type HttpClientErrorKind =
  | "connect"
  | "timeout"
  | "response_too_large"
  | "io"
  | "decode"
  | "auth"
  | "canceled"
  | "closed"
  | "circuit_open";

/** Fixed phrases for a failed attempt's span: an error's own text can name an address, so it is never recorded. */
function describeFailure(kind: HttpClientErrorKind): string {
  switch (kind) {
    case "connect":
      return "could not connect";
    case "timeout":
      return "timed out";
    case "response_too_large":
      return "the response is larger than the maximum";
    case "io":
      return "the exchange failed";
    default:
      return "the call failed";
  }
}

export interface HttpClientError {
  readonly kind: HttpClientErrorKind;
  readonly service: string;
  readonly method: string;
  readonly pathTemplate: string;
  readonly message: string;
  readonly retryAfterMs?: number;
}

export function circuitOpenToServiceError(e: HttpClientError): ServiceError {
  const retrySecs =
    e.retryAfterMs !== undefined ? Math.max(1, Math.ceil(e.retryAfterMs / 1000)) : 1;
  return serviceError(503, "UNAVAILABLE", "a service this request needs is unavailable", {
    retryAfterSeconds: String(retrySecs),
  });
}

export interface TransportRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: Uint8Array;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
  readonly signal?: AbortSignal;
}

export interface TransportResponse {
  readonly status: number;
  readonly headers: ReadonlyMap<string, readonly string[]>;
  readonly body: Uint8Array;
}

export interface HttpTransport {
  send(
    req: TransportRequest,
    meta: { readonly service: string; readonly pathTemplate: string },
  ): Promise<Result<TransportResponse, HttpClientError>>;
}

/**
 * Standard WHATWG `fetch()` transport adapter (works identically on Bun and Node).
 * Never follows redirects (`redirect: "manual"`), enforces per-attempt timeouts via AbortController,
 * and streams responses with a strict byte limit.
 */
export function fetchTransport(): HttpTransport {
  return {
    async send(req, meta): Promise<Result<TransportResponse, HttpClientError>> {
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, req.timeoutMs);

      const onCallerAbort = (): void => controller.abort();
      if (req.signal) {
        if (req.signal.aborted) {
          clearTimeout(timer);
          return err({
            kind: "canceled",
            service: meta.service,
            method: req.method,
            pathTemplate: meta.pathTemplate,
            message: `${meta.service} ${req.method} ${meta.pathTemplate}: request canceled`,
          });
        }
        req.signal.addEventListener("abort", onCallerAbort, { once: true });
      }

      try {
        const init: RequestInit = {
          method: req.method,
          headers: req.headers,
          redirect: "manual",
          signal: controller.signal,
        };
        if (req.body && req.body.byteLength > 0 && req.method !== "GET" && req.method !== "HEAD") {
          init.body = req.body as unknown as RequestInit["body"];
        }

        const res = await fetch(req.url, init);
        const outHeaders = new Map<string, string[]>();
        res.headers.forEach((v, k) => {
          const lower = k.toLowerCase();
          const list = outHeaders.get(lower);
          if (list) list.push(v);
          else outHeaders.set(lower, [v]);
        });

        const cl = res.headers.get("content-length");
        if (cl !== null && Number(cl) > req.maxResponseBytes) {
          await res.body?.cancel();
          return err({
            kind: "response_too_large",
            service: meta.service,
            method: req.method,
            pathTemplate: meta.pathTemplate,
            message: `${meta.service} ${req.method} ${meta.pathTemplate}: response exceeded ${req.maxResponseBytes} bytes`,
          });
        }

        let bodyBytes: Uint8Array;
        if (!res.body) {
          bodyBytes = new Uint8Array(0);
        } else {
          const reader = res.body.getReader();
          const chunks: Uint8Array[] = [];
          let total = 0;
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
              total += value.byteLength;
              if (total > req.maxResponseBytes) {
                await reader.cancel();
                return err({
                  kind: "response_too_large",
                  service: meta.service,
                  method: req.method,
                  pathTemplate: meta.pathTemplate,
                  message: `${meta.service} ${req.method} ${meta.pathTemplate}: response exceeded ${req.maxResponseBytes} bytes`,
                });
              }
              chunks.push(value);
            }
          }
          if (chunks.length === 0) bodyBytes = new Uint8Array(0);
          else if (chunks.length === 1) bodyBytes = chunks[0]!;
          else {
            bodyBytes = new Uint8Array(total);
            let off = 0;
            for (const c of chunks) {
              bodyBytes.set(c, off);
              off += c.byteLength;
            }
          }
        }

        return ok({
          status: res.status,
          headers: outHeaders,
          body: bodyBytes,
        });
      } catch (thrown: unknown) {
        if (timedOut) {
          return err({
            kind: "timeout",
            service: meta.service,
            method: req.method,
            pathTemplate: meta.pathTemplate,
            message: `${meta.service} ${req.method} ${meta.pathTemplate}: timed out after ${req.timeoutMs}ms`,
          });
        }
        if (req.signal?.aborted) {
          return err({
            kind: "canceled",
            service: meta.service,
            method: req.method,
            pathTemplate: meta.pathTemplate,
            message: `${meta.service} ${req.method} ${meta.pathTemplate}: request canceled`,
          });
        }
        const causeCode = (thrown as { cause?: { code?: string }; code?: string })?.cause?.code ??
          (thrown as { code?: string })?.code ?? "";
        const isConnect =
          causeCode === "ECONNREFUSED" ||
          causeCode === "ENOTFOUND" ||
          causeCode === "EHOSTUNREACH" ||
          causeCode === "ConnectionRefused";
        return err({
          kind: isConnect ? "connect" : "io",
          service: meta.service,
          method: req.method,
          pathTemplate: meta.pathTemplate,
          message: `${meta.service} ${req.method} ${meta.pathTemplate}: ${isConnect ? "connection failed" : "transport error"}`,
        });
      } finally {
        clearTimeout(timer);
        req.signal?.removeEventListener("abort", onCallerAbort);
      }
    },
  };
}

export interface RetryPolicy {
  readonly maxAttempts: number; // 1..10
  readonly initialBackoffMs: number;
  readonly maxBackoffMs: number;
  readonly maxRetryAfterMs: number;
  readonly retryOnStatuses: readonly number[];
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = Object.freeze({
  maxAttempts: 3,
  initialBackoffMs: 200,
  maxBackoffMs: 5_000,
  maxRetryAfterMs: 30_000,
  retryOnStatuses: [429, 502, 503, 504],
});

export function noRetry(): RetryPolicy {
  return Object.freeze({ ...DEFAULT_RETRY_POLICY, maxAttempts: 1 });
}

export interface ClientCredentialsOptions {
  readonly tokenUrl: string;
  readonly clientId: string;
  readonly clientSecret: () => string;
  readonly scope?: string;
  readonly audience?: string;
  readonly method?: "POST" | "BASIC";
}

export type ClientAuth =
  | { readonly kind: "none" }
  | { readonly kind: "bearer"; readonly token: () => Promise<string> | string; readonly onUnauthorized?: () => void }
  | { readonly kind: "basic"; readonly username: string; readonly password: () => string }
  | { readonly kind: "header"; readonly name: string; readonly value: () => string }
  | { readonly kind: "client-credentials"; readonly options: ClientCredentialsOptions };

export interface ClientResponse {
  readonly status: number;
  readonly headers: ReadonlyMap<string, readonly string[]>;
  readonly bodyBytes: Uint8Array;
  readonly isSuccess: boolean;
  header(name: string): string | undefined;
  bodyText(): string;
  json<T = unknown>(): Result<T, HttpClientError>;
}

export interface RequestOptions {
  readonly pathParams?: Readonly<Record<string, string>>;
  readonly query?: Readonly<Record<string, string | readonly string[]>>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly json?: unknown;
  readonly body?: Uint8Array;
  readonly contentType?: string;
  readonly form?: Readonly<Record<string, string>>;
  readonly idempotencyKey?: string;
  readonly retryable?: boolean;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly context?: Context;
  readonly traceparent?: string;
}

export interface ServiceClientOptions {
  readonly name: string;
  readonly baseUrl: string;
  readonly transport?: HttpTransport;
  readonly requestTimeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly retry?: RetryPolicy;
  readonly circuitBreaker?: CircuitBreakerPolicy;
  readonly auth?: ClientAuth;
  readonly defaultHeaders?: Readonly<Record<string, string>>;
  readonly clock?: Clock;
  readonly metrics?: Metrics;
  readonly logger?: Logger;
  readonly health?: Health;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<boolean>;
}

const SERVICE_NAME_RE = /^[a-z][a-z0-9-]*$/;
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const FORBIDDEN_HEADERS = new Set(["host", "content-length", "transfer-encoding", "connection"]);
const IDEMPOTENT_METHODS = new Set(["GET", "HEAD", "OPTIONS", "PUT", "DELETE"]);
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: false });

function validateHeader(name: string, value: string): void {
  if (!HEADER_NAME_RE.test(name)) {
    throw new RangeError(`Invalid header name '${name}'`);
  }
  if (FORBIDDEN_HEADERS.has(name.toLowerCase())) {
    throw new RangeError(`Header '${name}' is controlled by the HTTP client`);
  }
  if (/[\r\n\0]/.test(value)) {
    throw new RangeError(`Header '${name}' value contains forbidden control characters`);
  }
}

function validateBaseUrl(raw: string): URL {
  const u = new URL(raw);
  if ((u.protocol !== "http:" && u.protocol !== "https:") || !u.hostname) {
    throw new RangeError("baseUrl must be an absolute http(s) URL with a host");
  }
  if (u.username || u.password || u.search || u.hash) {
    throw new RangeError("baseUrl must not carry user info, query, or fragment");
  }
  return u;
}

function validateTokenUrl(raw: string): URL {
  const u = new URL(raw);
  const loopback = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "::1" || u.hostname === "[::1]";
  if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) {
    throw new RangeError("tokenUrl must be https, or http to a loopback address");
  }
  return u;
}

function resolvePath(pathTemplate: string, pathParams?: Readonly<Record<string, string>>): string {
  if (!pathTemplate.startsWith("/")) {
    throw new RangeError(`Request path must start with '/': ${pathTemplate}`);
  }
  if (
    pathTemplate.includes("//") ||
    pathTemplate.includes("?") ||
    pathTemplate.includes("#") ||
    pathTemplate.includes("\\")
  ) {
    throw new RangeError(`Request path contains forbidden sequence: ${pathTemplate}`);
  }
  const segments = pathTemplate.slice(1).split("/");
  const used = new Set<string>();
  const resolved: string[] = [];

  for (const seg of segments) {
    if (seg === "." || seg === "..") {
      throw new RangeError(`Request path must not contain '.' or '..' segments: ${pathTemplate}`);
    }
    const m = /^\{([A-Za-z0-9_.-]+)\}$/.exec(seg);
    if (m) {
      const name = m[1]!;
      const val = pathParams?.[name];
      if (val === undefined || val.length === 0 || val === "." || val === "..") {
        throw new RangeError(`Missing or invalid path parameter '${name}'`);
      }
      used.add(name);
      resolved.push(encodeURIComponent(val));
    } else {
      resolved.push(seg);
    }
  }
  if (pathParams) {
    for (const k of Object.keys(pathParams)) {
      if (!used.has(k)) {
        throw new RangeError(`Unused path parameter '${k}' for path '${pathTemplate}'`);
      }
    }
  }
  return `/${resolved.join("/")}`;
}

function parseRetryAfterMs(raw: string | undefined, nowMs: number): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed) * 1000;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - nowMs);
  }
  return undefined;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function stateToGauge(s: CircuitState): number {
  return s === "CLOSED" ? 0 : s === "OPEN" ? 1 : 2;
}

class ClientCredentialsTokenCache {
  readonly #opts: ClientCredentialsOptions;
  readonly #transport: HttpTransport;
  readonly #clock: Clock;
  readonly #timeoutMs: number;
  readonly #service: string;
  #cachedToken: string | undefined;
  #expiresAtMs = 0;
  #inFlight: Promise<Result<string, HttpClientError>> | undefined;

  constructor(
    service: string,
    opts: ClientCredentialsOptions,
    transport: HttpTransport,
    clock: Clock,
    timeoutMs: number,
  ) {
    validateTokenUrl(opts.tokenUrl);
    this.#service = service;
    this.#opts = opts;
    this.#transport = transport;
    this.#clock = clock;
    this.#timeoutMs = timeoutMs;
  }

  clear(): void {
    this.#cachedToken = undefined;
    this.#expiresAtMs = 0;
  }

  async getToken(method: string, pathTemplate: string): Promise<Result<string, HttpClientError>> {
    const now = this.#clock.now();
    if (this.#cachedToken && now < this.#expiresAtMs) {
      return ok(this.#cachedToken);
    }
    if (this.#inFlight) {
      return this.#inFlight;
    }

    this.#inFlight = (async (): Promise<Result<string, HttpClientError>> => {
      try {
        const params = new URLSearchParams();
        params.set("grant_type", "client_credentials");
        if (this.#opts.scope) params.set("scope", this.#opts.scope);
        if (this.#opts.audience) params.set("audience", this.#opts.audience);

        const headers: Record<string, string> = {
          "Content-Type": "application/x-www-form-urlencoded",
          "User-Agent": "seroni-httpclient",
        };
        let clientSecret: string;
        try {
          clientSecret = this.#opts.clientSecret();
        } catch (e: unknown) {
          return err({
            kind: "auth",
            service: this.#service,
            method,
            pathTemplate,
            message: `${this.#service} ${method} ${pathTemplate}: client_secret supplier failed (${e instanceof Error ? e.name : "Error"})`,
          });
        }
        if (this.#opts.method === "BASIC") {
          const basic = Buffer.from(`${this.#opts.clientId}:${clientSecret}`, "utf8").toString("base64");
          headers["Authorization"] = `Basic ${basic}`;
        } else {
          params.set("client_id", this.#opts.clientId);
          params.set("client_secret", clientSecret);
        }

        const host = new URL(this.#opts.tokenUrl).host;
        const res = await this.#transport.send(
          {
            method: "POST",
            url: this.#opts.tokenUrl,
            headers,
            body: UTF8_ENCODER.encode(params.toString()),
            timeoutMs: this.#timeoutMs,
            maxResponseBytes: 1024 * 1024,
          },
          { service: this.#service, pathTemplate: "/oauth/token" },
        );
        if (!res.ok) {
          return err({
            kind: "auth",
            service: this.#service,
            method,
            pathTemplate,
            message: `${this.#service} ${method} ${pathTemplate}: token request to ${host} failed (${res.error.kind})`,
          });
        }
        if (res.value.status < 200 || res.value.status >= 300) {
          return err({
            kind: "auth",
            service: this.#service,
            method,
            pathTemplate,
            message: `${this.#service} ${method} ${pathTemplate}: token endpoint ${host} returned status ${res.value.status}`,
          });
        }
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(UTF8_DECODER.decode(res.value.body)) as Record<string, unknown>;
        } catch {
          return err({
            kind: "auth",
            service: this.#service,
            method,
            pathTemplate,
            message: `${this.#service} ${method} ${pathTemplate}: token endpoint ${host} returned malformed JSON`,
          });
        }
        const tokenType = parsed["token_type"];
        if (typeof tokenType === "string" && tokenType.toLowerCase() !== "bearer") {
          return err({
            kind: "auth",
            service: this.#service,
            method,
            pathTemplate,
            message: `${this.#service} ${method} ${pathTemplate}: unsupported token_type from ${host}`,
          });
        }
        const accessToken = parsed["access_token"];
        if (typeof accessToken !== "string" || accessToken.length === 0) {
          return err({
            kind: "auth",
            service: this.#service,
            method,
            pathTemplate,
            message: `${this.#service} ${method} ${pathTemplate}: missing access_token from ${host}`,
          });
        }
        const expiresInSec =
          typeof parsed["expires_in"] === "number" && parsed["expires_in"] > 0
            ? parsed["expires_in"]
            : 300;
        const skewSec = Math.min(30, expiresInSec / 10);
        this.#cachedToken = accessToken;
        this.#expiresAtMs = this.#clock.now() + Math.max(1, expiresInSec - skewSec) * 1000;
        return ok(accessToken);
      } finally {
        this.#inFlight = undefined;
      }
    })();

    return this.#inFlight;
  }
}

export class ServiceClient {
  readonly name: string;
  readonly baseUrl: string;
  readonly circuit: CircuitBreaker;

  readonly #baseParsed: URL;
  readonly #transport: HttpTransport;
  readonly #requestTimeoutMs: number;
  readonly #maxResponseBytes: number;
  readonly #retry: RetryPolicy;
  readonly #auth: ClientAuth;
  readonly #tokenCache: ClientCredentialsTokenCache | undefined;
  readonly #defaultHeaders: Readonly<Record<string, string>>;
  readonly #clock: Clock;
  readonly #logger: Logger;
  readonly #sleep: (ms: number, signal?: AbortSignal) => Promise<boolean>;
  readonly #reqCounter: CounterFamily;
  readonly #reqDuration: TimerFamily;
  readonly #circuitStateGauge: GaugeFamily | undefined;
  readonly #circuitOpenedCounter: CounterFamily | undefined;
  readonly #circuitRejectedCounter: CounterFamily | undefined;
  #closed = false;

  constructor(opts: ServiceClientOptions) {
    if (!SERVICE_NAME_RE.test(opts.name)) {
      throw new RangeError(`Invalid service name '${opts.name}'`);
    }
    this.name = opts.name;
    this.#baseParsed = validateBaseUrl(opts.baseUrl);
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.#transport = opts.transport ?? fetchTransport();
    this.#requestTimeoutMs = opts.requestTimeoutMs ?? 30_000;
    this.#maxResponseBytes = opts.maxResponseBytes ?? 10 * 1024 * 1024;
    this.#retry = opts.retry ?? DEFAULT_RETRY_POLICY;
    if (this.#retry.maxAttempts < 1 || this.#retry.maxAttempts > 10) {
      throw new RangeError("retry.maxAttempts must be 1..10");
    }
    this.#auth = opts.auth ?? { kind: "none" };
    this.#clock = opts.clock ?? systemClock();
    this.#logger = opts.logger ?? noopLogger();
    this.#sleep = opts.sleep ?? defaultSleep;
    this.#defaultHeaders = opts.defaultHeaders ?? {};
    for (const [k, v] of Object.entries(this.#defaultHeaders)) {
      validateHeader(k, v);
    }

    if (this.#auth.kind === "client-credentials") {
      this.#tokenCache = new ClientCredentialsTokenCache(
        this.name,
        this.#auth.options,
        this.#transport,
        this.#clock,
        this.#requestTimeoutMs,
      );
    }

    const metrics = opts.metrics ?? new NoopMetrics();
    this.#reqCounter = metrics.counter(
      "fw_http_client_requests_total",
      "Total outbound HTTP client attempts",
      "service",
      "method",
      "outcome",
    );
    this.#reqDuration = metrics.timer(
      "fw_http_client_request_duration_seconds",
      "Outbound HTTP client attempt duration in seconds",
      ["service", "method"],
    );

    const cbPolicy = opts.circuitBreaker ?? noCircuitBreaker();
    if (cbPolicy.enabled) {
      this.#circuitStateGauge = metrics.gauge(
        "fw_http_client_circuit_state",
        "Circuit breaker state (0=closed, 1=open, 2=half-open)",
        "service",
      );
      this.#circuitOpenedCounter = metrics.counter(
        "fw_http_client_circuit_opened_total",
        "Total circuit breaker transitions to open",
        "service",
      );
      this.#circuitRejectedCounter = metrics.counter(
        "fw_http_client_circuit_rejected_total",
        "Total outbound attempts rejected by open circuit breaker",
        "service",
      );
      this.#circuitStateGauge.labels(this.name).set(0);
    }

    this.circuit = new CircuitBreaker(cbPolicy, {
      clock: this.#clock,
      observer: {
        onStateChange: (_from, to, info) => {
          this.#circuitStateGauge?.labels(this.name).set(stateToGauge(to));
          if (to === "OPEN") {
            this.#circuitOpenedCounter?.labels(this.name).inc();
            this.#logger.warn("http client circuit opened", {
              service: this.name,
              open_duration_ms: info?.openDurationMs,
            });
          } else if (to === "CLOSED") {
            this.#logger.info("http client circuit closed", { service: this.name });
          }
        },
        onRejected: () => {
          this.#circuitRejectedCounter?.labels(this.name).inc();
        },
      },
    });

    if (opts.health && cbPolicy.enabled) {
      opts.health.add(`http-client:${this.name}`, "informational", async () => {
        const st = this.circuit.state();
        if (st === "CLOSED") return { status: "up" };
        return { status: "down", reason: st === "OPEN" ? "circuit open" : "circuit half-open" };
      });
    }
  }

  close(): void {
    this.#closed = true;
  }

  get(path: string, opts?: RequestOptions): Promise<Result<ClientResponse, HttpClientError>> {
    return this.request("GET", path, opts);
  }

  post(path: string, opts?: RequestOptions): Promise<Result<ClientResponse, HttpClientError>> {
    return this.request("POST", path, opts);
  }

  put(path: string, opts?: RequestOptions): Promise<Result<ClientResponse, HttpClientError>> {
    return this.request("PUT", path, opts);
  }

  patch(path: string, opts?: RequestOptions): Promise<Result<ClientResponse, HttpClientError>> {
    return this.request("PATCH", path, opts);
  }

  delete(path: string, opts?: RequestOptions): Promise<Result<ClientResponse, HttpClientError>> {
    return this.request("DELETE", path, opts);
  }

  head(path: string, opts?: RequestOptions): Promise<Result<ClientResponse, HttpClientError>> {
    return this.request("HEAD", path, opts);
  }

  async #applyAuth(
    headers: Record<string, string>,
    method: string,
    pathTemplate: string,
  ): Promise<Result<void, HttpClientError>> {
    switch (this.#auth.kind) {
      case "none":
        return ok(undefined);
      case "bearer": {
        try {
          const tok = await this.#auth.token();
          headers["Authorization"] = `Bearer ${tok}`;
          return ok(undefined);
        } catch (e: unknown) {
          return err({
            kind: "auth",
            service: this.name,
            method,
            pathTemplate,
            message: `${this.name} ${method} ${pathTemplate}: bearer supplier failed (${e instanceof Error ? e.name : "Error"})`,
          });
        }
      }
      case "basic": {
        try {
          const encoded = Buffer.from(
            `${this.#auth.username}:${this.#auth.password()}`,
            "utf8",
          ).toString("base64");
          headers["Authorization"] = `Basic ${encoded}`;
          return ok(undefined);
        } catch (e: unknown) {
          return err({
            kind: "auth",
            service: this.name,
            method,
            pathTemplate,
            message: `${this.name} ${method} ${pathTemplate}: basic password supplier failed (${e instanceof Error ? e.name : "Error"})`,
          });
        }
      }
      case "header": {
        try {
          headers[this.#auth.name] = this.#auth.value();
          return ok(undefined);
        } catch (e: unknown) {
          return err({
            kind: "auth",
            service: this.name,
            method,
            pathTemplate,
            message: `${this.name} ${method} ${pathTemplate}: header value supplier failed (${e instanceof Error ? e.name : "Error"})`,
          });
        }
      }
      case "client-credentials": {
        const tokRes = await this.#tokenCache!.getToken(method, pathTemplate);
        if (!tokRes.ok) return tokRes;
        headers["Authorization"] = `Bearer ${tokRes.value}`;
        return ok(undefined);
      }
    }
  }

  async request(
    rawMethod: string,
    pathTemplate: string,
    opts: RequestOptions = {},
  ): Promise<Result<ClientResponse, HttpClientError>> {
    const method = rawMethod.toUpperCase();
    if (this.#closed) {
      return err({
        kind: "closed",
        service: this.name,
        method,
        pathTemplate,
        message: `${this.name} ${method} ${pathTemplate}: the HTTP client engine is closed`,
      });
    }
    const resolvedPath = resolvePath(pathTemplate, opts.pathParams);

    const basePath = this.#baseParsed.pathname.replace(/\/+$/, "");
    const targetUrl = new URL(`${this.#baseParsed.origin}${basePath}${resolvedPath}`);
    if (opts.query) {
      for (const [k, v] of Object.entries(opts.query)) {
        if (Array.isArray(v)) {
          for (const item of v) targetUrl.searchParams.append(k, item);
        } else {
          targetUrl.searchParams.append(k, v as string);
        }
      }
    }

    const baseHeaders: Record<string, string> = {
      "User-Agent": "seroni-httpclient",
      ...this.#defaultHeaders,
    };
    if (opts.headers) {
      for (const [k, v] of Object.entries(opts.headers)) {
        validateHeader(k, v);
        baseHeaders[k] = v;
      }
    }
    if (opts.idempotencyKey !== undefined) {
      validateHeader("Idempotency-Key", opts.idempotencyKey);
      baseHeaders["Idempotency-Key"] = opts.idempotencyKey;
    }
    if (opts.context) {
      baseHeaders["X-Correlation-Id"] = opts.context.correlation;
    }
    if (opts.traceparent) {
      validateHeader("traceparent", opts.traceparent);
      baseHeaders["traceparent"] = opts.traceparent;
    }

    let body: Uint8Array | undefined;
    if (opts.json !== undefined) {
      body = UTF8_ENCODER.encode(JSON.stringify(opts.json));
      baseHeaders["Content-Type"] = opts.contentType ?? "application/json";
    } else if (opts.form !== undefined) {
      const sp = new URLSearchParams();
      for (const [k, v] of Object.entries(opts.form)) {
        sp.set(k, v);
      }
      body = UTF8_ENCODER.encode(sp.toString());
      baseHeaders["Content-Type"] = "application/x-www-form-urlencoded";
    } else if (opts.body !== undefined) {
      body = opts.body;
      if (opts.contentType) baseHeaders["Content-Type"] = opts.contentType;
    }

    const hasIdempotencyHeader =
      opts.idempotencyKey !== undefined ||
      Object.keys(baseHeaders).some((k) => k.toLowerCase() === "idempotency-key");
    const canRetry =
      opts.retryable !== undefined
        ? opts.retryable
        : IDEMPOTENT_METHODS.has(method) || hasIdempotencyHeader;
    const maxAttempts = canRetry ? this.#retry.maxAttempts : 1;
    const timeoutMs = opts.timeoutMs ?? this.#requestTimeoutMs;

    const serviceName = this.name;
    const wrapResponse = (tr: TransportResponse): ClientResponse => ({
      status: tr.status,
      headers: tr.headers,
      bodyBytes: tr.body,
      isSuccess: tr.status >= 200 && tr.status < 300,
      header(name: string): string | undefined {
        return tr.headers.get(name.toLowerCase())?.[0];
      },
      bodyText(): string {
        return UTF8_DECODER.decode(tr.body);
      },
      json<T = unknown>(): Result<T, HttpClientError> {
        try {
          return ok(JSON.parse(UTF8_DECODER.decode(tr.body)) as T);
        } catch {
          return err({
            kind: "decode",
            service: serviceName,
            method,
            pathTemplate,
            message: `${serviceName} ${method} ${pathTemplate}: failed to decode JSON response`,
          });
        }
      },
    });

    let lastResult: Result<ClientResponse, HttpClientError> | undefined;
    let authRefreshed = false;
    let sent = 0;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const headers = { ...baseHeaders };
      const authRes = await this.#applyAuth(headers, method, pathTemplate);
      if (!authRes.ok) return authRes;

      const permit = this.circuit.acquire();
      if (permit.kind === "refused") {
        // Refused before a later attempt -> return last response/failure per resilience.md §1.4
        if (lastResult !== undefined) {
          return lastResult;
        }
        return err({
          kind: "circuit_open",
          service: this.name,
          method,
          pathTemplate,
          message: `${this.name} ${method} ${pathTemplate}: circuit open`,
          ...(permit.retryAfterMs !== undefined ? { retryAfterMs: permit.retryAfterMs } : {}),
        });
      }

      // One CLIENT span per attempt, whose traceparent the attempt carries, so the service's own span is
      // its child and a retried call is several sibling spans (tracing contract section 6.1).
      sent++;
      const span = startChildSpan("CLIENT", `${method} ${this.name}`);
      if (span !== undefined) {
        if (span.isRecording()) {
          span.setAttributes({
            "http.request.method": method,
            "server.address": targetUrl.hostname,
            "fw.http.service": this.name,
            "fw.http.path": pathTemplate,
            "fw.http.attempt": sent,
            "http.request.resend_count": sent > 1 ? sent - 1 : undefined,
          });
        }
        const carried = span.carrier("call");
        if (carried !== undefined) {
          if (opts.traceparent === undefined) headers["traceparent"] = carried.traceparent;
          if (carried.tracestate.length > 0 && opts.traceparent === undefined) {
            headers["tracestate"] = carried.tracestate;
          }
        }
      }
      const startMs = this.#clock.monotonicMs();
      let rawRes: Awaited<ReturnType<HttpTransport["send"]>>;
      try {
        rawRes = await this.#transport.send(
          {
            method,
            url: targetUrl.toString(),
            headers,
            ...(body !== undefined ? { body } : {}),
            timeoutMs,
            maxResponseBytes: this.#maxResponseBytes,
            ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
          },
          { service: this.name, pathTemplate },
        );
      } catch (thrown: unknown) {
        span?.markFailed("the call failed", "Error");
        span?.end();
        throw thrown;
      }
      const durMs = this.#clock.monotonicMs() - startMs;
      if (span !== undefined) {
        if (!rawRes.ok) {
          if (rawRes.error.kind !== "canceled") {
            span.markFailed(describeFailure(rawRes.error.kind), `HttpClientError.${rawRes.error.kind}`);
          }
        } else {
          span.setAttributes({ "http.response.status_code": rawRes.value.status });
          if (rawRes.value.status >= 500) span.markFailed(`answered ${rawRes.value.status}`);
        }
        span.end();
      }

      if (!rawRes.ok) {
        this.circuit.record(permit, classifyFailureKindOutcome(rawRes.error.kind));
        this.#reqCounter.labels(this.name, method, rawRes.error.kind).inc();
        this.#reqDuration.labels(this.name, method).recordMs(durMs);
        this.#logger.debug("http client attempt failed", {
          service: this.name,
          method,
          path: pathTemplate,
          kind: rawRes.error.kind,
          attempt,
          duration_ms: Math.round(durMs * 100) / 100,
        });

        lastResult = rawRes;
        const retryableKind =
          rawRes.error.kind === "connect" ||
          rawRes.error.kind === "timeout" ||
          rawRes.error.kind === "io";
        if (!retryableKind || attempt >= maxAttempts) {
          return rawRes;
        }
      } else {
        const resp = wrapResponse(rawRes.value);
        this.circuit.record(permit, classifyStatusOutcome(resp.status, this.circuit.policy));
        this.#reqCounter.labels(this.name, method, String(resp.status)).inc();
        this.#reqDuration.labels(this.name, method).recordMs(durMs);
        this.#logger.debug("http client attempt completed", {
          service: this.name,
          method,
          path: pathTemplate,
          status: resp.status,
          attempt,
          duration_ms: Math.round(durMs * 100) / 100,
        });

        // 401 single retry outside retry count for client-credentials or bearer with onUnauthorized
        if (resp.status === 401 && !authRefreshed) {
          if (this.#auth.kind === "client-credentials") {
            authRefreshed = true;
            this.#tokenCache!.clear();
            attempt--; // does not consume retry budget per http-client.md §5a
            continue;
          }
          if (this.#auth.kind === "bearer" && this.#auth.onUnauthorized) {
            authRefreshed = true;
            this.#auth.onUnauthorized();
            attempt--;
            continue;
          }
        }

        lastResult = ok(resp);
        const shouldRetryStatus = this.#retry.retryOnStatuses.includes(resp.status);
        if (!shouldRetryStatus || attempt >= maxAttempts) {
          return lastResult;
        }

        const retryAfterMs = parseRetryAfterMs(resp.header("retry-after"), this.#clock.now());
        if (retryAfterMs !== undefined) {
          if (retryAfterMs > this.#retry.maxRetryAfterMs) {
            return lastResult;
          }
          const completed = await this.#sleep(retryAfterMs, opts.signal);
          if (!completed) {
            return err({
              kind: "canceled",
              service: this.name,
              method,
              pathTemplate,
              message: `${this.name} ${method} ${pathTemplate}: retry wait canceled`,
            });
          }
          continue;
        }
      }

      // Exponential backoff with full jitter
      const cap = Math.min(
        this.#retry.initialBackoffMs * Math.pow(2, attempt - 1),
        this.#retry.maxBackoffMs,
      );
      const waitMs = Math.max(1, Math.round(Math.random() * cap));
      const completed = await this.#sleep(waitMs, opts.signal);
      if (!completed) {
        return err({
          kind: "canceled",
          service: this.name,
          method,
          pathTemplate,
          message: `${this.name} ${method} ${pathTemplate}: retry wait canceled`,
        });
      }
    }

    return lastResult!;
  }
}

export class ServiceClients {
  readonly #clients = new Map<string, ServiceClient>();

  register(opts: ServiceClientOptions): ServiceClient {
    if (this.#clients.has(opts.name)) {
      throw new Error(`HTTP service client '${opts.name}' is already registered`);
    }
    const client = new ServiceClient(opts);
    this.#clients.set(opts.name, client);
    return client;
  }

  get(name: string): ServiceClient | undefined {
    return this.#clients.get(name);
  }

  names(): readonly string[] {
    return [...this.#clients.keys()].sort();
  }

  closeAll(): void {
    for (const c of this.#clients.values()) {
      c.close();
    }
  }
}

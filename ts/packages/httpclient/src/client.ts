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
import { parseRetryAfterMs } from "./retry-after.ts";
import { tlsFetch, type TlsOptions } from "./tls.ts";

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
 * Lets `max` requests to one origin run at a time. fetch has no connection limit to set, and a
 * request uses at most one connection, so no more than `max` connections to the origin are in use.
 */
class HostGate {
  readonly #max: number;
  readonly #hosts = new Map<string, { running: number; readonly waiting: (() => void)[] }>();

  constructor(max: number) {
    this.#max = max;
  }

  /** Waits for a place; false when `signal` ended the wait. After true the caller must `leave`. */
  async enter(origin: string, signal: AbortSignal): Promise<boolean> {
    let host = this.#hosts.get(origin);
    if (host === undefined) {
      host = { running: 0, waiting: [] };
      this.#hosts.set(origin, host);
    }
    if (host.running < this.#max) {
      host.running++;
      return true;
    }
    const { waiting } = host;
    return new Promise<boolean>((resolve) => {
      const onAbort = (): void => {
        const i = waiting.indexOf(admit);
        if (i >= 0) waiting.splice(i, 1);
        resolve(false);
      };
      // The place of the request that left goes to this one, so `running` stays as it is.
      const admit = (): void => {
        signal.removeEventListener("abort", onAbort);
        resolve(true);
      };
      waiting.push(admit);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  leave(origin: string): void {
    const host = this.#hosts.get(origin);
    if (host === undefined) return;
    const next = host.waiting.shift();
    if (next !== undefined) next();
    else if (--host.running === 0) this.#hosts.delete(origin);
  }
}

export const DEFAULT_MAX_CONNECTIONS_PER_HOST = 50;

export interface FetchTransportOptions {
  /** 1 to 1000, default 50: the `http-client.max-connections-per-host` setting. */
  readonly maxConnectionsPerHost?: number;
  /** A private certificate authority, a client certificate. A `RangeError` when it cannot be used. */
  readonly tls?: TlsOptions;
}

export interface FetchTransport extends HttpTransport {
  /** This transport with another TLS configuration; the two share the connection limit. */
  withTls(tls: TlsOptions): FetchTransport;
}

/**
 * Standard WHATWG `fetch()` transport adapter (works identically on Bun and Node).
 * Never follows redirects (`redirect: "manual"`), enforces per-attempt timeouts via AbortController,
 * and streams responses with a strict byte limit. A request over the connection limit waits for
 * its turn, and the wait counts towards its timeout.
 */
export function fetchTransport(opts: FetchTransportOptions = {}): FetchTransport {
  const max = opts.maxConnectionsPerHost ?? DEFAULT_MAX_CONNECTIONS_PER_HOST;
  if (!Number.isInteger(max) || max < 1 || max > 1000) {
    throw new RangeError("maxConnectionsPerHost must be 1 to 1000");
  }
  return gatedTransport(new HostGate(max), opts.tls);
}

function gatedTransport(gate: HostGate, tls: TlsOptions | undefined): FetchTransport {
  let secured: typeof fetch | undefined;
  if (tls !== undefined) {
    const made = tlsFetch(tls);
    if (!made.ok) throw new RangeError(`tls: ${made.error}`);
    secured = made.value;
  }
  return {
    withTls: (other) => gatedTransport(gate, other),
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

      const origin = new URL(req.url).origin;
      let entered = false;
      try {
        entered = await gate.enter(origin, controller.signal);
        if (!entered) throw new Error("no connection was free");
        const init: RequestInit = {
          method: req.method,
          headers: req.headers,
          redirect: "manual",
          signal: controller.signal,
        };
        if (req.body && req.body.byteLength > 0 && req.method !== "GET" && req.method !== "HEAD") {
          init.body = req.body as unknown as RequestInit["body"];
        }

        const res = await (secured ?? fetch)(req.url, init);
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
        const isConnect = CONNECT_CODES.has(causeCode) || HANDSHAKE_CODE_RE.test(causeCode);
        return err({
          kind: isConnect ? "connect" : "io",
          service: meta.service,
          method: req.method,
          pathTemplate: meta.pathTemplate,
          message: `${meta.service} ${req.method} ${meta.pathTemplate}: ${isConnect ? "connection failed" : "transport error"}`,
        });
      } finally {
        if (entered) gate.leave(origin);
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
  /** For this client's calls, its token requests included. Not together with `transport`. */
  readonly tls?: TlsOptions;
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
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });
const USER_AGENT = "flowcatalyst-framework-httpclient";
const CONNECT_CODES: ReadonlySet<string> = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EADDRNOTAVAIL",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "ConnectionRefused",
  "FailedToOpenSocket",
]);
/** A certificate that is not accepted, or no TLS at all: the connection was never made. */
const HANDSHAKE_CODE_RE =
  /^(?:CERT_|UNABLE_TO_|SELF_SIGNED_CERT|DEPTH_ZERO_|INVALID_CA$|ERR_TLS_|ERR_SSL_WRONG_VERSION|EPROTO$)/;
const MAX_SERVICE_NAME_LENGTH = 100;
const MAX_IDEMPOTENCY_KEY_BYTES = 255;
const MAX_TOKEN_ANSWER_BYTES = 64 * 1024;
const DEFAULT_TOKEN_LIFETIME_SEC = 300;
const HEADER_VALUE_FORBIDDEN_RE = /[\r\n\0]/;
const PLACEHOLDER_RE = /\{([A-Za-z][A-Za-z0-9]*)\}/g;
const LITERAL_PATH_RE =
  /^[A-Za-z0-9\-._~!$&'()*+,;=:@]*(?:%[0-9A-Fa-f]{2}[A-Za-z0-9\-._~!$&'()*+,;=:@]*)*$/;

/** Percent-encodes every UTF-8 byte except the unreserved characters. */
function percentEncode(value: string): string {
  return encodeURIComponent(value.toWellFormed()).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** application/x-www-form-urlencoded, as {@link URLSearchParams} writes one value. */
function formEscape(value: string): string {
  return new URLSearchParams([["", value]]).toString().slice(1);
}

/** A credential that cannot be a header value is an auth failure, and its text is never quoted. */
function checkedCredential(value: string): string {
  if (HEADER_VALUE_FORBIDDEN_RE.test(value)) throw new RangeError("not a header value");
  return value;
}

/** Sets a header whatever the case a lower layer wrote it in. */
function setHeader(headers: Record<string, string>, name: string, value: string): void {
  const lower = name.toLowerCase();
  for (const k of Object.keys(headers)) {
    if (k !== name && k.toLowerCase() === lower) delete headers[k];
  }
  headers[name] = value;
}

function validateHeader(name: string, value: string): void {
  if (!HEADER_NAME_RE.test(name)) {
    throw new RangeError(`Invalid header name '${name}'`);
  }
  if (FORBIDDEN_HEADERS.has(name.toLowerCase())) {
    throw new RangeError(`Header '${name}' is controlled by the HTTP client`);
  }
  if (HEADER_VALUE_FORBIDDEN_RE.test(value)) {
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
  if (u.username || u.password) {
    throw new RangeError("tokenUrl must not carry user info");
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
    if (!LITERAL_PATH_RE.test(seg.replace(PLACEHOLDER_RE, ""))) {
      throw new RangeError(`Request path contains a character that must be percent-encoded: ${pathTemplate}`);
    }
    resolved.push(
      seg.replace(PLACEHOLDER_RE, (_whole, name: string) => {
        if (used.has(name)) {
          throw new RangeError(`Placeholder '${name}' appears twice in '${pathTemplate}'`);
        }
        const val = pathParams?.[name];
        if (val === undefined || val.length === 0 || val === "." || val === "..") {
          throw new RangeError(`Missing or invalid path parameter '${name}'`);
        }
        used.add(name);
        return percentEncode(val);
      }),
    );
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
    if (opts.clientId.trim().length === 0) throw new RangeError("clientId must not be blank");
    this.#service = service;
    this.#opts = opts;
    this.#transport = transport;
    this.#clock = clock;
    this.#timeoutMs = timeoutMs;
  }

  /** Drops the token a 401 refused, unless another call already replaced it. */
  invalidate(used: string): void {
    if (this.#cachedToken === used) this.#cachedToken = undefined;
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
          Accept: "application/json",
          "User-Agent": USER_AGENT,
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
          const pair = `${formEscape(this.#opts.clientId)}:${formEscape(clientSecret)}`;
          const basic = Buffer.from(pair, "utf8").toString("base64");
          headers["Authorization"] = `Basic ${basic}`;
        } else {
          params.set("client_id", this.#opts.clientId);
          params.set("client_secret", clientSecret);
        }

        const host = new URL(this.#opts.tokenUrl).hostname;
        const startedMs = this.#clock.now();
        const res = await this.#transport.send(
          {
            method: "POST",
            url: this.#opts.tokenUrl,
            headers,
            body: UTF8_ENCODER.encode(params.toString()),
            timeoutMs: this.#timeoutMs,
            maxResponseBytes: MAX_TOKEN_ANSWER_BYTES,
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
          const tree: unknown = JSON.parse(UTF8_DECODER.decode(res.value.body));
          if (typeof tree !== "object" || tree === null) throw new SyntaxError("not an object");
          parsed = tree as Record<string, unknown>;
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
        if (
          tokenType !== undefined &&
          (typeof tokenType !== "string" || tokenType.toLowerCase() !== "bearer")
        ) {
          return err({
            kind: "auth",
            service: this.#service,
            method,
            pathTemplate,
            message: `${this.#service} ${method} ${pathTemplate}: unsupported token_type from ${host}`,
          });
        }
        const accessToken = parsed["access_token"];
        if (
          typeof accessToken !== "string" ||
          accessToken.trim().length === 0 ||
          HEADER_VALUE_FORBIDDEN_RE.test(accessToken)
        ) {
          return err({
            kind: "auth",
            service: this.#service,
            method,
            pathTemplate,
            message: `${this.#service} ${method} ${pathTemplate}: missing access_token from ${host}`,
          });
        }
        const expiresIn = parsed["expires_in"] ?? DEFAULT_TOKEN_LIFETIME_SEC;
        if (typeof expiresIn !== "number" || expiresIn < 1) {
          return err({
            kind: "auth",
            service: this.#service,
            method,
            pathTemplate,
            message: `${this.#service} ${method} ${pathTemplate}: invalid expires_in from ${host}`,
          });
        }
        const lifetimeSec = Math.trunc(Math.min(expiresIn, 2 ** 31 - 1));
        this.#cachedToken = accessToken;
        this.#expiresAtMs = startedMs + (lifetimeSec - Math.min(30, lifetimeSec / 10)) * 1000;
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
    if (opts.name.length > MAX_SERVICE_NAME_LENGTH || !SERVICE_NAME_RE.test(opts.name)) {
      throw new RangeError(`Invalid service name '${opts.name}'`);
    }
    this.name = opts.name;
    this.#baseParsed = validateBaseUrl(opts.baseUrl);
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    if (opts.tls !== undefined && opts.transport !== undefined) {
      throw new RangeError("give tls to the transport, not to the client beside it");
    }
    this.#transport = opts.transport ?? fetchTransport(opts.tls !== undefined ? { tls: opts.tls } : {});
    this.#requestTimeoutMs = opts.requestTimeoutMs ?? 30_000;
    this.#maxResponseBytes = opts.maxResponseBytes ?? 10 * 1024 * 1024;
    this.#retry = opts.retry ?? DEFAULT_RETRY_POLICY;
    if (this.#retry.maxAttempts < 1 || this.#retry.maxAttempts > 10) {
      throw new RangeError("retry.maxAttempts must be 1..10");
    }
    this.#auth = opts.auth ?? { kind: "none" };
    if (this.#auth.kind === "basic" && this.#auth.username.includes(":")) {
      throw new RangeError("a basic-auth user cannot contain ':'");
    }
    if (this.#auth.kind === "header") validateHeader(this.#auth.name, "");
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
      this.#circuitOpenedCounter.labels(this.name).inc(0);
      this.#circuitRejectedCounter.labels(this.name).inc(0);
    }

    this.circuit = new CircuitBreaker(cbPolicy, {
      clock: this.#clock,
      observer: {
        onStateChange: (from, to, info) => {
          this.#circuitStateGauge?.labels(this.name).set(stateToGauge(to));
          if (to === "OPEN") {
            this.#circuitOpenedCounter?.labels(this.name).inc();
            this.#logger.warn("circuit opened", {
              service: this.name,
              window_attempts: info?.windowAttempts ?? 0,
              window_failures: info?.windowFailures ?? 0,
              open_for_ms: info?.openDurationMs,
              from,
            });
          } else if (to === "CLOSED") {
            this.#logger.info("circuit closed", { service: this.name, reset: info?.reset ?? false });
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
          setHeader(headers, "Authorization", checkedCredential(`Bearer ${tok}`));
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
          setHeader(headers, "Authorization", `Basic ${encoded}`);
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
          setHeader(headers, this.#auth.name, checkedCredential(this.#auth.value()));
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
        setHeader(headers, "Authorization", `Bearer ${tokRes.value}`);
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
    const query: string[] = [];
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      for (const item of typeof v === "string" ? [v] : v) {
        query.push(`${percentEncode(k)}=${percentEncode(item)}`);
      }
    }
    if (query.length > 0) targetUrl.search = `?${query.join("&")}`;

    const baseHeaders: Record<string, string> = {
      "User-Agent": USER_AGENT,
    };
    for (const [k, v] of Object.entries(this.#defaultHeaders)) setHeader(baseHeaders, k, v);
    if (opts.headers) {
      for (const [k, v] of Object.entries(opts.headers)) {
        validateHeader(k, v);
        setHeader(baseHeaders, k, v);
      }
    }
    if (opts.idempotencyKey !== undefined) {
      validateHeader("Idempotency-Key", opts.idempotencyKey);
      if (
        opts.idempotencyKey.trim().length === 0 ||
        UTF8_ENCODER.encode(opts.idempotencyKey).length > MAX_IDEMPOTENCY_KEY_BYTES
      ) {
        throw new RangeError(`an idempotency key is 1 to ${MAX_IDEMPOTENCY_KEY_BYTES} characters`);
      }
      setHeader(baseHeaders, "Idempotency-Key", opts.idempotencyKey);
    }
    if (opts.context) {
      setHeader(baseHeaders, "X-Correlation-Id", opts.context.correlation);
    }
    if (opts.traceparent) {
      validateHeader("traceparent", opts.traceparent);
      setHeader(baseHeaders, "traceparent", opts.traceparent);
    }

    let body: Uint8Array | undefined;
    if (opts.json !== undefined) {
      body = UTF8_ENCODER.encode(JSON.stringify(opts.json));
      setHeader(baseHeaders, "Content-Type", opts.contentType ?? "application/json");
    } else if (opts.form !== undefined) {
      const sp = new URLSearchParams();
      for (const [k, v] of Object.entries(opts.form)) {
        sp.set(k, v);
      }
      body = UTF8_ENCODER.encode(sp.toString());
      setHeader(baseHeaders, "Content-Type", "application/x-www-form-urlencoded");
    } else if (opts.body !== undefined) {
      body = opts.body;
      if (opts.contentType) setHeader(baseHeaders, "Content-Type", opts.contentType);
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
          if (opts.traceparent === undefined) setHeader(headers, "traceparent", carried.traceparent);
          if (carried.tracestate.length > 0 && opts.traceparent === undefined) {
            setHeader(headers, "tracestate", carried.tracestate);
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
        lastResult = ok(resp);
        if (resp.status === 401 && !authRefreshed) {
          if (this.#auth.kind === "client-credentials") {
            authRefreshed = true;
            this.#tokenCache!.invalidate((headers["Authorization"] ?? "").slice("Bearer ".length));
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

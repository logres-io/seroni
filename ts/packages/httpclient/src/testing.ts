import assert from "node:assert/strict";
import { err, ok } from "@seroni/core";
import {
  ServiceClient,
  ServiceClients,
  type HttpClientErrorKind,
  type HttpTransport,
  type ServiceClientOptions,
} from "./client.ts";

/** One attempt that a client made. */
export interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  /** As sent, percent-encoded. */
  readonly path: string;
  readonly query: URLSearchParams;
  readonly headers: Headers;
  readonly body: Uint8Array;
  text(): string;
  json(): unknown;
}

/** What a request is answered with: a response (status 200 unless given), or a failure to get one. */
export type FakeAnswer =
  | {
      readonly status?: number;
      readonly headers?: Readonly<Record<string, string>>;
      /** Sent as JSON, with that content type unless `headers` has another. */
      readonly json?: unknown;
      readonly text?: string;
      readonly body?: Uint8Array;
    }
  | { readonly failure: "connect" | "timeout" | "io" };

export type FakeHandler = (request: RecordedRequest) => FakeAnswer | Promise<FakeAnswer>;

/** A request that the test did not expect. It is thrown, so it cannot pass for a failed call. */
export class StrayRequestError extends Error {
  override readonly name = "StrayRequestError";
}

/** A client's options without those that the fake sets. */
export type FakedClientOptions = Omit<ServiceClientOptions, "transport" | "sleep" | "tls">;

/**
 * Answers outgoing calls in memory, without a socket. Retries, authentication, the circuit breaker,
 * path checks and spans are the real client's; the waits between attempts are left out.
 *
 * ```ts
 * const http = new FakeHttp().onSequence("GET", "api.example.test/v1/rates/*",
 *   { failure: "connect" }, { status: 503 }, { json: { rate: "18.50" } });
 * const rates = http.client({ name: "rates", baseUrl: "https://api.example.test/v1" });
 * // ...
 * http.assertSentCount(3);
 * ```
 *
 * A request that nothing matches is refused with a {@link StrayRequestError}.
 */
export class FakeHttp {
  readonly #stubs: { readonly method: string; readonly pattern: string; readonly handle: FakeHandler }[] = [];
  readonly #recorded: RecordedRequest[] = [];
  #unmatchedStatus: number | undefined;

  /** For a client that is made elsewhere: `new ServiceClient({ ...options, transport: http.transport })`. */
  readonly transport: HttpTransport = {
    send: async (req, meta) => {
      const failed = (kind: HttpClientErrorKind) =>
        err({
          kind,
          service: meta.service,
          method: req.method,
          pathTemplate: meta.pathTemplate,
          message: `${meta.service} ${req.method} ${meta.pathTemplate}: ${kind} (fake)`,
        });
      if (req.signal?.aborted) return failed("canceled");
      const recorded = record(req.method, req.url, req.headers, req.body);
      this.#recorded.push(recorded);
      const answer = await this.#answer(recorded);
      if (req.signal?.aborted) return failed("canceled");
      if ("failure" in answer) return failed(answer.failure);

      const headers = new Map(Object.entries(answer.headers ?? {}).map(([k, v]) => [k.toLowerCase(), [v]]));
      let body = answer.body ?? new Uint8Array(0);
      if (answer.json !== undefined) {
        body = Buffer.from(JSON.stringify(answer.json));
        if (!headers.has("content-type")) headers.set("content-type", ["application/json"]);
      } else if (answer.text !== undefined) {
        body = Buffer.from(answer.text);
        if (!headers.has("content-type")) headers.set("content-type", ["text/plain; charset=utf-8"]);
      }
      if (body.byteLength > req.maxResponseBytes) return failed("response_too_large");
      return ok({ status: answer.status ?? 200, headers, body });
    },
  };

  /**
   * Answers each request of `method` (`"*"` for any) whose URL matches `pattern`; the first match
   * in the order of the `on` calls is used. A pattern that starts with `/` is compared with the
   * path, another with the whole URL and with `host/path`; `*` is any text.
   */
  on(method: string, pattern: string, answer: FakeAnswer | FakeHandler): this {
    const handle = typeof answer === "function" ? answer : () => answer;
    this.#stubs.push({ method: method.toUpperCase(), pattern, handle });
    return this;
  }

  /** Gives the answers one after the other; a request after the last is a stray one. */
  onSequence(method: string, pattern: string, ...answers: readonly FakeAnswer[]): this {
    const left = [...answers];
    return this.on(method, pattern, (request) => {
      const next = left.shift();
      if (next === undefined) {
        throw new StrayRequestError(`no answer is left in the sequence for ${request.method} ${request.url}`);
      }
      return next;
    });
  }

  /** Answers the requests that nothing matches with an empty response, in place of refusing them. */
  allowUnmatched(status: number): this {
    this.#unmatchedStatus = status;
    return this;
  }

  /** Refuses the requests that nothing matches, which is the default. */
  preventStrayRequests(): this {
    this.#unmatchedStatus = undefined;
    return this;
  }

  /** A client whose calls come here. */
  client(opts: FakedClientOptions): ServiceClient {
    return this.clients().register(opts);
  }

  /** A registry, as an application takes one, whose clients all call here. */
  clients(): ServiceClients {
    return new FakeServiceClients(this.transport);
  }

  /** Every attempt so far, retries and token requests included, in order. */
  get recorded(): readonly RecordedRequest[] {
    return [...this.#recorded];
  }

  /** Fails unless a request matches; returns the first that does. */
  assertSent(matches: (request: RecordedRequest) => boolean): RecordedRequest {
    return (
      this.#recorded.find(matches) ?? assert.fail(`no request matched; ${this.#summary()}`)
    );
  }

  assertNotSent(matches: (request: RecordedRequest) => boolean): void {
    const found = this.#recorded.find(matches);
    if (found !== undefined) assert.fail(`unexpected request: ${found.method} ${found.path}`);
  }

  assertSentCount(count: number): void {
    if (this.#recorded.length !== count) assert.fail(`expected ${count} requests; ${this.#summary()}`);
  }

  assertNothingSent(): void {
    this.assertSentCount(0);
  }

  #summary(): string {
    const sent = this.#recorded.map((r) => `${r.method} ${r.path}`);
    return `${sent.length} recorded${sent.length > 0 ? `: ${sent.join(", ")}` : ""}`;
  }

  async #answer(request: RecordedRequest): Promise<FakeAnswer> {
    const stub = this.#stubs.find(
      (s) => (s.method === "*" || s.method === request.method) && matchesUrl(s.pattern, new URL(request.url)),
    );
    if (stub !== undefined) return stub.handle(request);
    if (this.#unmatchedStatus !== undefined) return { status: this.#unmatchedStatus };
    throw new StrayRequestError(`unexpected outgoing request: ${request.method} ${request.url}`);
  }
}

class FakeServiceClients extends ServiceClients {
  readonly #transport: HttpTransport;

  constructor(transport: HttpTransport) {
    super();
    this.#transport = transport;
  }

  override register(opts: ServiceClientOptions): ServiceClient {
    const { tls: _unused, ...rest } = opts;
    return super.register({
      ...rest,
      transport: this.#transport,
      sleep: async (_ms, signal) => signal?.aborted !== true,
    });
  }
}

function record(
  method: string,
  url: string,
  headers: Readonly<Record<string, string>>,
  body: Uint8Array = new Uint8Array(0),
): RecordedRequest {
  const { pathname, searchParams } = new URL(url);
  const text = (): string => Buffer.from(body).toString("utf8");
  return {
    method,
    url,
    path: pathname,
    query: searchParams,
    headers: new Headers({ ...headers }),
    body,
    text,
    json: () => JSON.parse(text()) as unknown,
  };
}

function matchesUrl(pattern: string, url: URL): boolean {
  const parts = pattern.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&"));
  const matcher = new RegExp(`^${parts.join(".*")}$`, "s");
  if (pattern.startsWith("/")) return matcher.test(url.pathname);
  return matcher.test(url.href) || matcher.test(url.host + url.pathname);
}

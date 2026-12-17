import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { err, ok, serviceError, type Context } from "@seroni/core";
import { TestClient, type AppHandler, type CompiledHttpApp, type ContextResolver, type HttpMethod } from "@seroni/http";

const callers = new AsyncLocalStorage<Context>();

/**
 * Resolves the Context that `HttpTestClient.as` gave the caller. Without one it asks `real`, the
 * application's own resolver; without that the answer is 401 `UNAUTHENTICATED`.
 */
export function testContextResolver(real?: ContextResolver): ContextResolver {
  return {
    async resolve(request, correlationId, state) {
      const caller = callers.getStore();
      if (caller !== undefined) return ok(caller);
      return real?.resolve(request, correlationId, state) ?? err(serviceError(401, "UNAUTHENTICATED", "authentication is required"));
    },
  };
}

/** One request of `HttpTestClient.send`. At most one of `json`, `form` and `body`. */
export interface TestCall {
  readonly headers?: Readonly<Record<string, string>>;
  readonly json?: unknown;
  readonly form?: Readonly<Record<string, string>> | URLSearchParams;
  readonly body?: string | Uint8Array<ArrayBuffer>;
  readonly signal?: AbortSignal;
}

type HeaderValues = Readonly<Record<string, string>>;

/**
 * A caller of an application in its own process: it keeps the cookies it is given and can act as a
 * signed-in caller. `as` and the `with` methods return another client with the same headers and an
 * empty cookie jar, so two people in one test do not share a session.
 *
 * ```ts
 * const app = compileApp({ routes, resolver: testContextResolver() });
 * const ada = new HttpTestClient(app.value).as(contextOfAda).sameOrigin();
 * const order = await (await ada.post("/api/orders", { lines })).expect<Order>(201);
 * await (await ada.post("/api/orders", {})).refused(400, "VALIDATION", "lines");
 * ```
 */
export class HttpTestClient {
  readonly #app: AppHandler | CompiledHttpApp;
  readonly #client: TestClient;
  readonly #headers: HeaderValues;
  readonly #caller: Context | undefined;
  readonly #cookies = new Map<string, string>();

  constructor(app: AppHandler | CompiledHttpApp, options: { readonly headers?: HeaderValues; readonly caller?: Context } = {}) {
    this.#app = app;
    this.#client = new TestClient(app);
    this.#headers = options.headers ?? {};
    this.#caller = options.caller;
  }

  /** A client whose requests carry `context`; the application must use `testContextResolver`. */
  as(context: Context): HttpTestClient {
    return new HttpTestClient(this.#app, { headers: this.#headers, caller: context });
  }

  withHeader(name: string, value: string): HttpTestClient {
    const others = Object.entries(this.#headers).filter(([n]) => n.toLowerCase() !== name.toLowerCase());
    return new HttpTestClient(this.#app, {
      headers: { ...Object.fromEntries(others), [name]: value },
      ...(this.#caller !== undefined ? { caller: this.#caller } : {}),
    });
  }

  withBearer(token: string): HttpTestClient {
    return this.withHeader("Authorization", `Bearer ${token}`);
  }

  withOrigin(origin: string): HttpTestClient {
    return this.withHeader("Origin", origin);
  }

  /** What a browser sends from the application's own pages; a write with a session cookie needs it. */
  sameOrigin(): HttpTestClient {
    return this.withHeader("Sec-Fetch-Site", "same-origin");
  }

  /** The cookies held, by name. Their path, domain and attributes are not looked at. */
  get cookies(): ReadonlyMap<string, string> {
    return new Map(this.#cookies);
  }

  /** Takes a cookie as `name=value`, such as the one of `testSessionCookie`. */
  addCookie(cookie: string): void {
    const at = cookie.indexOf("=");
    if (at < 1) throw new TypeError("addCookie: give it name=value");
    this.#cookies.set(cookie.slice(0, at), cookie.slice(at + 1));
  }

  clearCookies(): void {
    this.#cookies.clear();
  }

  get(path: string, headers?: HeaderValues): Promise<TestResponse> {
    return this.send("GET", path, headers === undefined ? {} : { headers });
  }
  delete(path: string, headers?: HeaderValues): Promise<TestResponse> {
    return this.send("DELETE", path, headers === undefined ? {} : { headers });
  }
  post(path: string, json?: unknown, headers?: HeaderValues): Promise<TestResponse> {
    return this.send("POST", path, { json, ...(headers === undefined ? {} : { headers }) });
  }
  put(path: string, json?: unknown, headers?: HeaderValues): Promise<TestResponse> {
    return this.send("PUT", path, { json, ...(headers === undefined ? {} : { headers }) });
  }
  patch(path: string, json?: unknown, headers?: HeaderValues): Promise<TestResponse> {
    return this.send("PATCH", path, { json, ...(headers === undefined ? {} : { headers }) });
  }
  /** Posts an HTML form (`application/x-www-form-urlencoded`). */
  postForm(path: string, form: NonNullable<TestCall["form"]>, headers?: HeaderValues): Promise<TestResponse> {
    return this.send("POST", path, { form, ...(headers === undefined ? {} : { headers }) });
  }

  async send(method: HttpMethod, path: string, call: TestCall = {}): Promise<TestResponse> {
    const headers = new Headers(this.#headers);
    if (call.form !== undefined) headers.set("Content-Type", "application/x-www-form-urlencoded");
    for (const [name, value] of Object.entries(call.headers ?? {})) headers.set(name, value);
    const given = headers.get("Cookie");
    const jar = [...this.#cookies].map(([name, value]) => `${name}=${value}`);
    if (jar.length > 0) headers.set("Cookie", [...(given === null ? [] : [given]), ...jar].join("; "));
    const body = call.form === undefined ? call.body : new URLSearchParams(call.form).toString();
    const ask = (): Promise<Response> =>
      this.#client.send({
        method,
        path,
        headers,
        ...(call.json !== undefined ? { json: call.json } : {}),
        ...(body !== undefined ? { body } : {}),
        ...(call.signal !== undefined ? { signal: call.signal } : {}),
      });
    // exit: a test that is itself inside a caller's request must not lend that caller to this one
    const raw = await (this.#caller === undefined ? callers.exit(ask) : callers.run(this.#caller, ask));
    for (const line of raw.headers.getSetCookie()) this.#keep(line);
    return new TestResponse(`${method} ${path}`, raw);
  }

  #keep(line: string): void {
    const [pair = "", ...attributes] = line.split(";");
    const at = pair.indexOf("=");
    if (at < 1) return;
    const name = pair.slice(0, at).trim();
    const maxAge = attributes.map((a) => /^\s*max-age=(-?\d+)\s*$/i.exec(a)?.[1]).find((v) => v !== undefined);
    if (maxAge !== undefined && Number(maxAge) <= 0) this.#cookies.delete(name);
    else this.#cookies.set(name, pair.slice(at + 1).trim());
  }
}

/** The answer to one request. A failed check names the request, the status and the body. */
export class TestResponse {
  /** The answer itself, for a stream or a file; its body can be read once, here or below. */
  readonly raw: Response;
  readonly #request: string;
  #text: Promise<string> | undefined;

  constructor(request: string, raw: Response) {
    this.#request = request;
    this.raw = raw;
  }

  get status(): number {
    return this.raw.status;
  }
  get headers(): Headers {
    return this.raw.headers;
  }
  text(): Promise<string> {
    return (this.#text ??= this.raw.text());
  }

  /** The body as JSON. `T` is what the test takes it to be; nothing checks it. */
  async json<T = unknown>(): Promise<T> {
    const text = await this.text();
    try {
      return JSON.parse(text) as T;
    } catch {
      return this.#fail("the body is not JSON", text);
    }
  }

  /** Fails unless the status is `status`; gives the JSON body, or `undefined` when there is none. */
  async expect<T = unknown>(status: number): Promise<T> {
    const text = await this.text();
    if (this.status !== status) this.#fail(`the status is ${this.status}, not ${status}`, text);
    return text === "" ? (undefined as T) : this.json<T>();
  }

  /** Fails unless the answer is the error `code` with `status`, and names every one of `fields` in its details. */
  async refused(status: number, code: string, ...fields: readonly string[]): Promise<void> {
    const envelope = await this.expect<{ error?: unknown; details?: Readonly<Record<string, unknown>> } | undefined>(status);
    const text = await this.text();
    if (envelope?.error !== code) this.#fail(`the error is ${JSON.stringify(envelope?.error)}, not "${code}"`, text);
    const missing = fields.filter((f) => !Object.hasOwn(envelope?.details ?? {}, f));
    if (missing.length > 0) this.#fail(`the details do not name ${missing.join(", ")}`, text);
  }

  #fail(what: string, body: string): never {
    return assert.fail(`${this.#request}: ${what}\nbody: ${body === "" ? "(none)" : body}`);
  }
}

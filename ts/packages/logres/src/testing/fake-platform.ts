import http from "node:http";
import type { AddressInfo } from "node:net";
import { formatRfc3339, type Clock } from "@seroni/core";

/** The credentials the fake's token endpoint accepts. They are placeholders no real platform takes. */
export const FAKE_CLIENT_ID = "fake-client";
export const FAKE_CLIENT_SECRET = "fake-secret";
/** The service principal (`sub`) the fake's tokens name. */
export const FAKE_SERVICE_PRINCIPAL = "prn_0FAKEAPPSVC01";

/** One request the fake received. */
export interface RecordedRequest {
  readonly method: string;
  /** The decoded path, without the query. */
  readonly path: string;
  readonly query: URLSearchParams;
  readonly headers: Headers;
  readonly body: string;
  /** The body parsed as JSON; undefined when it is not JSON. */
  json(): unknown;
}

/** An answer of the fake: `json` or, for what `JSON.stringify` cannot write, `body`. `status` is 200 unless given. */
export interface FakeReply {
  readonly status?: number;
  readonly json?: unknown;
  readonly body?: string;
}

interface FakeRoute {
  readonly method: string;
  readonly path: RegExp;
  readonly handler: (request: RecordedRequest) => FakeReply;
}

/**
 * An in-process stand-in for the platform, for an application's tests: a client-credentials token
 * endpoint whose tokens name a service principal, and the answers the test sets. Every request is
 * recorded. Any other path needs a token the fake issued (401 otherwise) and answers 404 until the
 * test gives it an answer. It listens on a free loopback port and does not keep the process alive.
 *
 * ```ts
 * const platform = await FakePlatform.start();
 * platform.acceptSyncs();
 * // boot the application with platform.environment("orders") ... then
 * platform.requests("POST", "/api/applications/orders/roles/sync");
 * await platform.close();
 * ```
 */
export class FakePlatform {
  readonly baseUrl: string;
  readonly #server: http.Server;
  readonly #requests: RecordedRequest[] = [];
  readonly #issued = new Set<string>();
  readonly #canned = new Map<string, FakeReply>();
  readonly #routes: FakeRoute[] = [];
  #tokens = 0;

  private constructor(server: http.Server) {
    this.#server = server;
    this.baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  static async start(): Promise<FakePlatform> {
    let self: FakePlatform | undefined;
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const a = self === undefined ? { status: 503 } : self.#serve(req, Buffer.concat(chunks).toString("utf8"));
        const body = a.body ?? (a.json === undefined ? "" : JSON.stringify(a.json));
        res.writeHead(a.status ?? 200, body === "" ? {} : { "Content-Type": "application/json" });
        res.end(body);
      });
    });
    await new Promise<void>((done, failed) => {
      server.once("error", failed);
      server.listen(0, "127.0.0.1", done);
    });
    server.unref();
    self = new FakePlatform(server);
    return self;
  }

  /** The settings that point an application's logres module at the fake. */
  environment(application: string, signingSecret = "fake-signing-secret"): Readonly<Record<string, string>> {
    return {
      FLOWCATALYST_BASE_URL: this.baseUrl,
      FLOWCATALYST_APPLICATION: application,
      FLOWCATALYST_CLIENT_ID: FAKE_CLIENT_ID,
      FLOWCATALYST_CLIENT_SECRET: FAKE_CLIENT_SECRET,
      FLOWCATALYST_RECEIVERS_SIGNING_SECRET: signingSecret,
    };
  }

  /** The requests received so far, oldest first, token requests included; only those of `method` and `path` when given. */
  requests(method?: string, path?: string): readonly RecordedRequest[] {
    return this.#requests.filter(
      (r) => (method === undefined || r.method === method) && (path === undefined || r.path === path),
    );
  }

  /** How many tokens the fake issued. */
  get tokenRequests(): number {
    return this.#tokens;
  }

  /** Forgets the recorded requests; the answers and the issued tokens stay. */
  clear(): void {
    this.#requests.length = 0;
    this.#tokens = 0;
  }

  /** Sets the answer to a request of `method` and `path` (without its query). It wins over a `route`. */
  respond(method: string, path: string, reply: FakeReply): void {
    this.#canned.set(`${method} ${path}`, reply);
  }

  /** Answers every request of `method` whose whole path matches `path`; the first route that matches is used. */
  route(method: string, path: RegExp, handler: (request: RecordedRequest) => FakeReply): void {
    this.#routes.push({ method, path: new RegExp(`^(?:${path.source})$`, path.flags.replace(/[gy]/g, "")), handler });
  }

  /** Accepts every definition sync, so that an application with definitions can start. */
  acceptSyncs(): void {
    this.route("POST", /\/api\/applications\/[^/]+\/.+\/sync/, () => ({ json: {} }));
  }

  /** Serves the client-lifecycle routes of `application`. `clock` gives the time of a claim and a report. */
  clientLifecycle(application: string, clock: Clock): FakeClientLifecycle {
    const lifecycle = new FakeClientLifecycle(application, clock);
    const path = /\/api\/applications\/[^/]+\/client-(?:states|offboardings)(?:\/.+)?/;
    for (const method of ["GET", "POST"]) this.route(method, path, (r) => lifecycle.serve(r));
    return lifecycle;
  }

  /** Stops the fake and drops connections that are still open. */
  async close(): Promise<void> {
    const closed = new Promise<void>((done) => this.#server.close(() => done()));
    this.#server.closeAllConnections();
    await closed;
  }

  #serve(req: http.IncomingMessage, body: string): FakeReply {
    const url = new URL(req.url ?? "/", this.baseUrl);
    const headers = new Headers();
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      headers.append(req.rawHeaders[i] ?? "", req.rawHeaders[i + 1] ?? "");
    }
    let path: string;
    try {
      path = decodeURIComponent(url.pathname);
    } catch {
      return { status: 400, json: { error: "BAD_REQUEST" } };
    }
    const request: RecordedRequest = {
      method: req.method ?? "GET",
      path,
      query: url.searchParams,
      headers,
      body,
      json() {
        try {
          return JSON.parse(body) as unknown;
        } catch {
          return undefined;
        }
      },
    };
    this.#requests.push(request);
    if (path === "/oauth/token") return this.#token(body);
    const bearer = /^Bearer (.+)$/.exec(headers.get("authorization") ?? "")?.[1];
    if (bearer === undefined || !this.#issued.has(bearer)) {
      return { status: 401, json: { error: "UNAUTHENTICATED" } };
    }
    const canned = this.#canned.get(`${request.method} ${path}`);
    if (canned !== undefined) return canned;
    const route = this.#routes.find((r) => r.method === request.method && r.path.test(path));
    return route?.handler(request) ?? { status: 404, json: { error: "NOT_FOUND" } };
  }

  #token(body: string): FakeReply {
    const form = new URLSearchParams(body);
    if (form.get("client_id") !== FAKE_CLIENT_ID || form.get("client_secret") !== FAKE_CLIENT_SECRET) {
      return { status: 401, json: { error: "invalid_client" } };
    }
    this.#tokens += 1;
    const part = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString("base64url");
    const claims = {
      iss: "fake",
      exp: 4102444800,
      jti: String(this.#issued.size + 1),
      sub: FAKE_SERVICE_PRINCIPAL,
      type: "SERVICE",
    };
    const token = `${part({ alg: "none", typ: "JWT" })}.${part(claims)}.${Buffer.from("placeholder-signature").toString("base64url")}`;
    this.#issued.add(token);
    return { json: { access_token: token, token_type: "Bearer", expires_in: 3600 } };
  }
}

/** What the platform says about one client to one application. Instants are RFC 3339 text. */
export interface FakeClientState {
  readonly clientId: string;
  readonly identifier: string;
  readonly status: string;
  readonly enabled: boolean;
  readonly entitledAt: string;
  readonly offboarding?: {
    readonly id: string;
    readonly announcedAt: string;
    readonly offboardDate: string;
    readonly claimedAt?: string;
  };
  readonly revision: number;
}

/** A report of a completed purge as the fake received it. */
export interface FakeOffboardingReport {
  readonly offboardingId: string;
  readonly purgeStartedAt: string;
  readonly keyDestroyedAt?: string;
  readonly purgedAt: string;
  readonly noCopyAfter: string;
}

/**
 * The client-lifecycle routes of one application: the client states, and the claim and the report
 * of an offboarding. It holds what the test sets and writes no announcement itself: a test delivers
 * one with `deliver(…, announcementJob(…))`.
 */
export class FakeClientLifecycle {
  readonly #application: string;
  readonly #clock: Clock;
  readonly #states = new Map<string, FakeClientState>();
  readonly #cancelled = new Set<string>();
  readonly #claims: string[] = [];
  readonly #reports: FakeOffboardingReport[] = [];

  constructor(application: string, clock: Clock) {
    this.#application = application;
    this.#clock = clock;
  }

  /** Puts a client's state, replacing what was there. */
  set(state: FakeClientState): void {
    this.#states.set(state.clientId, state);
  }

  /** Forgets a client: it is no longer listed and its read answers 404 CLIENT_STATE_NOT_FOUND. */
  remove(clientId: string): void {
    this.#states.delete(clientId);
  }

  /** Marks an offboarding cancelled: a claim answers CANCELLED. Set the client's state without it as well. */
  cancel(offboardingId: string): void {
    this.#cancelled.add(offboardingId);
  }

  /** The offboarding ids claimed, in order; a repeated claim once. */
  get claims(): readonly string[] {
    return [...this.#claims];
  }

  get reports(): readonly FakeOffboardingReport[] {
    return [...this.#reports];
  }

  serve(r: RecordedRequest): FakeReply {
    const notFound: FakeReply = { status: 404, json: { error: "NOT_FOUND" } };
    const m = /^\/api\/applications\/([^/]+)\/(client-states|client-offboardings)(?:\/([^/]+)(?:\/(claim|report))?)?$/.exec(r.path);
    if (m === null || m[1] !== this.#application) return notFound;
    const [, , kind, id, action] = m;
    if (kind === "client-states" && r.method === "GET" && action === undefined) {
      if (id === undefined) {
        const items = [...this.#states.values()].sort((a, b) => (a.clientId < b.clientId ? -1 : 1));
        return { json: { items } };
      }
      const state = this.#states.get(id);
      return state === undefined
        ? { status: 404, json: { error: "CLIENT_STATE_NOT_FOUND", message: "No such client state." } }
        : { json: state };
    }
    if (kind !== "client-offboardings" || r.method !== "POST" || id === undefined) return notFound;
    if (action === "claim") return this.#claim(id);
    return action === "report" ? this.#report(id, r.json()) : notFound;
  }

  #now(): string {
    return formatRfc3339(this.#clock.now());
  }

  #holder(id: string): FakeClientState | undefined {
    return [...this.#states.values()].find((s) => s.offboarding?.id === id);
  }

  #claim(id: string): FakeReply {
    if (this.#cancelled.has(id)) return { json: { result: "CANCELLED" } };
    const state = this.#holder(id);
    if (state?.offboarding === undefined) return { json: { result: "UNKNOWN" } };
    const claimedAt = state.offboarding.claimedAt ?? this.#now();
    if (state.offboarding.claimedAt === undefined) {
      this.set({ ...state, offboarding: { ...state.offboarding, claimedAt }, revision: state.revision + 1 });
      this.#claims.push(id);
    }
    return { json: { result: "ACCEPTED", claimedAt } };
  }

  #report(id: string, body: unknown): FakeReply {
    const state = this.#holder(id);
    if (state === undefined) {
      return { status: 404, json: { error: "OFFBOARDING_NOT_FOUND", message: "No such offboarding." } };
    }
    if (state.offboarding?.claimedAt === undefined) {
      return { status: 409, json: { error: "OFFBOARDING_NOT_CLAIMED", message: "The offboarding is not claimed." } };
    }
    const r = (body ?? {}) as Partial<FakeOffboardingReport>;
    const { purgeStartedAt, keyDestroyedAt, purgedAt, noCopyAfter } = r;
    if (!purgeStartedAt || !purgedAt || !noCopyAfter) {
      return { status: 400, json: { error: "REPORT_INSTANT_REQUIRED", message: "An instant is missing." } };
    }
    this.#reports.push({
      offboardingId: id,
      purgeStartedAt,
      ...(keyDestroyedAt ? { keyDestroyedAt } : {}),
      purgedAt,
      noCopyAfter,
    });
    // The entitlement is removed: the client is no longer listed for the application.
    this.#states.delete(state.clientId);
    return { json: { reportedAt: this.#now() } };
  }
}

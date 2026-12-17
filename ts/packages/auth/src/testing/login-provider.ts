import {
  createHash,
  createHmac,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
  type KeyObject,
} from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { systemClock, type Clock } from "@seroni/core";

type Claims = Readonly<Record<string, unknown>>;

/** How an id_token is signed wrongly: each is one an application must refuse. */
export type BadSignature =
  /** `alg` none, with an empty signature. */
  | "none"
  /** HS256 with the published public key as the secret: algorithm confusion. */
  | "hs256-with-public-key"
  /** With a key that is not published, under the published `kid`. */
  | "other-key"
  /** One byte of the signature changed. */
  | "tampered-signature"
  /** The payload replaced by one with the role `platform:admin`, under the first one's signature. */
  | "tampered-payload"
  /** The last byte of the signature left out. */
  | "short"
  /** One byte added to the signature. */
  | "long";

/** What the provider does wrong. A claim or member given as `null` is removed. */
export interface LoginProviderFaults {
  /** Set over the claims of the next id_tokens. */
  readonly idTokenClaims?: Claims;
  /** Set over the header of the next id_tokens. */
  readonly idTokenHeader?: Claims;
  readonly signature?: BadSignature;
  /** Set over the members of the discovery document. */
  readonly discovery?: Claims;
  /** `/oauth/authorize` sends the browser back with this error. */
  readonly authorizeError?: string;
  /** The token endpoint's status: 4xx answers `invalid_grant`, 5xx `server_error`. */
  readonly tokenStatus?: number;
  /** Raw JWKs published beside the provider's own keys. */
  readonly extraKeys?: readonly Claims[];
  /** Every endpoint answers 503. */
  readonly down?: boolean;
}

export interface TestLoginProviderOptions {
  /** Share the application's clock, so that the tokens' times line up. */
  readonly clock?: Clock;
  /** The provider also holds and publishes an ML-DSA-65 key; `signWith` uses it. */
  readonly mldsa?: boolean;
}

/** The last call of the token endpoint. */
export interface TokenCall {
  readonly form: Readonly<Record<string, string>>;
  readonly authorization: string;
}

interface LoginClient {
  readonly secret: string;
  readonly redirectUri: string;
}
interface Grant {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly challenge: string;
  readonly nonce: string;
  readonly scope: string;
}
interface SigningKey {
  readonly kid: string;
  readonly alg: "RS256" | "ML-DSA-65";
  readonly privateKey: KeyObject;
  readonly publicKey: KeyObject;
}
interface Answer {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly json?: unknown;
}

const DEFAULT_USER: Claims = {
  sub: "prn_USER1",
  type: "USER",
  tier: "ANCHOR",
  name: "Ada Lovelace",
  email: "ada@example.test",
  clients: ["*"],
  applications: ["*"],
  roles: [],
};

const part = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");
const randomText = (): string => randomBytes(12).toString("base64url");
const without = (base: Claims, changes: Claims = {}): Claims =>
  Object.fromEntries(Object.entries({ ...base, ...changes }).filter(([, v]) => v !== null));
const redirect = (to: string): Answer => ({ status: 302, headers: { Location: to } });
const refused = (status: number, error: string): Answer => ({ status, json: { error } });

function newKey(alg: SigningKey["alg"], kid: string): SigningKey {
  return { kid, alg, ...(alg === "RS256" ? generateKeyPairSync("rsa", { modulusLength: 2048 }) : generateKeyPairSync("ml-dsa-65")) };
}

/**
 * A real OpenID Connect provider for an application's tests, shaped as the platform: discovery, the
 * key set, `/oauth/authorize` (signs the configured user in at once), `/oauth/token` (single-use
 * codes, the exact redirect URI, PKCE S256, public and confidential clients) and the end of the
 * platform session. It listens on a free loopback port, does not keep the process alive, and can be
 * told to misbehave.
 *
 * ```ts
 * const provider = await TestLoginProvider.start({ clock });
 * provider.client("orders-web", "http://localhost:8081/auth/callback");
 * provider.signInAs({ sub: "prn_ada", roles: ["orders:clerk"] });
 * const started = await app.get("/auth/login");
 * const finished = await app.get(await provider.authorize(started.headers.get("location") ?? ""));
 * ```
 */
export class TestLoginProvider {
  /** The issuer, which is also the base URL. */
  readonly issuer: string;
  readonly #server: http.Server;
  readonly #clock: Clock;
  readonly #mldsa: SigningKey | undefined;
  readonly #clients = new Map<string, LoginClient>();
  readonly #codes = new Map<string, Grant>();
  #rsa = newKey("RS256", "key-1");
  #alg: SigningKey["alg"] = "RS256";
  #user: Claims = DEFAULT_USER;
  #faults: LoginProviderFaults = {};
  #rotations = 0;
  #keyFetches = 0;
  #discoveryFetches = 0;
  #tokenCalls: TokenCall[] = [];

  private constructor(server: http.Server, options: TestLoginProviderOptions) {
    this.#server = server;
    this.#clock = options.clock ?? systemClock();
    this.#mldsa = options.mldsa === true ? newKey("ML-DSA-65", "key-mldsa-1") : undefined;
    this.issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  static async start(options: TestLoginProviderOptions = {}): Promise<TestLoginProvider> {
    let self: TestLoginProvider | undefined;
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        const a: Answer = self === undefined ? { status: 503 } : self.#serve(req, body);
        res.writeHead(a.status, { ...(a.json !== undefined ? { "Content-Type": "application/json" } : {}), ...a.headers });
        res.end(a.json === undefined ? "" : JSON.stringify(a.json));
      });
    });
    await new Promise<void>((done, failed) => {
      server.once("error", failed);
      server.listen(0, "127.0.0.1", done);
    });
    server.unref();
    self = new TestLoginProvider(server, options);
    return self;
  }

  /** Registers a login client. `redirectUri` is the only one accepted; without a `secret` the client is public. */
  client(clientId: string, redirectUri: string, secret = ""): void {
    this.#clients.set(clientId, { secret, redirectUri });
  }

  /** Who signs in at `/oauth/authorize` from now on: `claims` are set over the default user's, `null` removes one. */
  signInAs(claims: Claims): void {
    this.#user = without(DEFAULT_USER, claims);
  }

  /** From now on the provider does these things wrong, and only these: `misbehave({})` ends it. */
  misbehave(faults: LoginProviderFaults): void {
    this.#faults = faults;
  }

  /** The algorithm of the next tokens. `ML-DSA-65` needs the option `mldsa`. */
  signWith(alg: "RS256" | "ML-DSA-65"): void {
    if (alg === "ML-DSA-65" && this.#mldsa === undefined) throw new Error("start the provider with the option mldsa");
    this.#alg = alg;
  }

  /** Replaces the RSA key with a new one under a new `kid`. */
  rotateKey(): void {
    this.#rotations += 1;
    this.#rsa = newKey("RS256", `key-r${this.#rotations}`);
  }

  /** What a browser does with the address `/auth/login` sent it to: the path and query of the callback it comes back to. */
  async authorize(location: string): Promise<string> {
    const answer = await fetch(location, { redirect: "manual" });
    await answer.arrayBuffer();
    const back = answer.headers.get("location");
    if (back === null) throw new Error(`the login provider answered ${answer.status} and sent the browser nowhere`);
    const url = new URL(back);
    return `${url.pathname}${url.search}`;
  }

  /** An access token of the platform for this application, valid for an hour; `claims` are set over the usual ones. */
  accessToken(claims: Claims = {}): string {
    const now = this.#seconds();
    const usual = {
      iss: this.issuer,
      aud: this.issuer,
      sub: "prn_SERVICE1",
      type: "SERVICE",
      tier: "ANCHOR",
      token_use: "api",
      scope: "",
      clients: ["*"],
      azp: "svc-client",
      iat: now,
      nbf: now,
      exp: now + 3600,
    };
    return this.sign(without(usual, claims));
  }

  /** Signs any claims with the published key. */
  sign(claims: Claims): string {
    return this.#signed(this.#header(), claims);
  }

  /** How often the key set was read. */
  get keyFetches(): number {
    return this.#keyFetches;
  }
  get discoveryFetches(): number {
    return this.#discoveryFetches;
  }
  /** The calls of the token endpoint, oldest first. */
  get tokenCalls(): readonly TokenCall[] {
    return [...this.#tokenCalls];
  }

  async close(): Promise<void> {
    const closed = new Promise<void>((done) => this.#server.close(() => done()));
    this.#server.closeAllConnections();
    await closed;
  }

  // ---- endpoints ----

  #serve(req: http.IncomingMessage, body: string): Answer {
    const url = new URL(req.url ?? "/", this.issuer);
    const down = this.#faults.down === true;
    switch (url.pathname) {
      case "/.well-known/openid-configuration":
        this.#discoveryFetches += 1;
        return down ? { status: 503 } : { status: 200, json: without(this.#discovery(), this.#faults.discovery) };
      case "/.well-known/jwks.json":
        this.#keyFetches += 1;
        return down ? { status: 503 } : { status: 200, json: { keys: this.#keys() } };
      case "/oauth/authorize":
        return down ? { status: 503 } : this.#authorize(url.searchParams);
      case "/oauth/token":
        return this.#token(new URLSearchParams(body), req.headers.authorization ?? "");
      case "/auth/oidc/session/end":
        return down ? { status: 503 } : this.#endSession(url.searchParams);
      default:
        return { status: 404 };
    }
  }

  #discovery(): Claims {
    const { issuer } = this;
    return {
      issuer,
      authorization_endpoint: `${issuer}/oauth/authorize`,
      token_endpoint: `${issuer}/oauth/token`,
      jwks_uri: `${issuer}/.well-known/jwks.json`,
      end_session_endpoint: `${issuer}/auth/oidc/session/end`,
      response_types_supported: ["code"],
      code_challenge_methods_supported: ["S256"],
      id_token_signing_alg_values_supported: ["RS256"],
    };
  }

  #keys(): readonly unknown[] {
    const own = this.#mldsa === undefined ? [this.#rsa] : [this.#rsa, this.#mldsa];
    return [
      ...own.map((k) => ({ ...k.publicKey.export({ format: "jwk" }), use: "sig", alg: k.alg, kid: k.kid })),
      ...(this.#faults.extraKeys ?? []),
    ];
  }

  #authorize(q: URLSearchParams): Answer {
    const get = (name: string): string => q.get(name) ?? "";
    const client = this.#clients.get(get("client_id"));
    const state = get("state");
    if (client === undefined || client.redirectUri !== get("redirect_uri") || state === "") {
      return refused(400, "invalid_request");
    }
    const back = (members: Readonly<Record<string, string>>): Answer =>
      redirect(`${client.redirectUri}?${new URLSearchParams({ ...members, state })}`);
    const { authorizeError } = this.#faults;
    // The description is markup, so that a page that shows it unescaped is found.
    if (authorizeError !== undefined) return back({ error: authorizeError, error_description: "no <script>" });
    if (get("response_type") !== "code" || get("code_challenge") === "" || get("code_challenge_method") !== "S256") {
      return back({ error: "invalid_request" });
    }
    const code = `code-${randomText()}`;
    this.#codes.set(code, {
      clientId: get("client_id"),
      redirectUri: client.redirectUri,
      challenge: get("code_challenge"),
      nonce: get("nonce"),
      scope: get("scope"),
    });
    return back({ code });
  }

  #token(form: URLSearchParams, authorization: string): Answer {
    this.#tokenCalls.push({ form: Object.fromEntries(form), authorization });
    const { down, tokenStatus = 200 } = this.#faults;
    if (down === true) return { status: 503 };
    if (tokenStatus >= 500) return refused(tokenStatus, "server_error");
    if (tokenStatus >= 400) return refused(tokenStatus, "invalid_grant");

    let clientId = form.get("client_id") ?? "";
    let presented = form.get("client_secret");
    const basic = /^Basic (.+)$/.exec(authorization)?.[1];
    if (basic !== undefined) {
      const decoded = Buffer.from(basic, "base64").toString("utf8");
      const colon = decoded.indexOf(":");
      if (colon < 0) return refused(400, "invalid_request");
      const plain = (s: string): string => decodeURIComponent(s.replaceAll("+", " "));
      const id = plain(decoded.slice(0, colon));
      if (clientId !== "" && clientId !== id) return refused(400, "invalid_request");
      clientId = id;
      presented = plain(decoded.slice(colon + 1));
    }
    const code = form.get("code") ?? "";
    const grant = this.#codes.get(code);
    this.#codes.delete(code);
    const client = this.#clients.get(clientId);
    const authentic = client !== undefined && (client.secret === "" ? presented === null : presented === client.secret);
    if (!authentic) return refused(401, "invalid_client");
    const challenge = createHash("sha256").update(form.get("code_verifier") ?? "", "ascii").digest("base64url");
    if (
      form.get("grant_type") !== "authorization_code" ||
      grant === undefined ||
      grant.clientId !== clientId ||
      grant.redirectUri !== form.get("redirect_uri") ||
      grant.challenge !== challenge
    ) {
      return refused(400, "invalid_grant");
    }

    const now = this.#seconds();
    const { idTokenClaims, idTokenHeader, signature } = this.#faults;
    const registered = { iss: this.issuer, aud: clientId, azp: clientId, iat: now, auth_time: now, exp: now + 300 };
    const claims = { ...registered, ...(grant.nonce !== "" ? { nonce: grant.nonce } : {}), ...this.#user };
    const access = { ...this.#user, iss: this.issuer, aud: this.issuer, token_use: "identity", exp: now + 3600 };
    return {
      status: 200,
      json: {
        access_token: this.sign(access),
        token_type: "Bearer",
        expires_in: 3600,
        scope: grant.scope,
        id_token: this.#signed(without(this.#header(), idTokenHeader), without(claims, idTokenClaims), signature),
      },
    };
  }

  /** The browser is sent on only to the origin of the client's redirect URI. */
  #endSession(q: URLSearchParams): Answer {
    const client = this.#clients.get(q.get("client_id") ?? "");
    const back = URL.parse(q.get("post_logout_redirect_uri") ?? "");
    return client !== undefined && back !== null && back.origin === new URL(client.redirectUri).origin
      ? redirect(back.href)
      : { status: 200, json: { message: "Session ended" } };
  }

  // ---- signing ----

  #seconds(): number {
    return Math.floor(Number(this.#clock.now()) / 1000);
  }

  #key(): SigningKey {
    return this.#alg === "ML-DSA-65" && this.#mldsa !== undefined ? this.#mldsa : this.#rsa;
  }

  #header(): Claims {
    const { alg, kid } = this.#key();
    return { alg, typ: "JWT", kid };
  }

  #signed(header: Claims, claims: Claims, bad?: BadSignature): string {
    const key = this.#key();
    const input = `${part(header)}.${part(claims)}`;
    const signature = (by: SigningKey): Buffer =>
      cryptoSign(by.alg === "RS256" ? "sha256" : null, Buffer.from(input, "ascii"), by.privateKey);
    const signed = (bytes: Buffer, over = input): string => `${over}.${bytes.toString("base64url")}`;
    switch (bad) {
      case "none":
        return `${part({ ...header, alg: "none" })}.${part(claims)}.`;
      case "hs256-with-public-key": {
        const confused = `${part({ ...header, alg: "HS256" })}.${part(claims)}`;
        const secret = key.publicKey.export({ format: "der", type: "spki" });
        return signed(createHmac("sha256", secret).update(confused, "ascii").digest(), confused);
      }
      case "other-key":
        return signed(signature(newKey(key.alg, key.kid)));
      case "tampered-signature": {
        const bytes = signature(key);
        const middle = bytes.length >> 1;
        bytes[middle] = (bytes[middle] ?? 0) ^ 1;
        return signed(bytes);
      }
      case "tampered-payload":
        return signed(signature(key), `${part(header)}.${part({ ...claims, roles: ["platform:admin"] })}`);
      case "short":
        return signed(signature(key).subarray(0, -1));
      case "long":
        return signed(Buffer.concat([signature(key), Buffer.of(0)]));
      case undefined:
        return signed(signature(key));
    }
  }
}

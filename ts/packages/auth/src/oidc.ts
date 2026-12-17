import { createHash, randomBytes } from "node:crypto";
import { err, ok, systemClock, type Clock, type Result } from "@seroni/core";
import type { ServiceClient } from "@seroni/httpclient";
import { encodeBase64Url } from "./base64url.ts";
import { isSameOriginPath } from "./session-manager.ts";

export interface OidcDiscoveryDocument {
  readonly issuer: string;
  readonly authorization_endpoint: string;
  readonly token_endpoint: string;
  readonly jwks_uri: string;
  readonly end_session_endpoint?: string;
}

export interface PkcePair {
  readonly verifier: string;
  readonly challenge: string;
  readonly method: "S256";
}

export interface LoginBinding {
  readonly state: string;
  readonly nonce: string;
  readonly verifier: string;
  readonly returnTo: string;
  readonly issuedAtSec: number;
}

export interface OidcTokenResponse {
  readonly access_token: string;
  readonly id_token?: string;
  readonly refresh_token?: string;
  readonly expires_in?: number;
  readonly token_type?: string;
  readonly scope?: string;
}

export interface OidcClientOptions {
  readonly issuer: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly scopes?: readonly string[];
  /** `client=` on the authorize URL: the platform's login theme. */
  readonly loginTheme?: string;
  /** Where to land without a usable `returnTo`; default `/`. */
  readonly defaultLanding?: string;
  readonly httpClient: ServiceClient;
  /** The login client's secret for a CONFIDENTIAL client (HTTP Basic on the token endpoint); absent for a PUBLIC one. */
  readonly clientSecret?: () => string;
  readonly clock?: Clock;
  /** Discovery document cache TTL (default 15m). */
  readonly discoveryTtlMs?: number;
}

export function generatePkce(): PkcePair {
  const verifier = encodeBase64Url(new Uint8Array(randomBytes(32)));
  const digest = createHash("sha256").update(verifier, "ascii").digest();
  const challenge = encodeBase64Url(new Uint8Array(digest));
  return { verifier, challenge, method: "S256" };
}

/** `raw` when it is a path of this origin (contract 4.1), else `fallback`. */
export function sanitizeReturnTo(raw: string | null | undefined, fallback = "/"): string {
  return typeof raw === "string" && isSameOriginPath(raw) ? raw : fallback;
}

function endpointPathFromUrl(issuerBaseUrl: string, endpointUrl: string): string | null {
  try {
    const base = new URL(issuerBaseUrl);
    const target = new URL(endpointUrl);
    if (base.origin !== target.origin) return null;
    const basePath = base.pathname.replace(/\/+$/, "");
    if (basePath.length > 0 && target.pathname.startsWith(basePath)) {
      const stripped = target.pathname.slice(basePath.length);
      return stripped.startsWith("/") ? stripped : `/${stripped}`;
    }
    return target.pathname;
  } catch {
    return null;
  }
}

export class OidcClient {
  readonly issuer: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly #scopes: readonly string[];
  readonly #httpClient: ServiceClient;
  readonly #clientSecret: (() => string) | undefined;
  readonly #clock: Clock;
  readonly #discoveryTtlMs: number;
  readonly #defaultLanding: string;
  readonly #loginTheme: string | undefined;

  #cachedDiscovery: OidcDiscoveryDocument | undefined;
  #discoveryFetchedAtMs = -Infinity;

  constructor(opts: OidcClientOptions) {
    this.issuer = opts.issuer.replace(/\/+$/, "");
    this.clientId = opts.clientId;
    this.redirectUri = opts.redirectUri;
    this.#scopes = opts.scopes ?? ["openid", "profile", "email"];
    this.#httpClient = opts.httpClient;
    this.#clientSecret = opts.clientSecret;
    this.#clock = opts.clock ?? systemClock();
    this.#defaultLanding = opts.defaultLanding ?? "/";
    this.#loginTheme = opts.loginTheme;
    this.#discoveryTtlMs = opts.discoveryTtlMs ?? 15 * 60_000;
  }

  async discover(): Promise<Result<OidcDiscoveryDocument, string>> {
    const now = this.#clock.monotonicMs();
    if (this.#cachedDiscovery && now - this.#discoveryFetchedAtMs < this.#discoveryTtlMs) {
      return ok(this.#cachedDiscovery);
    }

    const res = await this.#httpClient.get("/.well-known/openid-configuration");
    if (!res.ok) {
      return err(`OIDC discovery failed: ${res.error.kind}`);
    }
    if (res.value.status < 200 || res.value.status >= 300) {
      return err(`OIDC discovery returned HTTP ${res.value.status}`);
    }
    const body = res.value.json<OidcDiscoveryDocument>();
    if (!body.ok) return err("OIDC discovery returned invalid JSON");
    const doc = body.value;
    if (
      typeof doc.issuer !== "string" ||
      typeof doc.authorization_endpoint !== "string" ||
      typeof doc.token_endpoint !== "string" ||
      typeof doc.jwks_uri !== "string"
    ) {
      return err("OIDC discovery document missing required endpoints");
    }
    if (doc.issuer.replace(/\/+$/, "") !== this.issuer) {
      return err("OIDC discovery issuer mismatch");
    }
    this.#cachedDiscovery = doc;
    this.#discoveryFetchedAtMs = now;
    return ok(doc);
  }

  async createAuthorizationRequest(
    returnTo?: string | null,
    opts?: { readonly loginHint?: string; readonly prompt?: "select_account" | "login" },
  ): Promise<
    Result<{ readonly url: string; readonly binding: LoginBinding }, string>
  > {
    const discRes = await this.discover();
    if (!discRes.ok) return discRes;

    const pkce = generatePkce();
    const state = encodeBase64Url(new Uint8Array(randomBytes(32)));
    const nonce = encodeBase64Url(new Uint8Array(randomBytes(32)));
    const safeReturn = sanitizeReturnTo(returnTo, this.#defaultLanding);

    let authUrl: URL;
    try {
      authUrl = new URL(discRes.value.authorization_endpoint);
    } catch {
      return err("OIDC discovery returned invalid authorization_endpoint URL");
    }
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", this.clientId);
    authUrl.searchParams.set("redirect_uri", this.redirectUri);
    authUrl.searchParams.set("scope", this.#scopes.join(" "));
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set("nonce", nonce);
    authUrl.searchParams.set("code_challenge", pkce.challenge);
    authUrl.searchParams.set("code_challenge_method", pkce.method);
    if (this.#loginTheme !== undefined) authUrl.searchParams.set("client", this.#loginTheme);
    if (opts?.loginHint) {
      authUrl.searchParams.set("login_hint", opts.loginHint);
    }
    if (opts?.prompt) {
      authUrl.searchParams.set("prompt", opts.prompt);
    }

    const binding: LoginBinding = {
      state,
      nonce,
      verifier: pkce.verifier,
      returnTo: safeReturn,
      issuedAtSec: Math.floor(Number(this.#clock.now()) / 1000),
    };
    return ok({ url: authUrl.toString(), binding });
  }

  /** `Authorization: Basic` of a confidential client (RFC 6749 section 2.3.1: id and secret form-encoded), else none. */
  #tokenHeaders(): Readonly<Record<string, string>> {
    const secret = this.#clientSecret?.() ?? "";
    if (secret.length === 0) return {};
    const enc = (v: string): string => new URLSearchParams({ v }).toString().slice(2);
    return { Authorization: `Basic ${Buffer.from(`${enc(this.clientId)}:${enc(secret)}`, "utf8").toString("base64")}` };
  }

  async exchangeCode(code: string, verifier: string): Promise<Result<OidcTokenResponse, string>> {
    const discRes = await this.discover();
    if (!discRes.ok) return discRes;

    const tokenPath = endpointPathFromUrl(this.#httpClient.baseUrl, discRes.value.token_endpoint);
    if (!tokenPath) {
      return err("OIDC token_endpoint origin does not match configured issuer client");
    }

    const res = await this.#httpClient.post(tokenPath, {
      headers: this.#tokenHeaders(),
      form: {
        grant_type: "authorization_code",
        client_id: this.clientId,
        redirect_uri: this.redirectUri,
        code,
        code_verifier: verifier,
      },
    });
    if (!res.ok) return err(`OIDC token exchange failed: ${res.error.kind}`);
    if (res.value.status < 200 || res.value.status >= 300) {
      return err(`OIDC token exchange returned HTTP ${res.value.status}`);
    }
    const parsed = res.value.json<OidcTokenResponse>();
    if (!parsed.ok || typeof parsed.value.access_token !== "string") {
      return err("OIDC token exchange returned invalid payload");
    }
    return ok(parsed.value);
  }

  async refreshTokens(refreshToken: string): Promise<Result<OidcTokenResponse, string>> {
    const discRes = await this.discover();
    if (!discRes.ok) return discRes;

    const tokenPath = endpointPathFromUrl(this.#httpClient.baseUrl, discRes.value.token_endpoint);
    if (!tokenPath) {
      return err("OIDC token_endpoint origin does not match configured issuer client");
    }

    const res = await this.#httpClient.post(tokenPath, {
      headers: this.#tokenHeaders(),
      form: {
        grant_type: "refresh_token",
        client_id: this.clientId,
        refresh_token: refreshToken,
      },
    });
    if (!res.ok) return err(`OIDC token refresh failed: ${res.error.kind}`);
    if (res.value.status < 200 || res.value.status >= 300) {
      return err(`OIDC token refresh returned HTTP ${res.value.status}`);
    }
    const parsed = res.value.json<OidcTokenResponse>();
    if (!parsed.ok || typeof parsed.value.access_token !== "string") {
      return err("OIDC token refresh returned invalid payload");
    }
    return ok(parsed.value);
  }

  async buildLogoutUrl(opts?: {
    readonly idTokenHint?: string;
    readonly postLogoutRedirectUri?: string;
  }): Promise<string | null> {
    const discRes = await this.discover();
    if (!discRes.ok || !discRes.value.end_session_endpoint) {
      return null;
    }
    let url: URL;
    try {
      url = new URL(discRes.value.end_session_endpoint);
    } catch {
      return null;
    }
    url.searchParams.set("client_id", this.clientId);
    if (opts?.idTokenHint) url.searchParams.set("id_token_hint", opts.idTokenHint);
    if (opts?.postLogoutRedirectUri) {
      url.searchParams.set("post_logout_redirect_uri", opts.postLogoutRedirectUri);
    }
    return url.toString();
  }
}
